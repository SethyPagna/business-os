import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { adminCall, assertLoopback, loadReady, selectRows, signInAs, type Seed } from '../support/moneyFixture'
import { addToCart, attachCustomer, completeSale, openPos, setLinePrice, showCart, tapExact } from '../support/posDriver'

/**
 * TIER "SYSTEM" -- a discount above the limit, from the till to the answer and back, with two people signed in at once.
 *
 *   cd frontend && npm run build
 *   E2E_MONEY_LIVE=1 node ../cloudflare/scripts/e2e-money-fixture.cjs      (a fresh fixture per browser project, with the live connection)
 *   E2E_SYSTEM=1 npx playwright test e2e/system/discount-approval.spec.ts --project=desktop-chromium --workers=1
 *   (and --project=android-chromium for the phone size)
 *
 * Every name is made up. E2E_WALK_SHOTS=<folder> keeps a picture of every step.
 */

let seed: Seed
const SHOTS = process.env.E2E_WALK_SHOTS

test.beforeEach(async ({ page, request, isMobile }) => {
  assertLoopback()
  seed = (await loadReady(request)).seed
  expect((await adminCall(request, '/api/settings', 'POST', { pos_discount_admin_percent: '20' })).status).toBe(200)
  expect((await selectRows(request, "SELECT value FROM settings WHERE key='pos_discount_admin_percent'"))[0]?.value).toBe('20')
  // The iPad mini on its side is the narrowest till that shows products and order together.
  if (!isMobile) await page.setViewportSize({ width: 1133, height: 744 })
  test.setTimeout(420_000)
})

async function shot(page: Page, name: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(1)
  if (!SHOTS) return
  const dir = path.join(SHOTS, test.info().project.name)
  fs.mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, `${name}.png`) })
}

async function openTill(page: Page): Promise<void> {
  await signInAs(page, 'cashier', seed)
  await openPos(page, seed)
  const gate = page.getByText('Register opening cash').first()
  if (!await gate.waitFor({ timeout: 8000 }).then(() => true, () => false)) return
  await page.getByLabel('Opening cash (USD)').fill('50')
  await page.getByLabel('Opening cash (KHR)').fill('200000')
  await page.getByRole('button', { name: 'Start shift' }).click()
  await expect(gate).toBeHidden()
}

const state = (page: Page, kind: string) => page.locator(`[data-discount-approval="${kind}"]`)
const tab = (page: Page, number: number) => page.getByText(`Order ${number}`, { exact: true }).locator('xpath=..')

async function askFor(page: Page, price: string, reason: string): Promise<void> {
  await setLinePrice(page, seed.products[0].name, price)
  await state(page, 'needed').getByRole('button', { name: 'Ask', exact: true }).click()
  await page.locator('#discount-request-reason').fill(reason)
  await shot(page, `ask-${price}`)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(state(page, 'open')).toBeVisible({ timeout: 30_000 })
}

test('the answer reaches a till that serves the next customer, and the sale keeps who said yes', async ({ page, browser, request, isMobile }) => {
  const product = seed.products[0]
  await openTill(page)
  await addToCart(page, product, product.lots[0])
  await showCart(page)
  await askFor(page, '9', 'She buys every week')

  await page.locator('button.border-dashed').first().click()
  await expect(state(page, 'open'), 'the second order asks for nothing').toHaveCount(0)
  await expect(page.locator('[data-discount-answer]'), 'nothing is answered yet').toHaveCount(0)

  const office = await browser.newContext(isMobile ? { viewport: { width: 412, height: 839 }, hasTouch: true, isMobile: true } : { viewport: { width: 1133, height: 744 } })
  try {
    const admin = await office.newPage()
    await signInAs(admin, 'admin', seed)
    const card = admin.locator('[data-approval-popups] [data-approval-id]')
    await expect(card, 'it comes by itself').toHaveCount(1, { timeout: 60_000 })
    for (const text of [product.name, 'She buys every week', seed.actors.cashier.username]) await expect(card).toContainText(text)
    await shot(admin, 'admin-asked')
    await card.getByRole('button', { name: 'Change', exact: true }).click()
    await card.locator('input[name="approval_price"]').fill('10')
    await card.locator('input[name="approval_note"]').fill('Not below 10')
    await shot(admin, 'admin-change')
    await card.getByRole('button', { name: /^(Send|Approve)/ }).click()
    await expect(card).toHaveCount(0)

    await expect(tab(page, 1).locator('[data-discount-answer="approved"]'), 'the first order says that it was answered').toBeVisible({ timeout: 30_000 })
    await shot(page, 'tab-approved')
    await tab(page, 1).click()
    await expect(page.locator('[data-discount-answer]'), 'on screen the order says it in words').toHaveCount(0)
    await expect(state(page, 'changed')).toContainText('Not below 10')
    await shot(page, 'till-changed')
    await state(page, 'changed').getByRole('button', { name: /^Use / }).click()
    await expect(state(page, 'approved')).toContainText(seed.actors.admin.username)
    await tapExact(page, 'usd')
    const saved = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sales' && response.request().method() === 'POST')
    await completeSale(page, 'completed')
    expect((await saved).status()).toBe(200)
    const [line] = await selectRows(request, 'SELECT applied_price_usd,quantity FROM sale_items ORDER BY id DESC LIMIT 1')
    expect([Number(line.applied_price_usd), Number(line.quantity)]).toEqual([10, 1])
    const [asked] = await selectRows(request, "SELECT status,reviewed_by_name,entity_id FROM pending_actions WHERE action_type='discount' ORDER BY id DESC LIMIT 1")
    const [sale] = await selectRows(request, 'SELECT id FROM sales ORDER BY id DESC LIMIT 1')
    expect([asked.status, asked.reviewed_by_name, Number(asked.entity_id)]).toEqual(['approved', seed.actors.admin.username, Number(sale.id)])
  } finally { await office.close() }
})

test('a yes for one customer is gone when the order gets another one', async ({ page, request }) => {
  const product = seed.products[0]
  await openTill(page)
  await addToCart(page, product, product.lots[0])
  await attachCustomer(page, seed.customer.name)
  await askFor(page, '8', 'Birthday')
  const [asked] = await selectRows(request, "SELECT id,payload_json FROM pending_actions WHERE action_type='discount' AND status='open' ORDER BY id DESC LIMIT 1")
  expect(JSON.parse(String(asked.payload_json)).customer.name).toBe(seed.customer.name)
  expect((await adminCall(request, `/api/review/${asked.id}/approve`, 'POST', {})).status).toBe(200)
  await expect(state(page, 'approved')).toContainText(seed.actors.admin.username, { timeout: 30_000 })
  await shot(page, 'customer-approved')

  await page.locator('#pos-customer-search').locator('xpath=..').getByRole('button', { name: 'Clear', exact: true }).click()
  await expect(state(page, 'needed')).toBeVisible()
  await shot(page, 'customer-gone')
  await tapExact(page, 'usd')
  await completeSale(page, 'completed')
  await expect(page.locator('#discount-request-reason'), 'the sale asks again').toBeVisible({ timeout: 15_000 })
})
