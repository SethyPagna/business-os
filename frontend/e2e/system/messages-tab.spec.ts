import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { MONEY_ORIGIN, adminCall, assertLoopback, loadReady, selectRows, signInAs, type Seed } from '../support/moneyFixture'
import { addToCart, attachCustomer, openPos, setLinePrice, showCart } from '../support/posDriver'

/**
 * TIER "SYSTEM" -- Messages under Notes: a request is asked at the till, stands in Messages for both people, is answered there and stays with its answer.
 *
 *   cd frontend && npm run build
 *   E2E_MONEY_LIVE=1 node ../cloudflare/scripts/e2e-money-fixture.cjs
 *   E2E_SYSTEM=1 npx playwright test e2e/system/messages-tab.spec.ts --project=desktop-chromium --workers=1      (and android-chromium)
 *
 * Every name is made up. E2E_WALK_SHOTS=<folder> keeps a picture of every step.
 */

let seed: Seed
const SHOTS = process.env.E2E_WALK_SHOTS

test.beforeEach(async ({ page, request, isMobile }) => {
  assertLoopback()
  seed = (await loadReady(request)).seed
  expect((await adminCall(request, '/api/settings', 'POST', { pos_discount_admin_percent: '20' })).status).toBe(200)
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

async function ask(page: Page, price: string, reason: string): Promise<void> {
  await setLinePrice(page, seed.products[0].name, price)
  await page.locator('[data-discount-approval="needed"]').getByRole('button', { name: 'Ask', exact: true }).click()
  await page.locator('#discount-request-reason').fill(reason)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('[data-discount-approval="open"]')).toBeVisible({ timeout: 30_000 })
}

// On a phone the menu holds the parts of a page, as for Sales; elsewhere they are tabs with the number of requests that wait.
async function openMessages(page: Page, isMobile: boolean, waiting?: string): Promise<void> {
  if (isMobile) { await page.goto(`${MONEY_ORIGIN}/#hub:notes:messages`); return }
  await page.goto(`${MONEY_ORIGIN}/notes`)
  const messages = page.getByRole('tab', { name: /^Messages/ }).or(page.getByRole('button', { name: /^Messages/ })).first()
  if (waiting) await expect(messages).toContainText(waiting, { timeout: 60_000 })
  await messages.click()
}

test('a request and its answer stand in Messages for both', async ({ page, browser, request, isMobile }) => {
  await signInAs(page, 'cashier', seed)
  await openPos(page, seed)
  const gate = page.getByText('Register opening cash').first()
  if (await gate.waitFor({ timeout: 8000 }).then(() => true, () => false)) {
    await page.getByLabel('Opening cash (USD)').fill('50'); await page.getByLabel('Opening cash (KHR)').fill('200000')
    await page.getByRole('button', { name: 'Start shift' }).click()
  }
  await addToCart(page, seed.products[0], seed.products[0].lots[0])
  await attachCustomer(page, seed.customer.name)
  await showCart(page).catch(() => undefined)
  await ask(page, '9', 'She buys every week')
  const [first] = await selectRows(request, "SELECT id FROM pending_actions WHERE action_type='discount' ORDER BY id DESC LIMIT 1")
  expect((await adminCall(request, `/api/review/${first.id}/reject`, 'POST', { reason: 'Too low for this one' })).status).toBe(200)
  await page.locator('[data-discount-approval="rejected"]').getByRole('button').click()
  await page.locator('#discount-request-reason').fill('Birthday, she brings two friends')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('[data-discount-approval="open"]')).toBeVisible({ timeout: 30_000 })

  const office = await browser.newContext(isMobile ? { viewport: { width: 412, height: 839 }, hasTouch: true, isMobile: true } : { viewport: { width: 1133, height: 744 } })
  try {
    const admin = await office.newPage()
    await signInAs(admin, 'admin', seed)
    await openMessages(admin, isMobile, '1')
    await expect(admin.getByText('Birthday, she brings two friends').last()).toBeVisible({ timeout: 30_000 })
    await expect(admin.locator('[data-approval-popups]'), 'the request stands on the page, no pop-up lies over it').toHaveCount(0)
    await shot(admin, 'admin-for-me')
    if (!isMobile) for (const width of [1440, 820]) { await admin.setViewportSize({ width, height: 900 }); await shot(admin, `admin-for-me-${width}`) }
    await admin.getByRole('button', { name: 'All', exact: true }).first().click()
    await expect(admin.getByText('Too low for this one').first()).toBeVisible({ timeout: 30_000 })
    await shot(admin, 'admin-all')
  } finally { await office.close() }
  await openMessages(page, isMobile)
  await expect(page.getByText('Too low for this one').first()).toBeVisible({ timeout: 30_000 })
  await shot(page, 'cashier-mine')
})
