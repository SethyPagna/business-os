import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { MONEY_ORIGIN, adminCall, assertLoopback, loadReady, selectRows, signInAs, type Seed } from '../support/moneyFixture'

/**
 * TIER "SYSTEM" -- the Add stock session (owner, 30 Dec 2026): a found product opens one window with every price, its dates and More; the reasons list
 * is never covered; a line in the list is a name and one row under it; the gift says its name; the wholesale price arrives at the product.
 *
 *   cd frontend && npm run build
 *   node ../cloudflare/scripts/e2e-money-fixture.cjs
 *   E2E_SYSTEM=1 npx playwright test e2e/system/stock-session-window.spec.ts --project=desktop-chromium --workers=1      (and android-chromium)
 *
 * E2E_WALK_SHOTS=<folder> keeps a picture of every step.
 */

let seed: Seed
const SHOTS = process.env.E2E_WALK_SHOTS

test.beforeEach(async ({ request }) => {
  assertLoopback()
  seed = (await loadReady(request)).seed
  test.setTimeout(240_000)
})

async function shot(page: Page, name: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow, `${name} scrolls sideways`).toBeLessThanOrEqual(1)
  if (!SHOTS) return
  const dir = path.join(SHOTS, test.info().project.name)
  fs.mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, `${name}.png`) })
}

const line = (page: Page) => page.locator('[data-stock-session-line]')
const list = (page: Page) => page.getByRole('listbox', { name: 'Reason', exact: true })

/** Every option of an open list answers a finger in its middle: nothing lies over it, and it is on the screen. */
async function nothingOver(page: Page, what: string): Promise<void> {
  await expect(list(page), what).toBeVisible()
  await page.waitForTimeout(200)
  const covered = await list(page).evaluate((node) => {
    const box = node.getBoundingClientRect(), inside = box.top >= 0 && box.bottom <= window.innerHeight + 1 && box.left >= 0 && box.right <= window.innerWidth + 1
    const lost = [...node.querySelectorAll('[role="option"]')].filter((option) => {
      const at = option.getBoundingClientRect(), y = at.top + at.height / 2
      return y > box.top && y < box.bottom && !node.contains(document.elementFromPoint(at.left + at.width / 2, y))
    })
    return { inside, lost: lost.map((option) => option.textContent) }
  })
  expect(covered, what).toEqual({ inside: true, lost: [] })
}

async function pick(page: Page, name: string): Promise<void> {
  await page.getByRole('textbox', { name: 'Product or barcode' }).fill(name)
  await page.getByRole('option').filter({ hasText: name }).first().click()
  await expect(line(page)).toBeVisible({ timeout: 15_000 })
}

test('one window per product, and nothing lies over the reasons', async ({ page, request, isMobile }) => {
  await signInAs(page, 'admin', seed)
  const sizes = isMobile ? [[412, 839], [360, 640]] : [[768, 1024], [1133, 744], [1440, 900]]
  const [first, second] = seed.products
  for (const [index, [width, height]] of sizes.entries()) {
    await page.setViewportSize({ width, height })
    await page.goto(`${MONEY_ORIGIN}/products`)
    await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.includes('fast_stockin')) localStorage.removeItem(key) })
    await page.reload()
    await page.getByRole('button', { name: 'Adjust stock', exact: true }).filter({ visible: true }).first().click()
    await expect(page.getByRole('textbox', { name: 'Product or barcode' })).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-stock-session-shared]').getByRole('alert'), 'opened before the branches were read: it takes one by itself').toHaveCount(0)
    await shot(page, `${width}-1-page`)
    await pick(page, first.name)
    for (const name of ['Qty', 'Cost', 'Price', 'Wholesale']) await expect(line(page).getByRole('spinbutton', { name, exact: true }), name).toBeVisible()
    await line(page).getByRole('spinbutton', { name: 'Wholesale', exact: true }).fill(String(8 + index))
    await shot(page, `${width}-2-window`)
    await line(page).getByRole('button', { name: /^More/ }).click()
    await line(page).getByRole('combobox', { name: 'Reason', exact: true }).click()
    await nothingOver(page, `${width}: the reasons`)
    await shot(page, `${width}-3-reasons`)
    await list(page).getByRole('option').first().click()
    await expect(list(page)).toHaveCount(0)
    await line(page).getByRole('spinbutton', { name: 'Free units', exact: true }).fill('1')
    const supplier = line(page).getByRole('combobox', { name: 'Supplier', exact: true })
    if (await supplier.count()) await supplier.fill('Walk Supplier')
    await shot(page, `${width}-4-more`)
    await line(page).getByRole('button', { name: 'Add', exact: true }).click()
    await expect(line(page)).toHaveCount(0)
    await pick(page, second.name)
    await line(page).getByRole('button', { name: 'Add', exact: true }).click()
    await expect(line(page)).toHaveCount(0)
    const row = page.getByRole('region', { name: 'Items' }).getByRole('listitem').filter({ hasText: second.name })
    await expect(row).toBeVisible()
    const rows = await row.evaluate((node) => { const edit = node.querySelector('button')!; return Math.round(edit.getBoundingClientRect().height) })
    expect(rows, `${width}: a name and one row under it`).toBeLessThanOrEqual(64)
    await row.getByRole('button', { name: 'Free units', exact: true }).click()
    await expect(row.getByRole('status')).toHaveText('Free units')
    await shot(page, `${width}-5-list`)
    await expect(row.getByRole('status')).toHaveCount(0, { timeout: 4000 })
  }
  const session = page.getByRole('dialog', { name: 'Add Session' })
  for (const step of ['payment', 'review']) await session.getByRole('button', { name: 'Next', exact: true }).click().catch((error) => { throw new Error(step + ': ' + error) })
  await expect(session.getByText('Wholesale').first()).toBeVisible()
  await shot(page, 'review')
  await session.getByRole('button', { name: 'Complete Session', exact: true }).click()
  const wanted = 8 + sizes.length - 1
  await expect.poll(async () => (await selectRows(request, `SELECT wholesale_price_usd AS price FROM products WHERE id = ${Number(first.id)}`))[0].price, { timeout: 30_000 }).toBe(wanted)
})

test('several products under one name are chosen from first', async ({ page, request, isMobile }) => {
  for (const [index, price] of [12, 14].entries()) {
    const made = await adminCall(request, '/api/products', 'POST', { name: 'Walk Twin Cream 50ml', barcode: `99000${index + 1}`, brand: 'Walk', unit: 'pcs', selling_price_usd: price, cost_price_usd: 5 + index, wholesale_price_usd: 9, branch_id: seed.branches[0].id, stock_quantity: 0, client_request_id: `walk-twin-${index}-${Date.now()}` })
    expect(made.status, JSON.stringify(made)).toBeLessThan(300)
  }
  await signInAs(page, 'admin', seed)
  await page.setViewportSize(isMobile ? { width: 360, height: 640 } : { width: 1133, height: 744 })
  await page.goto(`${MONEY_ORIGIN}/products`)
  await page.getByRole('button', { name: 'Adjust stock', exact: true }).filter({ visible: true }).first().click()
  await page.getByRole('textbox', { name: 'Product or barcode' }).fill('Walk Twin')
  await page.getByRole('option').filter({ hasText: 'Walk Twin' }).first().click()
  await expect(page.getByText('990002').first()).toBeVisible({ timeout: 15_000 })
  await expect(line(page)).toHaveCount(0)
  await shot(page, 'twins-1-choose')
  await page.getByText('990002').first().click()
  await expect(page.getByText('Barcode', { exact: true }).locator('..'), 'the facts are about the one chosen').toContainText('990002')
  await shot(page, 'twins-2-chosen')
  const select = page.getByRole('button', { name: 'Select', exact: true }).filter({ visible: true }).first()
  await expect(select, 'no scrolling to the button').toBeInViewport({ ratio: 1 })
  await select.click()
  await expect(line(page)).toBeVisible({ timeout: 15_000 })
  await expect(line(page)).toContainText('990002')
  await expect(line(page).getByRole('spinbutton', { name: 'Wholesale', exact: true })).toHaveValue('9')
  await shot(page, 'twins-3-window')
})

test('Remove and Set: the reasons stand free too, and the reasons manager closes alone', async ({ page, isMobile }) => {
  await signInAs(page, 'admin', seed)
  const [width, height] = isMobile ? [360, 640] : [768, 1024]
  await page.setViewportSize({ width, height })
  for (const mode of ['Remove', 'Set']) {
    await page.goto(`${MONEY_ORIGIN}/products`)
    await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.includes('fast_stockin')) localStorage.removeItem(key) })
    await page.reload()
    await page.getByRole('button', { name: 'Adjust stock', exact: true }).filter({ visible: true }).first().click()
    await page.getByRole('radio', { name: mode, exact: true }).click()
    await pick(page, seed.products[2].name)
    await expect(line(page)).toContainText('Shop · Stock')
    if (mode === 'Set') await line(page).getByRole('spinbutton', { name: 'Set to', exact: true }).fill('1')
    await line(page).getByRole('button', { name: 'Reason', exact: true }).click()
    await nothingOver(page, `${mode}: the reasons`)
    await shot(page, `${width}-6-${mode.toLowerCase()}-reasons`)
    await list(page).getByRole('option').last().click()
    await line(page).getByRole('textbox', { name: 'Note', exact: true }).fill('Walk')
    await line(page).getByRole('button', { name: 'Add', exact: true }).click()
    await expect(line(page)).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Items' }).getByRole('listitem')).toHaveCount(1)
    await shot(page, `${width}-7-${mode.toLowerCase()}-list`)
  }
})
