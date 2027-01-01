import { readFileSync, writeFileSync } from 'node:fs'
import { devices, expect, test, type Page } from '@playwright/test'
import { getAdminPathForPage } from '../src/app/pathRouting.ts'
import { getHubDestinations, hubAnchor } from '../src/components/shared/hubNavigation.ts'
import { NAV_ITEMS } from '../src/components/shared/navigationConfig.ts'
import { SHARED_CONTEXT_USE, STOREFRONT_ORIGIN } from '../playwright.config'
import { ACCEPTED } from './every-page-apple.accepted'
import { ADMIN_ORIGIN, DEVICE_SETTINGS_KEY, collectPageHealth, pageErrorsExcludingKnown } from './support/harness'
import { E2E_ACCOUNTS, signInForTiming } from './support/session'

// Every admin page and sub-page, and the public shop, measured on Apple screens. A new page is covered by itself:
// the list comes from the app's own navigation. A fault is "rule | page | element"; every-page-apple.accepted.ts holds
// the known ones and may only shrink. IOS_SWEEP_OUT=<file> writes the full list, IOS_SWEEP_SHOTS=<folder> pictures.
// Run: npx playwright test every-page-apple --project=ios-webkit --workers=1

const SIZES = [
  { name: 'se375', device: 'iPhone SE (3rd gen)', viewport: { width: 375, height: 667 } },
  { name: 'iphone390', device: 'iPhone 13', viewport: { width: 390, height: 664 } },
  { name: 'ipad820', device: 'iPad (gen 7)', viewport: { width: 820, height: 1180 } },
  { name: 'ipad1180', device: 'iPad (gen 7)', viewport: { width: 1180, height: 820 } },
] as const

const everything = { getPermissionTier: () => 'full', hasPermission: () => true, can: () => true, canAccessPage: () => true, settings: { customer_portal_telegram_signin_enabled: true } }

function adminScreens(): Array<{ name: string; path: string }> {
  return NAV_ITEMS.flatMap((item) => {
    const path = getAdminPathForPage(item.id)
    const sections = getHubDestinations(item.id, everything)
    if (!sections.length) return [{ name: item.id, path }]
    return sections.map((section) => ({ name: `${item.id}/${section.id}`, path: `${path}#${hubAnchor(item.id, section.id)}` }))
  })
}

function shopScreens(): Array<{ name: string; path: string }> {
  const source = readFileSync(new URL('../src/components/catalog/PublicCatalogPage.tsx', import.meta.url), 'utf8')
  const table = source.match(/const SECTION_HASH[^{]*=\s*\{([^}]*)\}/)
  expect(table, 'the shop section list moved: update shopScreens').toBeTruthy()
  const hashes = [...table![1].matchAll(/'([a-z-]+)'/g)].map((match) => match[1])
  return [...hashes, 'my-list', 'saved'].map((hash) => ({ name: `shop/${hash}`, path: `/#${hash}` }))
}

type Fault = { rule: string; element: string; detail: string }

/** All measures of one screen, in one pass, light then dark. */
function measure(): Fault[] {
  const faults: Fault[] = []
  const root = document.documentElement
  const vw = root.clientWidth
  const vh = window.innerHeight
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ink = canvas.getContext('2d', { willReadFrequently: true })!
  const cache = new Map<string, number[]>()
  const rgba = (color: string): number[] => {
    let value = cache.get(color)
    if (!value) {
      ink.clearRect(0, 0, 1, 1)
      ink.fillStyle = 'rgba(0,0,0,0)'
      ink.fillStyle = color
      ink.fillRect(0, 0, 1, 1)
      const data = ink.getImageData(0, 0, 1, 1).data
      value = [data[0], data[1], data[2], data[3] / 255]
      cache.set(color, value)
    }
    return value
  }
  const over = (top: number[], under: number[]) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1)
  const lum = (c: number[]) => {
    const [r, g, b] = c.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (a: number[], b: number[]) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
  /** The colour painted behind an element; null over a picture or a gradient. */
  const behind = (element: Element | null): number[] | null => {
    const layers: number[][] = []
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.backgroundImage !== 'none') return null
      const color = rgba(style.backgroundColor)
      if (color[3] > 0) layers.push(color)
      if (color[3] >= 0.99) break
    }
    let base = root.classList.contains('dark') ? [23, 23, 23, 1] : [255, 255, 255, 1]
    for (const layer of layers.reverse()) base = over(layer, base)
    return base
  }
  const shapeSeen = (element: Element): boolean => {
    const style = getComputedStyle(element)
    const back = behind(element.parentElement)
    if (!back || style.backgroundImage !== 'none') return true
    const fill = rgba(style.backgroundColor)
    if (fill[3] > 0 && contrast(over(fill, back), back) >= 3) return true
    const sides = (['Top', 'Bottom', 'Left', 'Right'] as const).filter((side) => {
      if (parseFloat(style[`border${side}Width`]) < 1 || style[`border${side}Style`] === 'none') return false
      const color = rgba(style[`border${side}Color`])
      return color[3] > 0 && contrast(over(color, back), back) >= 2.95
    })
    return sides.length >= 3
  }
  const shown = (element: Element): DOMRect | null => {
    const rect = element.getBoundingClientRect()
    if (rect.width < 4 || rect.height < 4 || rect.right <= 0 || rect.left >= vw) return null
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return null
      if (node.hasAttribute('inert') || node.classList.contains('sr-only')) return null
    }
    return rect
  }
  const label = (element: Element): string => {
    const html = element as HTMLInputElement
    const text = element.getAttribute('aria-label') || html.placeholder || element.getAttribute('title') || (html.innerText || '').trim() || element.getAttribute('name') || `${element.getAttribute('type') || ''} .${String(element.getAttribute('class') || '').split(/\s+/).slice(0, 2).join('.')}`
    return `${element.tagName.toLowerCase()} "${text.replace(/\s+/g, ' ').replace(/\d+/g, '#').slice(0, 40)}"`
  }
  const add = (rule: string, element: Element, detail = '') => faults.push({ rule, element: label(element), detail })

  const controls = Array.from(document.querySelectorAll('button, [role="button"], input, select, textarea, a[href]'))
    .filter((element) => (element as HTMLInputElement).type !== 'hidden' && (element as HTMLInputElement).type !== 'file')
    .map((element) => ({ element, rect: shown(element)! }))
    .filter((entry) => entry.rect)
  const isField = (element: Element) => /^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName) && !/^(checkbox|radio|range|color|button|submit)$/.test((element as HTMLInputElement).type)
  const isButton = (element: Element) => {
    if (element.tagName === 'BUTTON' || element.getAttribute('role') === 'button') return true
    if (element.tagName !== 'A') return false
    const style = getComputedStyle(element)
    return rgba(style.backgroundColor)[3] > 0 || parseFloat(style.borderTopWidth) > 0
  }

  if (root.scrollWidth > vw + 1) {
    const wide = Array.from(document.querySelectorAll('body *')).filter((element) => {
      if (element.getBoundingClientRect().right <= vw + 1) return false
      for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) if (getComputedStyle(node).overflowX !== 'visible') return false
      return true
    })
    add('sideways', wide[0] || document.body, `${root.scrollWidth} > ${vw}`)
  }
  for (const { element } of controls) {
    if (!isField(element)) continue
    const size = parseFloat(getComputedStyle(element).fontSize)
    if (size < 16) add('field-under-16px', element, `${size}px`)
  }
  const buttons = controls.filter(({ element }) => isButton(element))
  for (const { element, rect } of buttons) {
    // An invisible ::after may widen the place a finger reaches.
    const after = getComputedStyle(element, '::after')
    const reach = after.content !== 'none' && after.position === 'absolute'
      ? { width: Math.max(rect.width, parseFloat(after.width) || 0), height: Math.max(rect.height, parseFloat(after.height) || 0) }
      : rect
    if (reach.width >= 39.5 && reach.height >= 39.5) continue
    const close = buttons.find((other) => {
      if (other.element === element || element.contains(other.element) || other.element.contains(element)) return false
      const dx = Math.max(other.rect.left - rect.right, rect.left - other.rect.right, 0)
      const dy = Math.max(other.rect.top - rect.bottom, rect.top - other.rect.bottom, 0)
      return Math.max(dx, dy) < 8
    })
    if (close) add('small-and-close', element, `${Math.round(rect.width)}x${Math.round(rect.height)}`)
  }
  for (const bar of Array.from(document.querySelectorAll('body *'))) {
    if (getComputedStyle(bar).position !== 'fixed') continue
    const rect = shown(bar)
    if (!rect || rect.width < vw * 0.6 || rect.height > 160 || !bar.querySelector('button, a')) continue
    if (rect.top < -1 || rect.bottom > vh + 1 || rect.right > vw + 1) add('fixed-off-screen', bar, `${Math.round(rect.top)}..${Math.round(rect.bottom)} of ${vh}`)
    if (rect.bottom >= vh - 1 && !/safe/.test(bar.outerHTML.slice(0, 4000))) add('fixed-no-safe-area', bar)
  }

  const colours = (theme: string) => {
    for (const { element, rect } of controls) {
      const button = isButton(element)
      if (!button && !isField(element)) continue
      // The customer pages have their own dark theme: forcing ours on them measures a screen nobody sees.
      if (theme === 'dark' && element.closest('[data-portal-root]')) continue
      if ((element as HTMLButtonElement).disabled) continue
      const text = ((element as HTMLElement).innerText || '').trim()
      if (button && text) {
        // The innermost element that holds words carries their colour.
        const words = Array.from(element.querySelectorAll('*')).find((node) => Array.from(node.childNodes).some((child) => child.nodeType === 3 && child.textContent!.trim())) || element
        const back = behind(words)
        if (back && shown(words)) {
          const ratio = contrast(over(rgba(getComputedStyle(words).color), back), back)
          if (ratio < 4.45) add(`text-contrast-${theme}`, element, `${ratio.toFixed(2)} ${getComputedStyle(words).color} on ${back.slice(0, 3).map(Math.round)}`)
        }
      }
      // Accepted shapes without an outline: icon buttons, tabs and menu rows, navigation, wide rows, a part of an outlined group.
      // A copyable value, a product card and a borderless writing area are words or cards, not buttons to find.
      if (element.closest('[data-copy-value], .card, .bos-nav-avatar') || rect.height > 64) continue
      if (button) {
        const pad = getComputedStyle(element)
        if (parseFloat(pad.paddingLeft) + parseFloat(pad.paddingRight) === 0 && rgba(pad.backgroundColor)[3] === 0) continue // a text link
        if (!text || element.closest('header, nav, .border-b-2, [role="tablist"], [role="menu"], [role="listbox"], aside, thead') || /^(tab|menuitem|option)/.test(element.getAttribute('role') || '')) continue
        if (rect.width > vw * 0.6 || element.tagName === 'A' || getComputedStyle(element).textDecorationLine.includes('underline')) continue
      }
      let group: Element | null = element
      let seen = false
      for (let i = 0; i < 3 && group && !seen; i += 1, group = group.parentElement) {
        if (i > 0 && group.getBoundingClientRect().height > rect.height + 14) break
        seen = shapeSeen(group)
      }
      const box = isField(element) ? element.closest('label') : null // a field drawn by its label's box
      if (box) seen = seen || shapeSeen(box)
      if (!seen) add(`no-shape-${theme}`, element, String(element.getAttribute('class') || '').slice(0, 70))
    }
  }
  colours('light')
  root.classList.add('dark')
  colours('dark')
  root.classList.remove('dark')
  return faults
}

const STILL = '*, *::before, *::after { transition: none !important; animation: none !important; }'

async function walk(page: Page, origin: string, screen: { name: string; path: string }): Promise<Fault[]> {
  await page.evaluate((path) => {
    window.history.pushState({}, '', path)
    window.dispatchEvent(new PopStateEvent('popstate'))
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  }, screen.path)
  await page.waitForTimeout(350)
  await page.waitForFunction(() => !document.querySelector('[aria-busy="true"], .animate-spin, .animate-pulse'), undefined, { timeout: 2_500 }).catch(() => {})
  expect(page.url().startsWith(origin)).toBe(true)
  return page.evaluate(measure)
}

test('every page on iPhone and iPad', async ({ browser, browserName }) => {
  test.skip(browserName !== 'webkit', 'Apple screens')
  test.setTimeout(420_000)
  const found = new Map<string, string[]>()
  const errors: string[] = []
  const record = (size: string, screen: string, faults: Fault[]) => {
    for (const fault of faults) {
      const key = `${fault.rule} | ${screen} | ${fault.element}`
      const where = found.get(key) || found.set(key, []).get(key)!
      if (!where.some((entry) => entry.startsWith(size))) where.push(`${size} ${fault.detail}`.trim())
    }
  }

  for (const size of SIZES.filter((entry) => !process.env.IOS_SWEEP_SIZES || process.env.IOS_SWEEP_SIZES.includes(entry.name))) {
    const context = await browser.newContext({ ...devices[size.device], ...SHARED_CONTEXT_USE, viewport: size.viewport, serviceWorkers: 'block' })
    await context.addInitScript((key) => {
      try { window.localStorage.setItem(key, String(Date.now())) } catch { /* blocked storage */ }
    }, `${DEVICE_SETTINGS_KEY}:ios-install-hint-dismissed-at-v1`)
    const page = await context.newPage()
    const health = collectPageHealth(page)
    await signInForTiming(page, E2E_ACCOUNTS.admin) // the fixture admin is stored as e2e_admin, so signIn cannot check the name
    const visit = async (origin: string, screens: Array<{ name: string; path: string }>) => {
      await page.addStyleTag({ content: STILL })
      for (const screen of screens) {
        const before = pageErrorsExcludingKnown(health).length
        record(size.name, screen.name, await walk(page, origin, screen))
        for (const error of pageErrorsExcludingKnown(health).slice(before)) errors.push(`${size.name} ${screen.name}: ${error}`)
        if (process.env.IOS_SWEEP_SHOTS) await page.screenshot({ path: `${process.env.IOS_SWEEP_SHOTS}/${size.name}-${screen.name.replace(/\//g, '-')}.png` })
      }
    }
    await visit(ADMIN_ORIGIN, adminScreens())
    await page.goto(`${STOREFRONT_ORIGIN}/`, { waitUntil: 'load' })
    await page.waitForTimeout(1_500)
    await visit(STOREFRONT_ORIGIN, shopScreens())
    await context.close()
  }

  if (process.env.IOS_SWEEP_OUT) writeFileSync(process.env.IOS_SWEEP_OUT, JSON.stringify([...found].sort(), null, 1))
  expect(errors, 'page errors').toEqual([])
  const accepted = new Set<string>(ACCEPTED)
  expect([...found.keys()].filter((key) => !accepted.has(key)).sort().map((key) => `${key} :: ${found.get(key)!.join(', ')}`), 'new faults: mend them').toEqual([])
  expect([...accepted].filter((key) => !found.has(key)), 'mended: take these off every-page-apple.accepted.ts').toEqual([])
})
