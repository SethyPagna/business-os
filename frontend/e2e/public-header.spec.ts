import { mkdirSync } from 'node:fs'
import { expect, test, type Page, type TestInfo } from '@playwright/test'
import { STOREFRONT_ORIGIN, collectPageHealth, expectNoRuntimeErrors, seedStorefrontLanguage } from './support/harness'
import { stubStorefrontConfig } from './support/storefrontStub'

/**
 * public-header.spec.ts -- the storefront header and sections (owner, 4 Dec 2026).
 *
 *  - Saved, Account, Language, Theme and Contact are in the top row; at 375 px Language and Theme sit behind one More button.
 *  - The section links (About, Products, My List, FAQ, Beauty Assistant) each show an icon and a word; the current one is marked.
 *  - Choosing a section leaves the shop-name row and the links fully visible (reload on a section link and Back included).
 *  - Contact lists each account with its page link and its direct-message link.
 *  - The top About block has no card and no white box behind the picture, in light and dark.
 *
 * RUN ONLY THIS FILE:  cd frontend && npx playwright test public-header
 * Screenshots go to E2E_SHOTS_DIR when set.
 */

test.use({ serviceWorkers: 'block' })

const SHOTS = process.env.E2E_SHOTS_DIR || ''
const COVER_PATH = '/uploads/header-cover-e2e.svg'
const COVER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400"><rect width="400" height="400" fill="#ffffff"/><circle cx="200" cy="200" r="198" fill="#e8a0b8"/></svg>'

const SHOP = {
  businessName: 'Sample Cosmetics',
  businessPhone: '',
  showCover: true,
  businessCover: COVER_PATH,
  showFaq: true,
  aiEnabled: true,
  aiTitle: 'Beauty Assistant',
  translateWidgetEnabled: true,
  links: { website: '', facebook: 'https://www.facebook.com/sample.page', instagram: 'https://instagram.com/sample_ig', telegram: 'https://t.me/sample_tg' },
  linkLabels: { website: '', facebook: '', instagram: '', telegram: '' },
  contactLinks: { messenger: 'https://m.me/sample.page', telegram: 'https://t.me/sample_tg_bot', whatsapp: '', phone: '+855 12 345 678', instagram: '' },
  contactLinkLabels: { messenger: '', telegram: '', whatsapp: '', phone: '', instagram: '' },
  showFacebook: true, showInstagram: true, showTelegram: true, showWebsite: false,
  showContactMessenger: true, showContactTelegram: true, showContactInstagram: true, showContactWhatsapp: false, showContactPhone: true,
  showPhone: false, showEmail: false, showAddress: false,
}

const SECTIONS = ['about', 'products', 'my-list', 'faq', 'ai'] as const
const VIEWPORTS = [{ width: 375, height: 800 }, { width: 1280, height: 800 }] as const

async function openStorefront(page: Page, viewport: { width: number; height: number }, path = '/', language: 'en' | 'km' = 'en'): Promise<void> {
  await page.setViewportSize(viewport)
  await seedStorefrontLanguage(page.context(), STOREFRONT_ORIGIN, language)
  await stubStorefrontConfig(page, SHOP)
  await page.route(`**${COVER_PATH}`, (route) => route.fulfill({ body: COVER_SVG, contentType: 'image/svg+xml' }))
  await page.goto(`${STOREFRONT_ORIGIN}${path}`, { waitUntil: 'load' })
  await expect(page.locator('header.portal-header-shell h1')).toBeVisible()
}

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: `${SHOTS}/${info.project.name}-${name}.png` })
}

const item = (page: Page, key: string) => page.locator(`[data-portal-nav-item="${key}"]`)

async function expectHeaderAndLinksVisible(page: Page, label: string): Promise<void> {
  const geometry = await page.evaluate(() => {
    const name = document.querySelector('header.portal-header-shell h1')!.getBoundingClientRect()
    const nav = document.querySelector('[data-portal-nav-item]')!.getBoundingClientRect()
    return { nameTop: name.top, nameBottom: name.bottom, navTop: nav.top, navBottom: nav.bottom, height: window.innerHeight }
  })
  expect(geometry.nameTop, `${label}: shop-name row top`).toBeGreaterThanOrEqual(0)
  expect(geometry.nameBottom, `${label}: shop-name row bottom`).toBeLessThanOrEqual(geometry.height)
  expect(geometry.navTop, `${label}: section links top`).toBeGreaterThanOrEqual(0)
  expect(geometry.navBottom, `${label}: section links bottom`).toBeLessThanOrEqual(geometry.height)
}

/**
 * Scrolls the page 60 px down and waits until it really is there. While the section above is still rendering the page is short and the scroll
 * clamps to 0; My List would then save 0 and Back would correctly restore 0, which looks like a lost scroll position and is only a test that
 * moved too early.
 */
async function scrollDownSixty(page: Page): Promise<void> {
  // A section link scrolls to the section's start on the next frame. Scrolling before that frame has run is undone by it (seen in WebKit).
  await page.evaluate(() => new Promise<void>((done) => { window.requestAnimationFrame(() => window.requestAnimationFrame(() => done())) }))
  const scroll = () => page.evaluate(() => { window.scrollTo(0, 60); return Math.round(window.scrollY) })
  try {
    await expect.poll(scroll).toBeGreaterThanOrEqual(40)
  } catch {
    const size = await page.evaluate(() => ({ document: document.documentElement.scrollHeight, viewport: window.innerHeight }))
    throw new Error(`the page never became tall enough to scroll 60 px down (document ${size.document} px, viewport ${size.viewport} px)`)
  }
}

for (const viewport of VIEWPORTS) {
  test.describe(`at ${viewport.width}px`, () => {
    test('every section link leaves the shop-name row visible, is marked current, and never scrolls the page sideways', async ({ page }, info) => {
      // CATCHES: the scroll that put the tab strip at the top of the screen and cut the shop-name row; a link with no icon or word; a current
      // link that is not marked; a section that widens the page.
      const health = collectPageHealth(page)
      await openStorefront(page, viewport)
      for (const key of SECTIONS) {
        if (key === 'my-list') await scrollDownSixty(page)
        else await page.evaluate(() => window.scrollTo(0, 60))
        const link = item(page, key)
        await link.scrollIntoViewIfNeeded()
        await expect(link.locator('svg')).toBeVisible()
        expect((await link.innerText()).trim().length).toBeGreaterThan(0)
        await link.click()
        await expect(link).toHaveAttribute('aria-current', 'page')
        await expect(page.locator('[data-portal-nav-item][aria-current="page"]')).toHaveCount(1)
        await page.waitForTimeout(150)
        await expectHeaderAndLinksVisible(page, key)
        const scrolledBeforeBack = key === 'my-list' ? await page.evaluate(() => window.scrollY) : 0
        const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
        expect(width.scroll, `${key}: no horizontal page scroll`).toBeLessThanOrEqual(width.client)
        await shot(page, info, `section-${key}-${viewport.width}`)
        if (key === 'my-list') {
          await page.goBack()
          await expect(item(page, 'my-list')).not.toHaveAttribute('aria-current', 'page')
          await expect(item(page, 'products')).toHaveAttribute('aria-current', 'page')
          // Back returns the visitor to where they were (60 px down in this test), by design (PublicCatalogPage listReturnScrollRef).
          expect(scrolledBeforeBack).toBeLessThan(5)
          await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBeGreaterThan(40)
          await page.evaluate(() => window.scrollTo(0, 0))
          await expectHeaderAndLinksVisible(page, 'after Back from My List')
        }
      }
      expectNoRuntimeErrors(health)
    })

    test('a reload on a section link opens that section with its link marked', async ({ page }, info) => {
      // CATCHES: sections held only in memory, so a reload or a shared link always lands on About.
      await openStorefront(page, viewport, '/#faq')
      await expect(item(page, 'faq')).toHaveAttribute('aria-current', 'page')
      await page.reload({ waitUntil: 'load' })
      await expect(item(page, 'faq')).toHaveAttribute('aria-current', 'page')
      await expectHeaderAndLinksVisible(page, 'reload on #faq')
      await shot(page, info, `reload-faq-${viewport.width}`)
      await item(page, 'products').click()
      await expect(page).toHaveURL(/#products$/)
    })

    test('from My List and from Saved, the link of the section the visitor came from takes them back to it', async ({ page }) => {
      // CATCHES: a section link that does nothing while the list page is open over an unchanged section (About -> My List -> About stayed on My List).
      await openStorefront(page, viewport)
      for (const via of ['my-list', 'saved'] as const) {
        for (const key of ['about', 'products', 'faq', 'ai'] as const) {
          await item(page, key).click()
          await expect(item(page, key)).toHaveAttribute('aria-current', 'page')
          if (via === 'my-list') await item(page, 'my-list').click()
          else await page.locator('header.portal-header-shell [data-portal-header-button="saved"]').click()
          await expect(page).toHaveURL(new RegExp(`#${via}$`))
          if (via === 'my-list') await expect(item(page, 'my-list')).toHaveAttribute('aria-current', 'page')
          else await expect(item(page, 'my-list')).not.toHaveAttribute('aria-current', 'page')
          await item(page, key).click()
          await expect(item(page, key), `${via} -> ${key}: the link is marked`).toHaveAttribute('aria-current', 'page')
          await expect(item(page, 'my-list')).not.toHaveAttribute('aria-current', 'page')
          await expect(page, `${via} -> ${key}: the address follows`).toHaveURL(new RegExp(`#${key === 'ai' ? 'assistant' : key}$`))
        }
      }
    })

    const openList = async (page: Page, via: 'my-list' | 'saved') => {
      if (via === 'my-list') await item(page, 'my-list').click()
      else await page.locator('header.portal-header-shell [data-portal-header-button="saved"]').click()
      await expect(page).toHaveURL(new RegExp(`#${via}$`))
      if (via === 'my-list') await expect(item(page, 'my-list')).toHaveAttribute('aria-current', 'page')
      else await expect(item(page, 'my-list')).not.toHaveAttribute('aria-current', 'page')
    }
    const hashOf = (key: string) => (key === 'ai' ? 'assistant' : key)

    test('from a section through My List or Saved, a click on a DIFFERENT section lands on that section and stays there', async ({ page }) => {
      // CATCHES: the late hashchange of our own history.back() sending the visitor back to the section they came from (about -> My List -> faq landed on about).
      await openStorefront(page, viewport)
      for (const [via, from, to] of [['my-list', 'about', 'faq'], ['saved', 'products', 'ai'], ['my-list', 'faq', 'products'], ['saved', 'ai', 'about']] as const) {
        await item(page, from).click()
        await expect(item(page, from)).toHaveAttribute('aria-current', 'page')
        await openList(page, via)
        const lengthOpen = await page.evaluate(() => window.history.length)
        await item(page, to).click()
        for (const wait of [0, 700]) {
          await page.waitForTimeout(wait)
          await expect(item(page, to), `${from} -> ${via} -> ${to}: the link is marked (after ${wait} ms)`).toHaveAttribute('aria-current', 'page')
          await expect(page.locator('[data-portal-nav-item][aria-current="page"]')).toHaveCount(1)
          await expect(page, `${from} -> ${via} -> ${to}: the address`).toHaveURL(new RegExp(`#${hashOf(to)}$`))
        }
        expect(await page.evaluate(() => window.history.length), 'no extra history entry').toBe(lengthOpen)
      }
    })

    test('the same through a footer link, and through quick clicks inside the close timer', async ({ page }) => {
      // CATCHES: the footer quick links and a second click made before the first close has settled taking the same wrong path.
      await openStorefront(page, viewport)
      await item(page, 'about').click()
      await openList(page, 'my-list')
      const faqLabel = (await item(page, 'faq').innerText()).trim()
      await page.locator('[data-portal-footer-quick-links] button', { hasText: faqLabel }).click()
      await page.waitForTimeout(700)
      await expect(item(page, 'faq'), 'footer link from My List').toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/#faq$/)
      await item(page, 'products').click()
      await openList(page, 'saved')
      const aiLabel = (await item(page, 'ai').innerText()).trim()
      await page.locator('[data-portal-footer-quick-links] button', { hasText: aiLabel }).click()
      await page.waitForTimeout(700)
      await expect(item(page, 'ai'), 'footer link from Saved').toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/#assistant$/)
      await item(page, 'about').click()
      await openList(page, 'my-list')
      await item(page, 'products').click()
      await item(page, 'faq').click()
      await page.waitForTimeout(700)
      await expect(item(page, 'faq'), 'two quick section clicks').toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/#faq$/)
      await item(page, 'my-list').click()
      await item(page, 'products').click()
      await item(page, 'my-list').click()
      await page.waitForTimeout(900)
      await expect(item(page, 'my-list'), 'section, list, section, list in quick succession').toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/#my-list$/)
    })

    const watchBack = (page0: Page, delayMs: number) => page0.addInitScript((delay: number) => {
      const real = window.history.back.bind(window.history)
      ;(window as unknown as { __backCalls: number }).__backCalls = 0
      window.history.back = () => {
        ;(window as unknown as { __backCalls: number }).__backCalls += 1
        if (delay > 0) window.setTimeout(real, delay)
        else real()
      }
    }, delayMs)

    test('two section clicks in one task close the list page with one Back, and the chosen section wins', async ({ page }) => {
      // CATCHES: a second history.back() from a second click made before the first close has finished, which steps out of the storefront.
      await watchBack(page, 0)
      await openStorefront(page, viewport)
      await item(page, 'about').click()
      await openList(page, 'my-list')
      await page.evaluate(() => {
        ;(document.querySelector('[data-portal-nav-item="products"]') as HTMLElement).click()
        ;(document.querySelector('[data-portal-nav-item="faq"]') as HTMLElement).click()
      })
      await page.waitForTimeout(900)
      expect(page.url().startsWith(STOREFRONT_ORIGIN), 'still on the storefront').toBe(true)
      expect(await page.evaluate(() => (window as unknown as { __backCalls: number }).__backCalls), 'history.back calls').toBe(1)
      await expect(item(page, 'faq')).toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/#faq$/)
    })

    test('a Back that arrives after the close timer does not send the visitor to the section they came from', async ({ page }) => {
      // CATCHES: the late popstate of our own history.back() (slow phone) switching to the earlier section after the timer settled the close.
      await watchBack(page, 600)
      await openStorefront(page, viewport)
      await item(page, 'about').click()
      await openList(page, 'my-list')
      const lengthOpen = await page.evaluate(() => window.history.length)
      await item(page, 'faq').click()
      await page.waitForTimeout(1400)
      expect(page.url().startsWith(STOREFRONT_ORIGIN), 'still on the storefront').toBe(true)
      await expect(item(page, 'faq'), 'the chosen section stays current').toHaveAttribute('aria-current', 'page')
      await expect(item(page, 'about')).not.toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/#faq$/)
      expect(await page.evaluate(() => window.history.length), 'no extra history entry').toBe(lengthOpen)
    })

    test('a visitor who left before the page\'s own Back ran and returns from the back-forward cache gets their next Back', async ({ page }) => {
      // CATCHES: ownBackPendingRef staying set across a back-forward-cache restore, so one later same-page Back is swallowed and the chosen section is written back over it.
      await page.addInitScript(() => {
        const real = window.history.back.bind(window.history)
        const w = window as unknown as { __realBack: () => void }
        w.__realBack = real
        window.history.back = () => undefined
      })
      await openStorefront(page, viewport)
      await item(page, 'about').click()
      await openList(page, 'my-list')
      await item(page, 'faq').click()
      await page.waitForTimeout(900)
      await expect(page).toHaveURL(/#faq$/)
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
      await page.evaluate(() => (window as unknown as { __realBack: () => void }).__realBack())
      await expect.poll(() => page.url(), 'the visitor\'s Back is not swallowed').not.toMatch(/#faq$/)
    })

    test('after a list is closed by a section link, the browser Back button within 2 seconds goes back one real step', async ({ page }) => {
      // CATCHES: a fix for the late Back that is tied to elapsed time instead of to the Back the page itself issued, so the visitor's own Back is undone.
      await openStorefront(page, viewport)
      await item(page, 'about').click()
      await openList(page, 'my-list')
      await item(page, 'faq').click()
      await expect(item(page, 'faq')).toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/#faq$/)
      await page.waitForTimeout(500)
      await page.goBack()
      await expect.poll(() => page.url(), 'one step back left the storefront page it started from').not.toContain(STOREFRONT_ORIGIN)
    })

    test('the browser Back button still closes a list page and returns to the section', async ({ page }) => {
      // CATCHES: a close fix that leaves the list page open on Back, or adds history entries.
      await openStorefront(page, viewport)
      await item(page, 'faq').click()
      await openList(page, 'saved')
      await page.goBack()
      await expect(item(page, 'my-list')).not.toHaveAttribute('aria-current', 'page')
      await expect(item(page, 'faq')).toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/#faq$/)
    })

    test('the skip link keeps the current section and moves focus to the main content; an unknown hash on load shows the default section', async ({ page }, info) => {
      // CATCHES: "Skip to products" throwing a keyboard visitor on Products, FAQ or the assistant to About and the top of the page.
      await openStorefront(page, viewport, '/#faq')
      await expect(item(page, 'faq')).toHaveAttribute('aria-current', 'page')
      await page.keyboard.press('Tab')
      const onSkipLink = await page.evaluate(() => document.activeElement?.classList.contains('portal-skip-link') ?? false)
      // Safari's own Tab skips links, so on the WebKit project the skip link is focused directly.
      if (!onSkipLink && info.project.name === 'ios-webkit') await page.locator('.portal-skip-link').focus()
      else expect(onSkipLink, 'the first Tab stop is the skip link').toBe(true)
      await page.keyboard.press('Enter')
      await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('portal-main-content')
      await page.waitForTimeout(400)
      await expect(item(page, 'faq'), 'the section does not change').toHaveAttribute('aria-current', 'page')
      await expect(page.locator('[data-portal-nav-item][aria-current="page"]')).toHaveCount(1)
      const fresh = await page.context().newPage()
      await stubStorefrontConfig(fresh, SHOP)
      await fresh.goto(`${STOREFRONT_ORIGIN}/#nonsense`, { waitUntil: 'load' })
      await expect(item(fresh, 'about'), 'an unknown hash on load shows the default section').toHaveAttribute('aria-current', 'page')
      await fresh.close()
    })

    test('a link to another section pasted or followed while on the page switches the section without a history entry or a scroll loop', async ({ page }) => {
      // CATCHES: no hashchange listener (only a reload honoured a section hash); a click that pushes an entry; an unknown hash that leaves a blank page.
      await openStorefront(page, viewport)
      const lengthBefore = await page.evaluate(() => window.history.length)
      await item(page, 'faq').click()
      await item(page, 'products').click()
      expect(await page.evaluate(() => window.history.length), 'section clicks make no history entry').toBe(lengthBefore)
      for (const [hash, key] of [['faq', 'faq'], ['about', 'about'], ['assistant', 'ai'], ['products', 'products']] as const) {
        await page.evaluate((value) => { window.location.hash = value }, hash)
        await expect(item(page, key), `#${hash}`).toHaveAttribute('aria-current', 'page')
        await expect(page.locator('[data-portal-nav-item][aria-current="page"]')).toHaveCount(1)
      }
      await page.evaluate(() => { window.location.hash = 'my-list' })
      await expect(item(page, 'my-list')).toHaveAttribute('aria-current', 'page')
      await page.evaluate(() => { window.location.hash = 'faq' })
      await expect(item(page, 'faq')).toHaveAttribute('aria-current', 'page')
      await expect(item(page, 'my-list')).not.toHaveAttribute('aria-current', 'page')
      await page.evaluate(() => { window.location.hash = 'nonsense' })
      await expect(item(page, 'faq'), 'an unknown hash while on the page is ignored').toHaveAttribute('aria-current', 'page')
      await page.evaluate(() => window.scrollTo(0, 300))
      await page.waitForTimeout(400)
      const y1 = await page.evaluate(() => window.scrollY)
      await page.waitForTimeout(400)
      expect(await page.evaluate(() => window.scrollY), 'the page is not being scrolled again and again').toBe(y1)
    })

    test('Saved, Account, Language and Theme are reachable from the top row', async ({ page }, info) => {
      // CATCHES: a control left in a floating menu, or crowding the shop name out of its row.
      await openStorefront(page, viewport)
      const header = page.locator('header.portal-header-shell')
      for (const name of ['contact', 'saved', 'account']) await expect(header.locator(`[data-portal-header-button="${name}"]`)).toBeVisible()
      await expect(page.locator('[data-portal-dock]')).toHaveCount(0)
      const nameBox = await header.locator('h1').boundingBox()
      expect(nameBox!.width).toBeGreaterThan(90)
      if (viewport.width < 640) {
        // Under 360 px Language and Theme go behind "More", so the shop name keeps its room.
        await page.setViewportSize({ width: 359, height: viewport.height })
        await expect(header.locator('[data-portal-header-button="language"]')).toBeHidden()
        await expect(header.locator('[data-portal-header-button="theme"]')).toBeHidden()
        expect((await header.locator('h1').boundingBox())!.width).toBeGreaterThan(90)
        await header.locator('[data-portal-header-button="more"]').click()
        await expect(page.getByRole('button', { name: /Language/ })).toBeVisible()
        await expect(page.getByRole('button', { name: /Theme/ })).toBeVisible()
        await page.keyboard.press('Escape')
        await page.setViewportSize(viewport)
      }
      await expect(header.locator('[data-portal-header-button="language"]')).toBeVisible()
      await expect(header.locator('[data-portal-header-button="more"]')).toBeHidden()
      await header.locator('[data-portal-header-button="theme"]').click()
      await expect(page.locator('[data-portal-root="true"].dark, .dark [data-portal-root="true"]').first()).toBeVisible()
      await shot(page, info, `header-dark-${viewport.width}`)
      await header.locator('[data-portal-header-button="saved"]').click()
      await expect(page).toHaveURL(/#saved$/)
      await expect(item(page, 'my-list'), 'Saved is not My List').not.toHaveAttribute('aria-current', 'page')
      await item(page, 'my-list').click()
      await expect(page).toHaveURL(/#my-list$/)
      await expect(item(page, 'my-list')).toHaveAttribute('aria-current', 'page')
      await header.locator('[data-portal-header-button="saved"]').click()
      await expect(page).toHaveURL(/#saved$/)
      await expect(page.locator('[data-portal-list-segment="saved"]')).toHaveAttribute('aria-pressed', 'true')
    })

    test('Contact shows each account with its page link and its direct-message link', async ({ page }, info) => {
      // CATCHES: accounts missing from Contact, one action missing, a wrong or unsafe href, a bare "@" label, a missing rel on an external link.
      await openStorefront(page, viewport)
      await page.locator('[data-portal-header-button="contact"]').click()
      const panel = page.locator('[data-portal-contact-panel]')
      await expect(panel).toBeVisible()
      const rows = await panel.locator('li').evaluateAll((nodes) => nodes.map((node) => ({
        platform: node.getAttribute('data-portal-contact-platform'),
        text: (node.textContent || '').trim(),
        actions: Array.from(node.querySelectorAll('a')).map((a) => ({ kind: a.getAttribute('data-portal-contact-action'), href: a.getAttribute('href'), rel: a.getAttribute('rel') })),
      })))
      expect(rows.map((row) => row.platform)).toEqual(['facebook', 'instagram', 'telegram', 'phone'])
      const hrefs = (platform: string) => Object.fromEntries(rows.find((row) => row.platform === platform)!.actions.map((action) => [action.kind, action.href]))
      expect(hrefs('facebook')).toEqual({ visit: 'https://www.facebook.com/sample.page', message: 'https://m.me/sample.page' })
      expect(hrefs('instagram')).toEqual({ visit: 'https://instagram.com/sample_ig', message: 'https://ig.me/m/sample_ig' })
      expect(hrefs('telegram')).toEqual({ visit: 'https://t.me/sample_tg', message: 'https://t.me/sample_tg_bot' })
      expect(Object.keys(hrefs('phone'))).toEqual(['call'])
      for (const row of rows) {
        expect(row.text).not.toMatch(/^@|\s@/)
        for (const action of row.actions) {
          if (action.kind !== 'call') expect(action.rel).toBe('noopener noreferrer')
          expect(action.href).toMatch(/^(https:\/\/|tel:)/)
        }
      }
      await shot(page, info, `contact-${viewport.width}`)
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
    })

    test('the top About block has no card and no white box behind the picture, in light and dark', async ({ page }, info) => {
      // CATCHES: the card background, border or shadow coming back; a padded frame or white backing around the cover; the square cover showing its corners.
      await openStorefront(page, viewport)
      await item(page, 'about').click()
      const picture = page.locator('[data-portal-cover-frame] img[data-portal-cover]')
      await expect(picture).toBeVisible()
      for (const mode of ['light', 'dark'] as const) {
        if (mode === 'dark') {
          await page.locator('[data-portal-header-button="theme"]').click()
        }
        const styles = await page.evaluate(() => {
          const top = document.querySelector('[data-portal-about-top]') as HTMLElement
          const frame = document.querySelector('[data-portal-cover-frame]') as HTMLElement
          const image = frame.querySelector('img') as HTMLElement
          const box = image.parentElement as HTMLElement
          const pick = (el: HTMLElement) => { const s = getComputedStyle(el); return { background: s.backgroundColor, backgroundImage: s.backgroundImage, border: s.borderTopWidth, shadow: s.boxShadow, padding: s.paddingTop, radius: s.borderTopLeftRadius } }
          return { top: pick(top), frame: pick(frame), box: pick(box), image: pick(image) }
        })
        for (const [name, style] of Object.entries(styles)) {
          if (name === 'top' || name === 'frame' || name === 'box') {
            expect(style.background, `${mode} ${name} background`).toBe('rgba(0, 0, 0, 0)')
            expect(style.backgroundImage, `${mode} ${name} image`).toBe('none')
          }
          expect(style.border, `${mode} ${name} border`).toBe('0px')
          expect(style.shadow, `${mode} ${name} shadow`).toBe('none')
        }
        expect(styles.frame.padding, `${mode} frame padding`).toBe('0px')
        expect(parseFloat(styles.box.radius), `${mode} a square cover is shown as its circle`).toBeGreaterThan(100)
        await shot(page, info, `about-${mode}-${viewport.width}`)
      }
    })
  })
}

test('another site language: the section links and Contact actions are in Khmer', async ({ page }, info) => {
  // CATCHES: a hard-coded English word in the new header, section row or Contact panel.
  await openStorefront(page, { width: 375, height: 800 }, '/', 'km')
  await expect(item(page, 'my-list')).toContainText('បញ្ជីរបស់ខ្ញុំ')
  await page.locator('[data-portal-header-button="contact"]').click()
  await expect(page.locator('[data-portal-contact-action="visit"]').first()).toContainText('មើលទំព័រ')
  await expect(page.locator('[data-portal-contact-action="message"]').first()).toContainText('ផ្ញើសារ')
  await shot(page, info, 'km-contact-375')
})

test('the Theme button keeps keyboard focus (same element) through two toggles and its name follows the state', async ({ page }) => {
  // CATCHES: the button re-mounted on every toggle, so a keyboard visitor lost focus to the page body.
  await openStorefront(page, { width: 1280, height: 800 })
  const button = page.locator('header.portal-header-shell [data-portal-header-button="theme"]')
  await button.focus()
  await button.evaluate((node) => { (node as HTMLElement & { __kept?: boolean }).__kept = true })
  await expect(button).toHaveAccessibleName(/Switch to dark mode/)
  for (const name of [/Switch to light mode/, /Switch to dark mode/]) {
    await page.keyboard.press('Enter')
    await expect(button).toHaveAccessibleName(name)
    const state = await page.evaluate(() => { const active = document.activeElement as (HTMLElement & { __kept?: boolean }) | null; return { theme: active?.getAttribute('data-portal-header-button'), same: active?.__kept === true } })
    expect(state, 'focus is still on the same Theme button').toEqual({ theme: 'theme', same: true })
  }
})

/** Holds the page one screen tall (nothing to scroll) until released, as a slow phone does while the page gets its height back after Back. */
const holdPageShort = (page: Page, held: boolean) => page.evaluate((hold) => {
  document.body.style.maxHeight = hold ? '200px' : ''
  document.body.style.overflow = hold ? 'hidden' : ''
}, held)

async function openMyListFromSixtyDown(page: Page): Promise<void> {
  await openStorefront(page, { width: 1280, height: 800 })
  await item(page, 'products').click()
  await scrollDownSixty(page)
  await item(page, 'my-list').click()
  await expect(item(page, 'my-list')).toHaveAttribute('aria-current', 'page')
}

test('Back from My List waits for the page to regain its height, then restores the scroll position', async ({ page }) => {
  // CATCHES: one animation frame to restore the position; a page still short on that frame clamped the scroll to 0 and nothing tried again.
  await openMyListFromSixtyDown(page)
  await holdPageShort(page, true)
  await page.evaluate((frames) => window.addEventListener('popstate', () => {
    let seen = 0
    const tick = () => { seen += 1; if (seen >= frames) { document.body.style.maxHeight = ''; document.body.style.overflow = '' } else window.requestAnimationFrame(tick) }
    window.requestAnimationFrame(tick)
  }, { once: true, capture: true }), 3)
  await page.goBack()
  await expect(item(page, 'products')).toHaveAttribute('aria-current', 'page')
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY)), { message: 'the page was 60 px down before My List and gets its height back after Back' }).toBeGreaterThan(40)
})

/** Every animation frame arrives this late, as on a busy phone. */
const slowFrames = (page: Page) => page.addInitScript(() => {
  const frame = window.requestAnimationFrame.bind(window)
  window.requestAnimationFrame = (callback) => window.setTimeout(() => frame(callback), 200)
})

test('on slow frames the section start is reached before the visitor scrolls, and Back returns there', async ({ page }) => {
  // CATCHES: a 60 px scroll made before the section link's own scroll ran, so My List saved the top.
  await slowFrames(page)
  await openMyListFromSixtyDown(page)
  await page.goBack()
  await expect(item(page, 'products')).toHaveAttribute('aria-current', 'page')
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBeGreaterThan(40)
})

test('a scroll attempt by the visitor while Back is still waiting for the page height ends the restore', async ({ page }) => {
  // CATCHES: a restore that keeps pulling the page to the old position after the visitor has taken over.
  await openMyListFromSixtyDown(page)
  await holdPageShort(page, true)
  await page.goBack()
  await expect(item(page, 'products')).toHaveAttribute('aria-current', 'page')
  // A key with no scroll action, dispatched and followed by the release in one task, so no key-press latency sits between them. The test can only go
  // red on a restore that outlives a takeover; if Back-to-here takes more than the restore's second (a very slow runner) the restore has already
  // ended and the test passes without discriminating.
  await page.evaluate(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }))
    document.body.style.maxHeight = ''
    document.body.style.overflow = ''
  })
  await page.waitForTimeout(1300)
  expect(await page.evaluate(() => Math.round(window.scrollY)), 'the page got its height back and the restore stayed stopped').toBeLessThan(5)
})

test('a second navigation while Back is still waiting for the page height ends the restore', async ({ page }) => {
  // CATCHES: a restore that pulls the page back to the old position after the visitor has already moved on to another address. It exercises the
  // popstate stop only, and does not discriminate on ios-webkit (it stays green there without the stop).
  await openMyListFromSixtyDown(page)
  await holdPageShort(page, true)
  await page.goBack()
  await expect(item(page, 'products')).toHaveAttribute('aria-current', 'page')
  await page.evaluate(async () => {
    const popped = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }))
    window.location.hash = '#about'
    await popped
    document.body.style.maxHeight = ''
    document.body.style.overflow = ''
  })
  await page.waitForTimeout(1300)
  expect(await page.evaluate(() => Math.round(window.scrollY)), 'the page got its height back and the restore stayed stopped').toBeLessThan(5)
})
