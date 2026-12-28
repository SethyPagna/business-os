import { expect, test, type Page } from '@playwright/test'
import { STOREFRONT_ORIGIN, collectPageHealth, expectNoRuntimeErrors, seedStorefrontLanguage } from './support/harness'
import { stubStorefrontConfig } from './support/storefrontStub'

/**
 * storefront-contact-menu.spec.ts -- the Contact entry point in the storefront header row (owner asks A57, A58, 21 Nov 2026; moved from the
 * bottom-right dock into the header on 4 Dec 2026).
 *
 *  - Contact is one button in the top row at every width: it opens a panel of the shop's accounts and chat channels, each row the brand icon and the
 *    real name or number, never "@name"; it closes with Escape, a tap outside or a row, and gives focus back to its button.
 *  - Nothing floats any more: no dock, no stack of round buttons, no right-hand column of chat buttons, no chip row. The section tabs follow the one
 *    header row directly.
 *  - A shop with nothing configured has no Contact button at all.
 *
 * Intentionally gone with the dock (so no assertion remains for them): the 1888 px switch between a five-button stack and one round menu button, the
 * phone menu whose first row was Contact, and the rule that the header holds no buttons (it now holds Contact, Saved, Account, Language, Theme).
 * Each row's page and message links are asserted in public-header.spec.ts.
 *
 * RUN ONLY THIS FILE:  cd frontend && npx playwright test storefront-contact-menu
 *
 * Each test names the wrong implementation it catches. Handles are synthetic: the repository is public.
 */

test.use({ serviceWorkers: 'block' })

const SHOP = {
  businessName: 'Sample Cosmetics',
  businessPhone: '',
  businessEmail: '',
  links: { website: '', facebook: 'https://www.facebook.com/share/1ABCsample', instagram: 'https://instagram.com/sample_ig', telegram: 'https://t.me/sample_tg?direct' },
  linkLabels: { website: 'Website', facebook: 'Facebook', instagram: 'Instagram', telegram: 'Telegram' },
  contactLinks: { messenger: 'https://m.me/sample.page', telegram: 'https://t.me/sample_tg?direct', whatsapp: '', phone: '+855 12 345 678', instagram: '' },
  contactLinkLabels: { messenger: 'Messenger', telegram: 'Telegram', whatsapp: 'WhatsApp', phone: '', instagram: 'Instagram' },
  showFacebook: true,
  showInstagram: true,
  showTelegram: true,
  showWebsite: true,
  showContactMessenger: true,
  showContactTelegram: true,
  showContactInstagram: true,
  showContactWhatsapp: false,
  showContactPhone: true,
  showPhone: false,
  showEmail: false,
  showAddress: false,
}

async function openStorefront(page: Page, width: number, patch: Record<string, unknown> = SHOP, language: 'en' | 'km' = 'en'): Promise<void> {
  await page.setViewportSize({ width, height: width < 700 ? 760 : 900 })
  await seedStorefrontLanguage(page.context(), STOREFRONT_ORIGIN, language)
  await stubStorefrontConfig(page, patch)
  await page.goto(`${STOREFRONT_ORIGIN}/`, { waitUntil: 'load' })
  await expect(page.locator('header.portal-header-shell')).toBeVisible()
}

const WIDE = 1920
const trigger = (page: Page) => page.locator('header.portal-header-shell [data-portal-contact-trigger]')
const panel = (page: Page) => page.locator('[data-portal-contact-panel]')
const rows = (page: Page) => page.locator('[data-portal-contact-panel] > li')

test.describe('Contact panel', () => {
  test('the header Contact button opens one row per account and chat channel, in a fixed order, names without "@"', async ({ page }) => {
    // CATCHES: a platform dropped from the panel, rows out of order, a platform word as the only text, a leading "@" on any name, a row with no action.
    const health = collectPageHealth(page)
    await openStorefront(page, WIDE)
    await trigger(page).click()
    await expect(rows(page)).toHaveCount(4)
    const platforms = await rows(page).evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-portal-contact-platform')))
    expect(platforms).toEqual(['facebook', 'instagram', 'telegram', 'phone'])
    const texts = await rows(page).evaluateAll((nodes) => nodes.map((node) => (node.textContent || '').trim()))
    expect(texts).toEqual([
      'sample.pageVisit page: Facebook sample.pageMessage: Facebook sample.page',
      'sample_igVisit page: Instagram sample_igMessage: Instagram sample_ig',
      'sample_tgVisit page: Telegram sample_tgMessage: Telegram sample_tg',
      '+855 12 345 678Call us: +855 12 345 678',
    ])
    for (const text of texts) expect(text).not.toMatch(/^@|\s@/)
    const actions = await rows(page).evaluateAll((nodes) => nodes.map((node) => node.querySelectorAll('a').length))
    for (const count of actions) expect(count).toBeGreaterThan(0)
    expectNoRuntimeErrors(health)
  })

  test('Contact is in the header row at every width, and no dock, stack or floating chat button exists', async ({ page }) => {
    // CATCHES: a phone or laptop with no way to reach Contact, the dock or its stack coming back at some width, or a chat button floating over the page.
    for (const width of [390, 800, 1366, WIDE]) {
      await openStorefront(page, width)
      await expect(trigger(page), `Contact button at ${width}px`).toBeVisible()
      await expect(page.locator('[data-portal-dock], [data-portal-dock-wide], [data-portal-dock-small], [data-portal-dock-button], [data-portal-contact-float]'), `no floating dock at ${width}px`).toHaveCount(0)
      const box = await trigger(page).boundingBox()
      const header = await page.locator('header.portal-header-shell').boundingBox()
      expect(box && header && box.y >= header.y && box.y + box.height <= header.y + header.height + 1, `Contact sits inside the header row at ${width}px`).toBe(true)
      await trigger(page).click()
      await expect(rows(page), `rows at ${width}px`).toHaveCount(4)
      await page.keyboard.press('Escape')
      await expect(panel(page)).toHaveCount(0)
    }
  })

  test('nothing but the page itself is fixed over it: no chip row, no floating chat buttons, the tab strip follows the header row', async ({ page }) => {
    // CATCHES: the 56 px social row, a right-hand column of chat buttons, a round menu button in a screen corner, or a gap between header and tabs.
    for (const width of [390, WIDE]) {
      await openStorefront(page, width)
      await expect(page.locator('[data-portal-social-row]')).toHaveCount(0)
      await expect(page.locator('[data-portal-contact-float]')).toHaveCount(0)
      const strays = await page.evaluate(() => [...document.querySelectorAll('button, a')]
        .filter((element) => {
          for (let node: Element | null = element; node && node !== document.body; node = node.parentElement) {
            if (getComputedStyle(node).position === 'fixed') {
              const isNotice = !!node.querySelector('button[aria-label="Dismiss notification"]')
              return !isNotice && !/^Move to (top|bottom)$/.test(element.getAttribute('aria-label') || '')
            }
          }
          return false
        })
        .map((element) => (element.getAttribute('aria-label') || element.textContent || element.tagName).trim().slice(0, 40)))
      expect(strays, `fixed controls other than the two scroll buttons and the install notice at ${width}px`).toEqual([])
      const header = await page.locator('header.portal-header-shell').boundingBox()
      const nav = await page.locator('.portal-nav-shell').boundingBox()
      expect(header && nav && nav.y - (header.y + header.height), 'the tab strip follows the header row directly').toBeLessThanOrEqual(2)
    }
  })

  test('Escape closes the panel and returns focus to the Contact button; a tap outside closes it and the page behind takes the tap', async ({ page }) => {
    // CATCHES: a panel that leaves focus on the page body after closing, or one that traps the page (a tap outside is swallowed, the panel stays).
    for (const width of [WIDE, 390]) {
      await openStorefront(page, width)
      await trigger(page).click()
      await expect(rows(page).first()).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(panel(page)).toHaveCount(0)
      await expect(trigger(page), `focus returns to the button at ${width}px`).toBeFocused()
      await trigger(page).click()
      await expect(rows(page).first()).toBeVisible()
      // The tapped control is a section link (never any other control, so nothing else can act), chosen by geometry: not the current one, and
      // fully inside the window and clear of the open panel. At a phone width the panel covers the whole row, so the page is scrolled until one is.
      // The panel is fixed to the top of the window, so the link row can never scroll clear of it at a phone width; there the footer's own
      // section links (the same sections, same effect) are the clear ones further down the page.
      let tappedKey: string | null = null
      for (let scrollTo = 0; scrollTo <= 6000 && !tappedKey; scrollTo += 100) {
        tappedKey = await page.evaluate((top) => {
          window.scrollTo(0, top)
          const box = document.querySelector('[data-portal-menu-content]')?.getBoundingClientRect()
          if (!box) return null
          const clear = (control: Element) => {
            const r = control.getBoundingClientRect()
            const apart = r.right <= box.left || r.left >= box.right || r.bottom <= box.top || r.top >= box.bottom
            return apart && r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight
          }
          const navItems = [...document.querySelectorAll('[data-portal-nav-item]')]
          const notCurrent = (item: Element) => item.getAttribute('aria-current') !== 'page'
          const direct = navItems.find((item) => notCurrent(item) && clear(item))
          if (direct) return direct.getAttribute('data-portal-nav-item')
          for (const link of document.querySelectorAll('[data-portal-footer-quick-links] button')) {
            const item = navItems.find((candidate) => (candidate as HTMLElement).innerText.trim() === (link as HTMLElement).innerText.trim())
            if (!item || !notCurrent(item) || !clear(link)) continue
            link.setAttribute('data-e2e-outside-tap', 'true')
            return item.getAttribute('data-portal-nav-item')
          }
          return null
        }, scrollTo)
      }
      expect(tappedKey, `a section link lies clear of the open panel at ${width}px`).not.toBeNull()
      await expect(panel(page), `the panel is still open before the tap at ${width}px`).toHaveCount(1)
      const marked = page.locator('[data-e2e-outside-tap="true"]')
      const outsideControl = page.locator(`[data-portal-nav-item="${tappedKey}"]`)
      if (await marked.count()) await marked.click()
      else await outsideControl.click()
      await expect(panel(page), `a tap outside closes the panel at ${width}px`).toHaveCount(0)
      await expect(outsideControl, `the tap acted: the section became current at ${width}px`).toHaveAttribute('aria-current', 'page')
    }
  })

  test('Contact has an accessible name and no tooltip; the word shows from 640 px and is not rewritable by a page translator', async ({ page }) => {
    // CATCHES: an icon-only button with no name, a title tooltip, or a Contact word a page translator could rewrite.
    await openStorefront(page, WIDE)
    await expect(trigger(page)).toHaveAttribute('aria-label', 'Contact us')
    await expect(trigger(page)).not.toHaveAttribute('title', /.*/)
    await expect(trigger(page).locator('span')).toHaveText('Contact')
    await expect(trigger(page).locator('span')).toHaveAttribute('translate', 'no')
    await page.setViewportSize({ width: 390, height: 760 })
    await expect(trigger(page).locator('span')).toBeHidden()
    await expect(trigger(page)).toHaveAttribute('aria-label', 'Contact us')
  })

  for (const language of ['en', 'km'] as const) test(`${language}: several accounts of one app are one row that opens their names, in the panel and in the footer; nothing gets wider`, async ({ page }, testInfo) => {
    // CATCHES: an account missing because two share a name, one row per account pushing the page longer, a name with no action, or a sideways scroll.
    test.setTimeout(180_000) // five widths, each with its own page load
    const account = (id: string, use: 'page' | 'chat', app: string, link: string, name = '') => ({ id, use, app, link, name })
    const several = { ...SHOP, socialAccounts: [
      account('i', 'page', 'instagram', 'https://www.instagram.com/sample_ig'),
      account('a', 'page', 'facebook', 'https://www.facebook.com/share/1ABCsample'),
      account('b', 'page', 'facebook', 'https://www.facebook.com/share/2ABCsample'),
      account('c', 'page', 'facebook', 'https://www.facebook.com/sample.three', 'Sample wholesale and delivery to every province'),
      account('p', 'chat', 'phone', '012345678', 'Shop'),
      account('q', 'chat', 'phone', '098765432', 'Delivery'),
    ] }
    const shots = process.env.E2E_SHOTS_DIR
    for (const width of testInfo.project.name === 'ios-webkit' ? [320, 390] : [320, 390, 768, 1024, 1440]) {
      const at = `${language} ${width}px`
      await openStorefront(page, width, several, language)
      const shopName = page.locator('header.portal-header-shell h1')
      await expect(shopName).toHaveText('Sample Cosmetics')
      expect(await shopName.evaluate((name) => name.scrollWidth - name.clientWidth), `${at}: no letter of the shop's name is cut`).toBeLessThanOrEqual(0)
      if (shots) await page.screenshot({ path: `${shots}/site-${testInfo.project.name}-${language}-${width}.png` })
      await trigger(page).click()
      await expect(rows(page), at).toHaveCount(3)
      const facebook = panel(page).locator('[data-portal-app-group="facebook"]')
      await expect(facebook).toHaveText('Facebook 3')
      await expect(facebook).toHaveAttribute('aria-expanded', 'false')
      await expect(panel(page).locator('a'), `${at}: only the single account has its button before a row is opened`).toHaveCount(1)
      await facebook.click()
      await expect(facebook).toHaveAttribute('aria-expanded', 'true')
      const names = panel(page).locator('li li[data-portal-contact-platform="facebook"]')
      await expect(names, at).toHaveCount(3)
      for (const text of ['Sample Cosmetics', 'Sample Cosmetics 2', 'Sample wholesale and delivery to every province']) await expect(names.filter({ hasText: text }).first(), `${at}: ${text}`).toBeVisible()
      for (const link of await names.locator('a').all()) {
        const box = (await link.boundingBox())!
        expect(box.height, `${at}: a finger-sized button`).toBeGreaterThanOrEqual(44)
        expect(box.x >= 0 && box.x + box.width <= width, `${at}: the button is on the screen`).toBe(true)
      }
      if (shots) await page.screenshot({ path: `${shots}/accounts-panel-${testInfo.project.name}-${language}-${width}.png` })
      await page.keyboard.press('Escape')
      const about = page.locator('main [data-portal-app-group="facebook"]')
      await about.click()
      await expect(page.locator('main a[href="https://www.facebook.com/sample.three"]'), `${at}: About opens the names too`).toBeVisible()
      // About lists every account itself, so the footer lists them on the other screens.
      await page.locator('[data-portal-nav-item="products"]').click()
      const footer = page.locator('footer [data-portal-app-group="facebook"]')
      await footer.scrollIntoViewIfNeeded()
      await footer.click()
      await expect(page.locator('footer a[href="https://www.facebook.com/sample.three"]'), `${at}: the footer opens the names too`).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${at}: no sideways scroll`).toBeLessThanOrEqual(0)
      if (shots) await page.screenshot({ path: `${shots}/accounts-footer-${testInfo.project.name}-${language}-${width}.png` })
    }
  })

  test('nothing configured: no Contact button and no empty panel', async ({ page }) => {
    // CATCHES: an empty panel behind a dead button on a shop that set no way to reach it.
    const bare = {
      ...SHOP,
      links: { website: '', facebook: '', instagram: '', telegram: '' },
      contactLinks: { messenger: '', telegram: '', whatsapp: '', phone: '', instagram: '' },
    }
    for (const width of [WIDE, 390]) {
      await openStorefront(page, width, bare)
      await expect(trigger(page)).toHaveCount(0)
      await expect(panel(page)).toHaveCount(0)
    }
  })

  test('Khmer: the same names, the Khmer word on the button', async ({ page }) => {
    // CATCHES: a Khmer page that translates or reshapes an account name, or leaves the button word in English.
    await openStorefront(page, WIDE, SHOP, 'km')
    await expect(trigger(page).locator('span')).toHaveText('ទាក់ទង')
    await trigger(page).click()
    const texts = await rows(page).evaluateAll((nodes) => nodes.map((node) => (node.textContent || '').trim()))
    expect(texts.join(' ')).toContain('sample_ig')
    expect(texts.join(' ')).toContain('sample_tg')
  })
})
