import { expect, type Page } from '@playwright/test'

/** The saved reasons a count below stock chooses from. */
export const answerReasons = (page: Page) => page.route('**/api/inventory/reasons', route => route.fulfill({ json: { items: [
  { type: 'adjust', label: 'Broken', counts_as: 'broken' }, { type: 'adjust', label: 'Correction', counts_as: 'count' }] } }))

/** Says what every count that differs asks: a reason below stock (Correction), and a note. */
export async function sayCauses(page: Page): Promise<void> {
  for (const reason of await page.locator('[data-check-cause="reason-note"] [data-app-select-button]').all()) {
    await expect(reason).toBeEnabled()
    // For 0.4 s after a sheet's button the page ignores presses on the rows (dismissClickSwallow.ts); a test is faster than that, a person is not.
    const choice = page.locator('[data-app-select-menu] [role="option"]', { hasText: 'Correction' })
    await expect(async () => { if (!await choice.isVisible()) await reason.click(); await expect(choice).toBeVisible({ timeout: 250 }) }).toPass({ timeout: 10_000 })
    await choice.click()
    await expect(reason).toHaveText('Correction')
  }
  for (const note of await page.locator('[data-check-cause] input[type="text"]').all()) await note.fill('Counted again')
}
