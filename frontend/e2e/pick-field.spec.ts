import { expect, test } from '@playwright/test'
import { ADMIN_ORIGIN } from './support/harness'
import { APP_ROOT, E2E_ACCOUNTS, signIn } from './support/session'

// A field with choices, on the Expense form's Label (owner, 1 January: an iPhone draws no arrow of its own).
// Run: E2E_PORT=4731 npx playwright test e2e/pick-field.spec.ts
test.use({ serviceWorkers: 'block' })

const STUBS: Array<[string, unknown]> = [
  ['**/api/fees', { fees: [], total: 0 }],
  ['**/api/fees/labels', { labels: [{ label: 'Grab', fee_type: 'delivery' }, { label: 'Staff lunch', fee_type: 'expense' }] }],
  ['**/api/fees/types', { types: [] }],
]

test('the label field has its arrow, shows the choices on a touch, narrows and fills', async ({ page, hasTouch }) => {
  for (const [url, body] of STUBS) await page.route(url, (route) => (route.request().method() === 'GET' ? route.fulfill({ json: body }) : route.fallback()))
  await signIn(page, E2E_ACCOUNTS.cashierA)
  await page.goto(`${ADMIN_ORIGIN}/fees`)
  await expect(page.locator(APP_ROOT)).toBeVisible()
  await page.getByRole('button', { name: 'Add Expense', exact: true }).first().click()

  const field = page.locator('#fee-label')
  const arrow = page.locator('[data-field-arrow][aria-controls="fee-label-suggestions"]')
  const choices = page.locator('#fee-label-suggestions').getByRole('option')
  await expect(arrow).toBeVisible()
  const size = await arrow.boundingBox()
  expect(Math.min(size!.width, size!.height)).toBeGreaterThanOrEqual(44)
  // Under 16px an iPhone zooms the page when the field takes the focus.
  if (hasTouch) expect(await field.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16)

  const press = (target: typeof arrow) => (hasTouch ? target.tap() : target.click())
  await press(arrow)
  await expect(choices).toHaveText(['Grab', 'Staff lunch'])
  await field.fill('lunch')
  await expect(choices).toHaveText(['Staff lunch'])
  await press(choices.first())
  await expect(field).toHaveValue('Staff lunch')
  await expect(choices).toHaveCount(0)
  // Opened again from the filled field, everything is there, the chosen one marked.
  await press(field)
  await expect(choices).toHaveCount(2)
  await expect(page.locator('#fee-label-suggestions [aria-current="true"]')).toContainText('Staff lunch')
})
