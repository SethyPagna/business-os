import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { openKhmerPhone, openMore, rowFaults } from './support/rows'

// Chip rows (date presets): on a Khmer 360 px phone they ran past the screen; now what does not fit is in "...".
// Run: E2E_PORT=4730 npx playwright test e2e/rows-chips.spec.ts --project=android-chromium
test.use({ serviceWorkers: 'block' })

const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>

test('the date presets stay on one line at 360 px and the rest are one tap away', async ({ page, context }) => {
  await openKhmerPhone(page, context, '/sales')
  const row = page.locator('[data-date-presets]')
  await expect(row).toBeVisible()
  await expect.poll(() => rowFaults(row)).toEqual([])
  const all = await row.locator('button.chip-rail-item:not([aria-haspopup])').count()
  const shown = await row.locator('button.chip-rail-item:not([aria-haspopup]):visible').count()
  expect(all).toBeGreaterThan(shown)
  const menu = await openMore(page, row)
  const listed = menu.getByRole('menuitemradio')
  await expect(listed).toHaveCount(all - shown)
  const last = (await listed.last().innerText()).trim()
  await listed.last().click()
  // The chosen preset moves into the row and stays marked.
  await expect(row.getByRole('button', { name: last, exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => rowFaults(row)).toEqual([])
})

test('inside a window the "..." list works without closing the date picker or the window', async ({ page, context }) => {
  await openKhmerPhone(page, context, '/sales')
  await page.locator('button[aria-label]').filter({ has: page.locator('svg.lucide-download') }).first().click()
  await page.locator('[data-portal-menu-content]').getByText(km.export_detailed_sales_report || 'Detailed sales report').click()
  const dialog = page.getByRole('dialog').first()
  await dialog.locator('[data-date-range-trigger-values]').click()
  const panel = page.locator('[data-date-time-range-panel]')
  const row = panel.locator('.chip-rail').first()
  await expect.poll(() => rowFaults(row)).toEqual([])
  // Escape closes the list only (openMore checks focus returns and then clicks it open again).
  const menu = await openMore(page, row)
  await expect(panel).toBeVisible()
  const item = menu.getByRole('menuitemradio').last()
  const name = (await item.innerText()).trim()
  await item.click()
  await expect(panel).toBeVisible()
  await expect(row.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog).toBeVisible()
})

test('a desktop keeps every preset in its row, with no "..."', async ({ page, context }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chromium', 'desktop width only')
  await openKhmerPhone(page, context, '/sales', 1440)
  const row = page.locator('[data-date-presets]')
  await expect(row).toBeVisible()
  await expect(row.locator('[data-rail-more]')).toHaveCount(0)
  await expect(row.locator('[data-folded]')).toHaveCount(0)
})
