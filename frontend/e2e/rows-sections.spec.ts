import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { openKhmerPhone, openMore, rowFaults } from './support/rows'

// Section tab boxes and page tabs: on a Khmer 360 px phone they took two or three lines or cut their words.
// Run: E2E_PORT=4730 npx playwright test e2e/rows-sections.spec.ts --project=android-chromium
test.use({ serviceWorkers: 'block' })

test('the Settings section tabs are one line; a folded section still opens', async ({ page, context }) => {
  await openKhmerPhone(page, context, '/settings')
  const row = page.locator('.section-switcher > div').first()
  await expect(row).toBeVisible()
  await expect.poll(() => rowFaults(row)).toEqual([])
  const menu = await openMore(page, row)
  const name = (await menu.getByRole('menuitemradio').first().innerText()).trim()
  await menu.getByRole('menuitemradio').first().click()
  await expect(row.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => rowFaults(row)).toEqual([])
})

test('the server diagnostics tabs keep each label on one line', async ({ page, context }) => {
  await openKhmerPhone(page, context, '/server')
  const row = page.getByRole('button', { pressed: true }).filter({ hasText: /\(\d+\)/ }).locator('xpath=..')
  await expect(row).toBeVisible()
  await expect.poll(() => rowFaults(row)).toEqual([])
  const heights = await row.locator('button:visible').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height))
  expect(Math.max(...heights)).toBeLessThanOrEqual(41)
})

test('the Library tabs show whole words', async ({ page, context }) => {
  await openKhmerPhone(page, context, '/files')
  const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
  const row = page.getByRole('button', { name: km.library_assets, exact: true }).locator('xpath=..')
  await expect(row).toBeVisible()
  await expect.poll(() => rowFaults(row)).toEqual([])
})
