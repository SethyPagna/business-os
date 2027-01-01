import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ADMIN_ORIGIN, seedDeviceSettings } from './support/harness'
import { ROLES } from './support/roleMatrix'
import { openAsRole } from './support/roleSession'
import { gotoAdminPage } from './support/session'
import { answerReasons } from './support/countCauses'

// Adjust stock from a product of the Inventory page (owner, 2 Jan 2027): one window for the one product, and the page's own save refreshes the row
// without ever saying "Changed on another device". The /api answers are page.route() handlers: this proves the screen, not the Worker.
test.use({ serviceWorkers: 'block' })

const SHOTS_DIR = process.env.E2E_SHOTS_DIR || ''
const pack = (language: 'en' | 'km') => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
const ADMIN = ROLES.find(entry => entry.id === 'admin')!
const NAME = 'Window product'

async function open(page: Page, state: { stock: number; reads: string[] }): Promise<void> {
  const row = () => ({ id: 11, name: NAME, unit: 'pcs', barcode: 'BC11', stock_quantity: state.stock, branch_stock: [{ branch_id: 1, branch_name: 'Main shop', quantity: state.stock }] })
  await answerReasons(page)
  await page.route('**/api/branches**', route => route.request().method() === 'GET' ? route.fulfill({ json: [{ id: 1, name: 'Main shop', is_active: 1 }] }) : route.fallback())
  await page.route('**/api/batches?**', route => route.fulfill({ json: { batches: [{ id: 101, product_id: 11, quantity: state.stock, received_at: '2026-10-07', lot_code: '20261007', supplier_name: '' }] } }))
  await page.route(/\/api\/products\/(?:search|by-ids)\b.*[?&]ids=11\b/, route => route.fulfill({ json: { items: [row()], total: 1, page: 1, pageSize: 1 } }))
  await page.route('**/api/inventory-checks/**', route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/inventory-checks', '')
    if (path === '/list' || path === '/overlay') state.reads.push(`${path} ${url.searchParams.get('ids') ?? 'page'}`)
    if (path === '/list') return route.fulfill({ json: { wired: true, projected: false, items: [row()], total: 1, page: 1, pageSize: 20, totalPages: 1, overlay_ids: 150, summary: { ok: 0, issue: 0, not_checked: 1, total: 1, days: [] } } })
    if (path === '/overlay') return route.fulfill({ json: { items: [{ product_id: 11, last_change_at: null }], summary: { ok: 0, issue: 0, not_checked: 1, total: 1, days: [] } } })
    return route.fallback()
  })
  await page.route('**/api/inventory/fast-stock-in/commit', async route => {
    const lines = (route.request().postDataJSON() as { lines: Array<{ key?: string }> }).lines
    state.stock = 5
    // The server's broadcast of this write reaching the page before the write's own answer.
    await page.evaluate(() => { for (const channel of ['products', 'inventory']) window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel, payload: { id: 11, action: 'adjust' } } })) })
    await route.fulfill({ json: { results: lines.map(line => ({ ok: true, key: line.key })) } })
  })
}

const closeButtons = (page: Page) => page.locator('button.window-close:visible')
const dialogs = (page: Page) => page.locator('[role="dialog"]:visible')

for (const language of ['en', 'km'] as const) {
  const words = pack(language)
  test(`Adjust stock from a product is one window and the own save says nothing (${language})`, async ({ browser }, testInfo) => {
    const session = await openAsRole(browser, testInfo.project.name, ADMIN)
    const { page } = session
    if (testInfo.project.name === 'desktop-chromium') await page.setViewportSize({ width: 1440, height: 900 })
    const state = { stock: 8, reads: [] as string[] }
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    const shot = async (name: string) => { if (!SHOTS_DIR) return; mkdirSync(SHOTS_DIR, { recursive: true }); await page.screenshot({ path: join(SHOTS_DIR, `${testInfo.project.name}-${language}-${name}.png`) }) }
    try {
      await open(page, state)
      await session.context.addInitScript(() => { try { window.localStorage.setItem('bos_ios_install_hint_dismissed', String(Date.now())) } catch { /* blocked storage */ } })
      if (language === 'km') await seedDeviceSettings(session.context, ADMIN_ORIGIN, { language })
      await gotoAdminPage(page, '/inventory')
      const openAdjust = async () => {
        await page.getByRole('button', { name: NAME, exact: true }).first().click()
        await page.getByRole('button', { name: words.adjust_stock, exact: true }).click()
        await expect(page.locator('[data-stock-session-line]')).toBeVisible()
      }

      // Untouched: one window, one close button, and closing it leaves nothing behind and asks nothing.
      await openAdjust()
      await expect(dialogs(page)).toHaveCount(1)
      await expect(closeButtons(page)).toHaveCount(1)
      await shot('1-window')
      await closeButtons(page).click()
      await expect(dialogs(page)).toHaveCount(0)

      // Typed: closing asks first.
      await openAdjust()
      const setTo = page.getByRole('spinbutton', { name: words.set_to, exact: true })
      await setTo.fill('5')
      await closeButtons(page).click()
      await expect(page.getByText(words.unsaved_changes_title)).toBeVisible()
      await shot('2-asks')
      await page.getByRole('button', { name: words.back, exact: true }).last().click()
      await expect(setTo).toHaveValue('5')

      // Saved: the same reason and note, then the review, then the one request.
      const reason = page.locator('[data-stock-kind-note] [data-app-select-button]')
      await reason.click()
      await page.locator('[data-app-select-menu] [role="option"]').last().click() // Correction, whatever the language calls it
      await page.locator('[data-stock-kind-note] input[type="text"]').fill('Counted again')
      await page.locator('[data-stock-session-line]').getByRole('button', { name: words.next, exact: true }).click()
      await expect(page.locator('[data-stock-session-review]')).toBeVisible()
      await expect(dialogs(page)).toHaveCount(1)
      await expect(closeButtons(page)).toHaveCount(1)
      // The keyboard is in the session, not on the product's row behind it.
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="region"]')))).toBe(true)
      await shot('3-review')
      // Any appearance of the line counts, however short.
      await page.evaluate(() => {
        const marks = window as unknown as { saidChanged?: boolean }
        new MutationObserver(() => { if (document.querySelector('[data-inventory-check-changed-elsewhere]')) marks.saidChanged = true }).observe(document.body, { childList: true, subtree: true })
      })
      state.reads.length = 0
      await page.getByRole('button', { name: words.complete_session, exact: true }).click()
      await expect(dialogs(page)).toHaveCount(0)
      await expect.poll(() => state.reads.length).toBe(2)
      await expect(page.getByRole('button', { name: NAME, exact: true }).first()).toBeVisible()
      await page.waitForTimeout(800)
      expect(state.reads.sort()).toEqual(['/list 11', '/overlay 11'])
      expect(await page.evaluate(() => (window as unknown as { saidChanged?: boolean }).saidChanged === true)).toBe(false)
      await shot('4-after')

      // Another device: the line is said, and nothing is read for it.
      await page.waitForTimeout(10_500)
      await page.evaluate(() => { window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'products', payload: { id: 11, action: 'update' } } })) })
      await expect(page.locator('[data-inventory-check-changed-elsewhere]')).toBeVisible()
      expect(state.reads).toHaveLength(2)
      expect(pageErrors).toEqual([])
    } finally {
      await session.close()
    }
  })
}
