import { expect, type Page } from '@playwright/test'

/** The saved reasons a count below stock chooses from. */
export const answerReasons = (page: Page) => page.route('**/api/inventory/reasons', route => route.fulfill({ json: { items: [
  { type: 'adjust', label: 'Broken', counts_as: 'broken' }, { type: 'adjust', label: 'Correction', counts_as: 'count' }] } }))

/** Says what every count that differs asks: a reason below stock (Correction), and a note. */
export async function sayCauses(page: Page): Promise<void> {
  for (const reason of await page.locator('[data-check-cause="reason-note"] [data-app-select-button]').all()) {
    await expect(reason).toBeEnabled()
    await reason.click()
    await page.locator('[data-app-select-menu] [role="option"]', { hasText: 'Correction' }).click()
    await expect(reason).toHaveText('Correction')
  }
  for (const note of await page.locator('[data-check-cause] input[type="text"]').all()) await note.fill('Counted again')
}
