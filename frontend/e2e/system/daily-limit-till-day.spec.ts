import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { MONEY_ORIGIN, assertLoopback, loadReady, selectRows, signInAs, type Row, type Seed } from '../support/moneyFixture'
import { addToCart, completeSale, openPos, tapExact } from '../support/posDriver'

/**
 * TIER "SYSTEM" -- a whole day at the till while 96% of the day's database allowance is used (the last stage, lib/readBudget.ts): the
 * cashier signs in, counts the drawer, sells, sells on credit, takes that payment, and ends the shift with a count; the owner takes a
 * return, writes an expense and receives stock. Everything else is paused, and the page says until when.
 *
 *   cd frontend && npm run build
 *   E2E_MONEY_DAY_USED=96 node ../cloudflare/scripts/e2e-money-fixture.cjs                (a fresh fixture per browser project)
 *   E2E_SYSTEM=1 npx playwright test e2e/system/daily-limit-till-day.spec.ts --project=desktop-chromium --workers=1
 *
 * Every act is looked up in the database. Every answer 429 is kept with the step it came in: none may be a write. Reads that no act needs may pause beside it.
 */

const SHOTS = process.env.E2E_WALK_SHOTS
let seed: Seed
let step = ''
let paused: Array<{ step: string; what: string }> = []

test.beforeEach(async ({ request, isMobile, page }) => {
  assertLoopback()
  seed = (await loadReady(request)).seed
  paused = []
  if (!isMobile) await page.setViewportSize({ width: 1280, height: 800 })
  test.setTimeout(600_000)
})

function listen(page: Page): void {
  page.on('response', (response) => {
    const url = new URL(response.url())
    if (response.status() === 429 && url.pathname.startsWith('/api/')) paused.push({ step, what: `${response.request().method()} ${url.pathname}` })
  })
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return
  const dir = path.join(SHOTS, test.info().project.name)
  fs.mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, `${name}.png`) })
}

const rows = (request: Parameters<typeof selectRows>[0], sql: string): Promise<Row[]> => selectRows(request, sql)

test('a day at the till with 96% of the day used: nothing of it stops, the rest is paused and says so', async ({ page, browser, request, isMobile }) => {
  const [rose, mint] = seed.products
  listen(page)

  step = 'sign in'
  await signInAs(page, 'cashier', seed)
  step = 'open the shift'
  await page.goto(`${MONEY_ORIGIN}/pos`)
  await page.getByLabel('Opening cash (USD)').fill('50')
  await page.getByLabel('Opening cash (KHR)').fill('200000')
  await page.getByRole('button', { name: 'Start shift' }).click()
  await expect(page.getByText('Register opening cash').first()).toBeHidden()

  step = 'sell'
  await openPos(page, seed)
  await addToCart(page, rose, rose.lots[0], 2)
  await tapExact(page, 'usd')
  await completeSale(page, 'completed')
  await expect.poll(async () => (await rows(request, 'SELECT COUNT(*) AS n FROM sales'))[0].n).toBe(1)
  await shot(page, '1-sold')

  step = 'sell on credit'
  await openPos(page, seed)
  await addToCart(page, mint, mint.lots[0], 1)
  await completeSale(page, 'awaiting_payment')
  await expect.poll(async () => (await rows(request, 'SELECT COUNT(*) AS n FROM sales'))[0].n).toBe(2)
  const [sold, owed] = await rows(request, 'SELECT * FROM sales ORDER BY id')
  expect([sold.sale_status, owed.sale_status]).toEqual(['completed', 'awaiting_payment'])

  step = 'take a payment'
  await page.goto(`${MONEY_ORIGIN}/sales`)
  const receipt = page.getByText(String(owed.receipt_number), { exact: true })
  // On a phone the number has its own use, so the card is tapped beside it.
  if (isMobile) await page.locator('div.card').filter({ has: receipt }).filter({ visible: true }).click({ position: { x: 8, y: 8 } })
  else await receipt.filter({ visible: true }).first().click()
  await page.getByRole('button', { name: /^Record payment$/ }).click()
  await shot(page, '2-payment')
  await page.locator('[data-sale-status-review-actions]').getByRole('button', { name: 'Apply', exact: true }).click()
  await expect.poll(async () => (await rows(request, `SELECT sale_status FROM sales WHERE id=${Number(owed.id)}`))[0].sale_status, { timeout: 60_000 }).toBe('completed')

  const owner = await (await browser.newContext({ viewport: page.viewportSize() })).newPage()
  listen(owner)
  step = 'sign in (owner)'
  await signInAs(owner, 'admin', seed)

  step = 'take a return'
  await owner.goto(`${MONEY_ORIGIN}/returns`)
  await owner.getByRole('button', { name: 'Add Return', exact: true }).first().click()
  const search = owner.getByPlaceholder('Search by receipt number or sale ID')
  await search.fill(String(sold.receipt_number))
  await search.press('Enter')
  await expect(owner.getByText(rose.name).first()).toBeVisible()
  await owner.getByRole('button', { name: 'Select all', exact: true }).click()
  await owner.getByRole('button', { name: /^Review( ·|$)/ }).click()
  await shot(owner, '3-return')
  await owner.getByRole('button', { name: 'Confirm', exact: true }).last().click()
  await expect.poll(async () => (await rows(request, 'SELECT COUNT(*) AS n FROM returns'))[0].n, { timeout: 60_000 }).toBe(1)

  step = 'write an expense'
  await owner.goto(`${MONEY_ORIGIN}/fees`)
  await owner.getByRole('button', { name: 'Add Expense', exact: true }).filter({ visible: true }).first().click()
  await owner.locator('#fee-label').fill('Walk ice')
  await owner.locator('#fee-amount-usd').fill('1.5')
  await expect(owner.getByText('Select Branch', { exact: true }), 'the only shop is taken by itself').toHaveCount(0)
  await shot(owner, '4-expense')
  await owner.getByRole('button', { name: 'Save Expense', exact: true }).click()
  await expect.poll(async () => (await rows(request, 'SELECT COUNT(*) AS n FROM fees'))[0].n, { timeout: 60_000 }).toBe(1)

  step = 'receive stock'
  await owner.goto(`${MONEY_ORIGIN}/products`)
  await expect(owner.getByText(mint.name).filter({ visible: true }).first(), 'the list is there before the window searches').toBeVisible({ timeout: 60_000 })
  await owner.getByRole('button', { name: 'Adjust stock', exact: true }).filter({ visible: true }).first().click()
  await owner.getByRole('textbox', { name: 'Product or barcode' }).fill(mint.name)
  await owner.getByRole('option').filter({ hasText: mint.name }).first().click()
  const line = owner.locator('[data-stock-session-line]')
  await line.getByRole('spinbutton', { name: 'Qty', exact: true }).fill('7')
  await line.getByRole('combobox', { name: 'Supplier', exact: true }).fill('Walk Supplier')
  await line.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(line).toHaveCount(0)
  const session = owner.getByRole('dialog', { name: 'Add Session' })
  for (let i = 0; i < 2; i += 1) await session.getByRole('button', { name: 'Next', exact: true }).click()
  await shot(owner, '5-stock-in')
  await session.getByRole('button', { name: 'Complete Session', exact: true }).click()
  await expect.poll(async () => (await rows(request, `SELECT SUM(quantity) AS q FROM branch_stock WHERE product_id=${mint.id} AND branch_id=1`))[0].q, { timeout: 60_000 }).toBe(mint.lots[0].quantity - 1 + 7)

  step = 'count the drawer and end the shift'
  await page.goto(`${MONEY_ORIGIN}/pos`)
  if (isMobile) await page.getByRole('button', { name: /^Cart/ }).click()
  await page.getByRole('button', { name: 'End shift', exact: true }).first().click()
  await page.getByLabel('Counted (USD)').fill('75')
  await page.getByLabel('Counted (KHR)').fill('200000')
  await shot(page, '6-count')
  await page.getByRole('button', { name: 'End shift', exact: true }).last().click()
  await expect.poll(async () => (await rows(request, 'SELECT closing_counted_usd AS usd FROM shift_sessions WHERE closed_at IS NOT NULL')).map((row) => row.usd), { timeout: 60_000 }).toEqual([75])

  const inTheDay = [...paused]
  console.log('paused beside the acts:', JSON.stringify([...new Set(inTheDay.map((one) => `${one.step}: ${one.what}`))], null, 1))

  // What is paused, seen by opening it.
  const before = paused.length
  for (const [name, at] of [['dashboard', '/'], ['reports', '/sales#hub:sales:reports'], ['stock count', '/inventory'], ['website editor', '/catalog'], ['files', '/library'], ['users', '/users'], ['settings', '/settings'], ['server', '/server']]) {
    step = `open ${name}`
    await owner.goto(`${MONEY_ORIGIN}${at}`)
    await owner.waitForTimeout(2_500)
    await shot(owner, `7-${name.replace(' ', '-')}`)
  }
  await expect(owner.getByText(/Limited until 07:00/).first()).toBeVisible()
  console.log('paused when opened:', JSON.stringify([...new Set(paused.slice(before).map((one) => `${one.step}: ${one.what}`))], null, 1))
  expect(inTheDay.filter(({ what }) => !what.startsWith('GET ')), 'nothing that saves was refused').toEqual([])
  expect(paused.length, 'the rest is paused').toBeGreaterThan(before)
})
