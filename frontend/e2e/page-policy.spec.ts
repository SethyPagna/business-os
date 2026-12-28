import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import en from '../src/lang/en.json' with { type: 'json' }
import { ADMIN_ORIGIN, PORTAL_TRANSLATE_STORAGE_KEY, STOREFRONT_ORIGIN, seedStorefrontLanguage } from './support/harness'
import { ADMIN_ROUTES } from './support/roleMatrix'
import { framedPicture, stubStorefrontConfig } from './support/storefrontStub'
import { E2E_ACCOUNTS, gotoAdminPage, signIn } from './support/session'

/**
 * page-policy.spec.ts -- every page shape with the page policy ENFORCED (build/pagePolicy.ts).
 *
 * The shipped build only reports what the policy would stop. This file is the evidence for turning it on: the fixture
 * server enforces it for a context that carries the cookie below, exactly as a 'block' build would (the tag in the
 * document and the header on every static file), and no page may lose anything.
 *
 * The controls: the same policy does stop code that is not ours, on the staff app, the shop, a legal page and the stored
 * copy. Without them, a policy that never arrived would make every other test here pass.
 *
 * Google's own hosts are answered here, never called: this shows that the hosts we know of are allowed, not that these are
 * all of them. A real run of the three machine languages is a separate step before the switch is turned on, and so are a
 * printed receipt and "Open Test PDF" on a real phone (no browser here shows a print sheet or a PDF).
 *
 * RUN ONLY THIS FILE:  cd frontend && npx playwright test e2e/page-policy.spec.ts --workers=1
 */

const EN = en as unknown as Record<string, string>
const MAP_EMBED = 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d1!2d104.9!3d11.56'

/** Enforces the policy for this context and collects everything it stops, on every page the context opens. */
async function enforcePolicy(context: BrowserContext): Promise<string[]> {
  const stopped: string[] = []
  await context.addCookies([ADMIN_ORIGIN, STOREFRONT_ORIGIN].map((url) => ({ name: 'e2e_page_policy', value: 'block', url })))
  await context.exposeBinding('__e2ePolicyStopped', (_source, line: string) => { stopped.push(line) })
  await context.addInitScript(() => {
    window.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __e2ePolicyStopped?: (line: string) => void }).__e2ePolicyStopped
      report?.(`${location.pathname}: ${event.effectiveDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber} ${event.sample}`)
    }, true)
  })
  return stopped
}

const settled = async (page: Page): Promise<void> => {
  await page.waitForLoadState('load')
  await page.waitForTimeout(400) // the lazy parts of a page start after load
}

/** The control: the page this is called on does stop code that is not ours. */
async function foreignCodeIsStopped(page: Page, stopped: string[]): Promise<void> {
  const before = stopped.length
  const ran = await page.evaluate(async () => {
    const inline = document.createElement('script')
    inline.textContent = 'window.__foreignInline = true'
    document.body.append(inline)
    const outside = document.createElement('script')
    const refused = new Promise((resolve) => { outside.onerror = () => resolve('refused'); outside.onload = () => resolve('loaded') })
    outside.src = 'https://unknown-code.example/x.js'
    document.body.append(outside)
    const handler = document.createElement('button')
    handler.setAttribute('onclick', 'window.__foreignHandler = true')
    document.body.append(handler)
    handler.click()
    const sent = await fetch('https://unknown-code.example/collect', { method: 'POST', body: 'x', mode: 'no-cors' }).then(() => 'sent', () => 'refused')
    const flags = window as unknown as Record<string, unknown>
    return { inline: flags.__foreignInline ?? false, handler: flags.__foreignHandler ?? false, outside: await refused, sent }
  })
  expect(ran).toEqual({ inline: false, handler: false, outside: 'refused', sent: 'refused' })
  await expect.poll(() => stopped.length - before, 'the browser reports each of the four').toBeGreaterThanOrEqual(4)
}

for (const [name, address, ours] of [['staff sign-in', `${ADMIN_ORIGIN}/login`, '#login-username'], ['public shop', `${STOREFRONT_ORIGIN}/`, '[data-portal-nav-item]'], ['legal page', `${STOREFRONT_ORIGIN}/?legal=privacy`, '[data-portal-legal-page="privacy"]']] as const) {
  test(`the control, ${name}: our page runs and foreign code does not`, async ({ context, page }) => {
    const stopped = await enforcePolicy(context)
    await seedStorefrontLanguage(context, STOREFRONT_ORIGIN, 'en')
    if (address.startsWith(STOREFRONT_ORIGIN)) await stubStorefrontConfig(page, {})
    await page.goto(address)
    await expect(page.locator(ours).first()).toBeVisible()
    expect(stopped, 'our own page loses nothing').toEqual([])
    await foreignCodeIsStopped(page, stopped)
    await page.unrouteAll({ behavior: 'ignoreErrors' }) // a page still reading its settings must not fail the test that ends
  })
}

test.describe('the public shop', () => {
  // Playwright's WebKit cannot answer a request of another site for a page that has a service worker: the picture stays empty with the policy off as well.
  test.use({ serviceWorkers: ({ browserName }, use) => use(browserName === 'webkit' ? 'block' : 'allow') })
  test('the public shop: every section, the map, a picture and a video of another site, the legal pages', async ({ context, page }) => {
    const stopped = await enforcePolicy(context)
    await seedStorefrontLanguage(context, STOREFRONT_ORIGIN, 'en')
    await context.route('**/maps/embed**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>map</title><p id="map">map</p>' }))
    await context.route('https://pictures.example/**', (route) => (route.request().url().endsWith('.mp4')
      ? route.fulfill({ status: 200, contentType: 'video/mp4', body: '' })
      : route.fulfill({ contentType: 'image/svg+xml', body: framedPicture(400, 300, 'Other site') })))
    await stubStorefrontConfig(page, {
      showFaq: true, aiEnabled: true, showGoogleMap: true, googleMapsEmbed: MAP_EMBED, showAddress: true, businessAddress: '12 Street 271, Phnom Penh',
      aboutBlocks: [
        { id: 'a', type: 'image', title: 'Picture', body: '', mediaUrl: 'https://pictures.example/a.svg' },
        { id: 'b', type: 'video', title: 'Video', body: '', mediaUrl: 'https://pictures.example/b.mp4' },
      ],
    })
    await page.goto(`${STOREFRONT_ORIGIN}/`)
    const links = page.locator('[data-portal-nav-item]')
    await expect(links.first()).toBeVisible()
    for (const key of await links.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-portal-nav-item')))) {
      await page.locator(`[data-portal-nav-item="${key}"]`).first().click()
      await settled(page)
    }
    await page.locator('[data-portal-nav-item="about"]').first().click()
    const frame = page.locator('[data-portal-map-card] iframe')
    await frame.scrollIntoViewIfNeeded()
    await expect(page.frameLocator('[data-portal-map-card] iframe').locator('#map'), 'the map is not stopped').toBeVisible()
    const picture = page.locator('img[src="https://pictures.example/a.svg"]').first()
    await picture.scrollIntoViewIfNeeded()
    expect(stopped, 'the policy stops nothing of the About page').toEqual([])
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => (img.complete ? img.naturalWidth : 0)), 'a picture of another site shows').toBeGreaterThan(0)
    for (const legal of ['privacy', 'terms', 'cookies']) {
      await page.goto(`${STOREFRONT_ORIGIN}/?legal=${legal}`)
      await expect(page.locator(`[data-portal-legal-page="${legal}"]`)).toBeVisible()
    }
    expect(stopped).toEqual([])
  })
})

test('the public shop in a machine language: every host we know Google Translate uses is allowed', async ({ context, page }) => {
  const stopped = await enforcePolicy(context)
  const asked = new Set<string>()
  const answer = (pattern: string, contentType: string, body: string) => context.route(pattern, (route) => {
    asked.add(new URL(route.request().url()).host)
    return route.fulfill({ contentType, body, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await answer('https://translate.google.com/**', 'text/javascript', `
    for (const src of ['https://translate.googleapis.com/_/translate_http/x.js', 'https://www.gstatic.com/_/translate_http/y.js']) {
      const s = document.createElement('script'); s.src = src; document.body.append(s)
    }
    const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'https://www.gstatic.com/_/translate_http/z.css'; document.head.append(css)
    fetch('https://translate.googleapis.com/element/log'); fetch('https://translate-pa.googleapis.com/v1/translateHtml')`)
  await answer('https://translate.googleapis.com/**', 'text/javascript', 'window.__second = 1')
  await answer('https://translate-pa.googleapis.com/**', 'application/json', '{}')
  await answer('https://www.gstatic.com/**', 'text/css', 'a{}')
  await stubStorefrontConfig(page, { translateWidgetEnabled: true })
  await context.addInitScript(([key, origin]) => { if (location.origin === origin) localStorage.setItem(key, 'fr') }, [PORTAL_TRANSLATE_STORAGE_KEY, STOREFRONT_ORIGIN] as const)
  await page.goto(`${STOREFRONT_ORIGIN}/`)
  await expect.poll(() => [...asked].sort(), { timeout: 30_000 }).toEqual(['translate-pa.googleapis.com', 'translate.google.com', 'translate.googleapis.com', 'www.gstatic.com'])
  expect(stopped).toEqual([])
})

test('the staff app: sign-in, every page, a second start from the stored copy', async ({ browserName, context, page }) => {
  test.setTimeout(240_000)
  const stopped = await enforcePolicy(context)
  await signIn(page, E2E_ACCOUNTS.cashierA) // carries the fixture administrator's role (support/rows.ts)
  for (const route of ADMIN_ROUTES) {
    await gotoAdminPage(page, route.path)
    await settled(page)
    expect(stopped, route.path).toEqual([])
  }
  await page.evaluate(async () => { await navigator.serviceWorker?.ready })
  await page.reload()
  await settled(page)
  if (browserName === 'webkit') return // Playwright's WebKit cannot reload without a connection (storefront-boot.spec.ts)
  // Without a connection the page can only come from the copy the service worker stored.
  await context.setOffline(true)
  const again = await page.reload()
  expect(again?.fromServiceWorker(), 'this is the stored copy').toBe(true)
  await settled(page)
  await expect(page.locator('#app-root')).toBeVisible()
  expect(stopped, 'the copy the service worker stored').toEqual([])
  await foreignCodeIsStopped(page, stopped)
  await context.setOffline(false)
})

test('a printed list opens in its own window and prints once', async ({ context, page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chromium', 'one browser with print windows is enough; the phone path prints from a frame')
  const stopped = await enforcePolicy(context)
  await context.addInitScript(() => {
    const open = window.open.bind(window)
    const calls = window as unknown as { __prints: string[] }
    calls.__prints = []
    window.open = (...args) => {
      const child = open(...args)
      if (child) child.print = () => { calls.__prints.push(child.document.querySelector('table')?.rows.length ? 'table' : 'empty') }
      return child
    }
  })
  await signIn(page, E2E_ACCOUNTS.cashierA)
  await page.route('**/api/system/audit-logs**', (route) => route.fulfill({ json: { items: [{ id: 1, user_id: 1, user_name: 'cashier_a', action: 'login', entity: 'user', table_name: 'user', details: '{}', created_at: new Date().toISOString().slice(0, 19).replace('T', ' ') }], nextCursor: null, hasMore: false } }))
  await gotoAdminPage(page, '/audit-log')
  await page.getByRole('button', { name: EN.export, exact: true }).first().click()
  await page.getByText(EN.export_visible_logs, { exact: true }).click()
  const dialog = page.getByRole('dialog').last()
  await dialog.getByRole('button', { name: EN.export_format_pdf }).click()
  await dialog.getByRole('button', { name: EN.export, exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __prints: string[] }).__prints), { timeout: 20_000 }).toEqual(['table'])
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => (window as unknown as { __prints: string[] }).__prints), 'once').toEqual(['table'])
  expect(stopped).toEqual([])
})
