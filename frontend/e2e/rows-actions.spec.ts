import { expect, test } from '@playwright/test'
import { openKhmerPhone } from './support/rows'

// The contact action rows: in Khmer at 360 px the long "add" words pushed the row past the screen.
// Run: E2E_PORT=4730 npx playwright test e2e/rows-actions.spec.ts --project=android-chromium
test.use({ serviceWorkers: 'block' })

test('the delivery action row fits: the main action is a plus and one word', async ({ page, context }) => {
  await openKhmerPhone(page, context, '/delivery-contacts')
  const add = page.locator('button.bg-blue-600[aria-label]').filter({ has: page.locator('svg') }).first()
  await expect(add).toBeVisible()
  const row = add.locator('xpath=..')
  await expect.poll(() => row.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  await expect(add).toHaveText('បន្ថែម', { useInnerText: true })
  // The full words are still its name for a screen reader.
  expect((await add.getAttribute('aria-label'))!.length).toBeGreaterThan('បន្ថែម'.length)
})
