import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { ADMIN_ORIGIN, DEVICE_SETTINGS_KEY, STOREFRONT_EN_LABELS, seedDeviceSettings, seedStorefrontLanguage, storefrontSectionTab } from './support/harness'
import { STOREFRONT_ORIGIN } from '../playwright.config'
import { E2E_ACCOUNTS, gotoAdminPage, signIn } from './support/session'

// Three places that were hard to use on a phone: ordering without dragging (Website editor), field text size on the
// customer pages, and the receipt window. PHONE_EASE_SHOTS=<folder> keeps the pictures.
// Run: E2E_PORT=4371 npx playwright test e2e/phone-ease.spec.ts --project=ios-webkit
test.use({ serviceWorkers: 'block' })

const shot = async (page: Page, name: string) => {
  if (process.env.PHONE_EASE_SHOTS) await page.screenshot({ path: `${process.env.PHONE_EASE_SHOTS}/${name}.png` })
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)

for (const language of ['en', 'km'] as const) {
  test(`promotion cards and About blocks move with up and down buttons (${language})`, async ({ page, context }) => {
    const scope = randomUUID()
    const seeded = await context.request.post(`${ADMIN_ORIGIN}/__e2e/settings?scope=${scope}`, {
      data: {
        customer_portal_promo_items: JSON.stringify([{ id: 'promo-a', title: 'Alpha' }, { id: 'promo-b', title: 'Beta' }]),
        customer_portal_about_blocks: JSON.stringify([{ id: 'about-a', type: 'text', title: 'First', body: 'one' }, { id: 'about-b', type: 'text', title: 'Second', body: 'two' }]),
      },
    })
    expect(seeded.ok()).toBe(true)
    await context.addCookies([{ name: 'e2e_settings_scope', value: scope, url: ADMIN_ORIGIN }])
    await context.addInitScript((key) => {
      try { window.localStorage.setItem(key, String(Date.now())) } catch { /* blocked storage */ }
    }, `${DEVICE_SETTINGS_KEY}:ios-install-hint-dismissed-at-v1`)
    await signIn(page, E2E_ACCOUNTS.cashierA)
    if (language !== 'en') await seedDeviceSettings(context, ADMIN_ORIGIN, { language })
    await gotoAdminPage(page, '/catalog')
    const editor = page.locator('#portal-editor-top')
    await expect(editor).toBeVisible({ timeout: 30_000 })

    for (const [section, prefix] of [['posts', 'portal-promo-title-'], ['about', 'portal-about-block-title-']]) {
      const picker = editor.locator('button[aria-haspopup="menu"]')
      if (await picker.isVisible()) {
        await picker.click()
        await editor.locator(`[role="menuitemradio"][data-editor-section="${section}"]`).click()
      } else await editor.locator(`[role="tab"][data-editor-section="${section}"]`).click()
      const titles = editor.locator(`input[id^="${prefix}"]`)
      await expect(titles).toHaveCount(2)
      const before = await titles.evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value))
      const cards = editor.locator('article').filter({ has: page.locator(`input[id^="${prefix}"]`) })
      const up = (index: number) => cards.nth(index).locator('button[title]:has(svg.lucide-chevron-up)')
      const down = (index: number) => cards.nth(index).locator('button[title]:has(svg.lucide-chevron-down)')
      await expect(up(0)).toBeDisabled()
      await expect(down(1)).toBeDisabled()
      for (const button of [up(0), down(0)]) {
        const box = (await button.boundingBox())!
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
      }
      const values = () => titles.evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value))
      // A tap aimed while the page is still sliding the app header away is lost (see website-editor.spec.ts):
      // bring the button to the middle and wait until it stands still.
      const press = async (button: ReturnType<typeof up>) => {
        await button.evaluate((node) => node.scrollIntoView({ block: 'center' }))
        await expect.poll(async () => {
          const at = async () => Math.round((await button.boundingBox())!.y)
          const first = await at()
          await page.waitForTimeout(400)
          return first === await at()
        }).toBe(true)
        await button.click()
      }
      await press(down(0))
      await expect.poll(values).toEqual([before[1], before[0]])
      await press(up(1))
      await expect.poll(values).toEqual(before)
      await press(down(0))
      await expect.poll(values).toEqual([before[1], before[0]])
      await down(0).scrollIntoViewIfNeeded()
      expect(await overflow(page)).toBeLessThanOrEqual(0)
      await shot(page, `editor-${section}-${language}`)
    }
  })

  test(`customer page fields are 16px on a touch screen of any width (${language})`, async ({ page, context, hasTouch }) => {
    test.skip(!hasTouch, 'touch screens only')
    await seedStorefrontLanguage(context, STOREFRONT_ORIGIN, language)
    await page.goto(`${STOREFRONT_ORIGIN}/`)
    const field = page.locator('#portal-product-search')
    await expect(async () => {
      await page.locator('nav button:has(svg.lucide-shopping-bag)').first().click()
      await expect(field).toBeVisible({ timeout: 3_000 })
    }).toPass()
    const measure = async (name: string) => {
      for (const [width, height] of [[360, 780], [390, 844], [844, 390]]) {
        await page.setViewportSize({ width, height })
        const sizes = await page.locator('input:visible, select:visible, textarea:visible').evaluateAll((nodes) => nodes.map((node) => parseFloat(getComputedStyle(node).fontSize)))
        expect(sizes.length, `${name}: fields on screen at ${width}px`).toBeGreaterThan(0)
        expect(Math.min(...sizes), `${name}: smallest field at ${width}px`).toBeGreaterThanOrEqual(16)
        expect(await overflow(page), `${name}: sideways scroll at ${width}px`).toBeLessThanOrEqual(0)
        await shot(page, `customer-${name}-${width}-${language}`)
      }
    }
    await measure('products')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('button:has(svg.lucide-user)').first().click()
    await expect(page.locator('input[type="password"]:visible').first()).toBeVisible()
    await measure('account')
  })

  // The fixture server cannot price a sale, so the till cannot be driven to a receipt here. The window's own two class
  // strings are read from POS.tsx and drawn in the built app, with a tall receipt inside. A notch cannot be emulated.
  test(`the receipt window keeps its own room at the edges (${language})`, async ({ page, context }) => {
    const pos = readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8')
    const at = pos.indexOf('{receiptQueue.length > 0 ? (')
    const [outer, inner] = [...pos.slice(at, at + 900).matchAll(/className="([^"]*)"/g)].map((match) => match[1])
    await signIn(page, E2E_ACCOUNTS.cashierA)
    if (language !== 'en') await seedDeviceSettings(context, ADMIN_ORIGIN, { language })
    await page.goto(`${ADMIN_ORIGIN}/pos`)
    await expect(page.getByText('E2E Product 002 Belle Roux', { exact: true }).first()).toBeVisible()
    await page.evaluate(([outerClass, innerClass]) => {
      const dialog = Object.assign(document.createElement('div'), { id: 'receipt-room', className: outerClass })
      const panel = Object.assign(document.createElement('div'), { className: innerClass })
      panel.append(Object.assign(document.createElement('div'), { style: 'height:3000px;flex:1 1 auto;min-height:0' }))
      dialog.append(panel)
      document.body.append(dialog)
    }, [outer, inner])
    const dialog = page.locator('#receipt-room')
    const panel = (await dialog.locator(':scope > div').boundingBox())!
    expect(await dialog.evaluate((node) => getComputedStyle(node).paddingTop)).toBe('12px')
    expect(panel.y).toBeGreaterThanOrEqual(12)
    expect(panel.y + panel.height).toBeLessThanOrEqual(page.viewportSize()!.height - 12)
    expect(panel.x).toBeGreaterThanOrEqual(12)
    expect(await overflow(page)).toBeLessThanOrEqual(0)
    await shot(page, `receipt-window-standin-${language}`)
  })
}
