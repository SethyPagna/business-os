// P2 (PUBLIC-PAINT-FINAL section 5): the storefront never paints a default or
// an old look. It paints the Worker's paint embed, or a neutral skeleton until a
// real config arrives, and a translated retry state when none ever does. It
// keeps no saved copy of the shop: speed caches never feed prices.
//
// Run: node tests/publicFirstPaint.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mock } from 'node:test'
import { parseText, retiredKeyUseProblems } from './retiredStorageKeyUses.ts'

let failed = 0
const runTest = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error: unknown) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

type FirstPaint = typeof import('../src/components/catalog/publicFirstPaint.ts')
let firstPaint: FirstPaint | null = null
try {
  firstPaint = await import('../src/components/catalog/publicFirstPaint.ts')
} catch (error) {
  console.error('publicFirstPaint.ts could not be loaded:', (error as Error).message)
}
const need = (): FirstPaint => { assert.ok(firstPaint, 'components/catalog/publicFirstPaint.ts exists'); return firstPaint! }

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const code = (source: string): string => source.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.ok(from > -1, `missing ${start}`)
  const to = source.indexOf(end, from + start.length)
  assert.ok(to > from, `missing ${end} after ${start}`)
  return source.slice(from, to)
}

const publicPage = () => code(read('../src/components/catalog/PublicCatalogPage.tsx'))
const secondaryTabs = () => code(read('../src/components/catalog/CatalogSecondaryTabs.tsx'))
const previewSurface = () => code(read('../src/components/catalog/CatalogPreviewSurface.tsx'))
const publicRoot = () => code(read('../src/PublicCatalogRoot.tsx'))
const embedFixture = JSON.parse(read('../e2e/fixtures/portal-paint-embed.json')) as { kind: string; v: number; config: Record<string, unknown> }
const embedText = (value: unknown): string => JSON.stringify(value)
const RETIRED_CACHE_KEY = 'business-os-catalog-portal-cache'
const RETIRED_MAP_CONSENT_KEY = 'business-os-portal-map-consent-v1'
const SHOPPER_LIST_KEY = 'business-os-portal-bucket-v1'
const OLD_DEFAULT_GRADIENT = ['#0f172a', '#14532d', '#ea580c']

// ---------------------------------------------------------------------------
// The storefront keeps no saved copy of the shop (D3, C6, owner rule).
// ---------------------------------------------------------------------------

await runTest('no code path reads or writes the retired storefront cache; the page only removes it', () => {
  const page = publicPage()
  assert.doesNotMatch(page, /function readPortalCache|function writePortalCache|readPortalCache\(|writePortalCache\(/, 'the storefront no longer reads or writes a saved copy')
  assert.doesNotMatch(page, new RegExp(RETIRED_CACHE_KEY), 'the key is named once, in publicFirstPaint.ts, next to its removal')
  assert.doesNotMatch(page, /cachedPortal/, 'nothing seeds state from a saved copy')
  assert.match(page, /clearRetiredPortalCache\(\)/, 'the page clears the old copy on load')
  const module = code(read('../src/components/catalog/publicFirstPaint.ts'))
  const keyUses = module.split(RETIRED_CACHE_KEY).length - 1
  assert.equal(keyUses, 1, 'the retired key is declared exactly once')
  assert.doesNotMatch(module, /getItem\(RETIRED_PORTAL_CACHE_KEY|setItem\(RETIRED_PORTAL_CACHE_KEY/, 'the retired key is never read or written')
  // d15fix2 D1: the same holds for EVERY retired key (map consent too), by constant, by literal and through RETIRED_PORTAL_STORAGE_KEYS[i].
  for (const key of need().RETIRED_PORTAL_STORAGE_KEYS) assert.equal(module.split(key).length - 1, 1, `${key} is written out exactly once, in its declaration`)
  assert.deepEqual(retiredKeyUseProblems(parseText(module)), [], 'no retired key is read, written, indexed or copied: first paint only removes them')
  assert.doesNotMatch(module, /RETIRED_PORTAL_STORAGE_KEYS\s*\[/, 'the removal list is never indexed')
  assert.doesNotMatch(module, /(?:get|set)Item\(\s*(?:RETIRED_\w+|['"`]business-os-portal-map-consent-v1)/, 'the map-consent key is never read or written')
  assert.match(module, /RETIRED_PORTAL_STORAGE_KEYS[^=]*= \[RETIRED_PORTAL_CACHE_KEY[,\]]/, 'the removal list names the retired cache key')
  assert.match(module, /for \(const key of RETIRED_PORTAL_STORAGE_KEYS\) storage\?\.removeItem\(key\)/, 'every listed key is removed')
})

await runTest('clearRetiredPortalCache empties both storages, keeps the shopper list, and survives blocked site data', () => {
  const { clearRetiredPortalCache } = need()
  const makeStore = () => {
    const entries = new Map<string, string>([[RETIRED_CACHE_KEY, '{"config":{"businessCover":"/uploads/old.png"}}'], [SHOPPER_LIST_KEY, '[{"id":7,"qty":2}]']])
    return { entries, store: { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value) }, removeItem: (key: string) => { entries.delete(key) } } }
  }
  const local = makeStore()
  const session = makeStore()
  const host = globalThis as Record<string, unknown>
  const previousWindow = host.window
  try {
    host.window = { localStorage: local.store, sessionStorage: session.store }
    clearRetiredPortalCache()
    assert.equal(local.entries.has(RETIRED_CACHE_KEY), false, 'localStorage copy removed')
    assert.equal(session.entries.has(RETIRED_CACHE_KEY), false, 'sessionStorage copy removed')
    assert.equal(local.entries.get(SHOPPER_LIST_KEY), '[{"id":7,"qty":2}]', 'the shopper list is untouched')
    assert.equal(session.entries.get(SHOPPER_LIST_KEY), '[{"id":7,"qty":2}]')

    const blocked = {}
    for (const property of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(blocked, property, { configurable: true, get() { throw new Error('SecurityError: The operation is insecure.') } })
    }
    host.window = blocked
    assert.doesNotThrow(() => clearRetiredPortalCache(), 'Safari private mode throws on the storage getter itself')
    const onlySession = makeStore()
    const localBlocked = { sessionStorage: onlySession.store }
    Object.defineProperty(localBlocked, 'localStorage', { configurable: true, get() { throw new Error('SecurityError') } })
    host.window = localBlocked
    clearRetiredPortalCache()
    assert.equal(onlySession.entries.has(RETIRED_CACHE_KEY), false, 'one blocked storage does not stop the other from being cleared')
  } finally {
    if (previousWindow === undefined) Reflect.deleteProperty(host, 'window')
    else host.window = previousWindow
  }
})

await runTest('the retired map-consent entry is removed at first paint, from both storages, and the removal list names it', () => {
  const { clearRetiredPortalCache, RETIRED_PORTAL_STORAGE_KEYS } = need()
  assert.deepEqual([...RETIRED_PORTAL_STORAGE_KEYS].sort(), [RETIRED_CACHE_KEY, RETIRED_MAP_CONSENT_KEY].sort(), 'the removal list names both retired keys')
  assert.match(code(read('../src/components/catalog/PublicCatalogPage.tsx')), /^(?!\s*import\b).*\bclearRetiredPortalCache\(\)/m, 'the first-paint path runs the removal: a call site, not the import line')
  const makeStore = () => {
    const entries = new Map<string, string>([[RETIRED_MAP_CONSENT_KEY, 'granted'], [SHOPPER_LIST_KEY, '[{"id":7,"qty":2}]']])
    return { entries, store: { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value) }, removeItem: (key: string) => { entries.delete(key) } } }
  }
  const local = makeStore()
  const session = makeStore()
  const host = globalThis as Record<string, unknown>
  const previousWindow = host.window
  try {
    host.window = { localStorage: local.store, sessionStorage: session.store }
    clearRetiredPortalCache()
    assert.equal(local.entries.has(RETIRED_MAP_CONSENT_KEY), false, 'localStorage map-consent entry removed')
    assert.equal(session.entries.has(RETIRED_MAP_CONSENT_KEY), false, 'sessionStorage map-consent entry removed')
    assert.equal(local.entries.get(SHOPPER_LIST_KEY), '[{"id":7,"qty":2}]', 'the shopper list is untouched')
  } finally {
    if (previousWindow === undefined) Reflect.deleteProperty(host, 'window')
    else host.window = previousWindow
  }
})

await runTest('the old full-bootstrap embed and its window global are gone from the storefront', () => {
  for (const [name, source] of [['PublicCatalogPage.tsx', publicPage()], ['publicFirstPaint.ts', code(read('../src/components/catalog/publicFirstPaint.ts'))]] as const) {
    assert.doesNotMatch(source, /business-os-portal-bootstrap|__businessOsPortalBootstrap|readEmbeddedPortalBootstrap/, `${name} must not read the retired bootstrap embed`)
  }
})

// ---------------------------------------------------------------------------
// The paint embed (D2): only {kind:'paint', v:1, config:{...}}, allow-listed.
// ---------------------------------------------------------------------------

await runTest('the paint reader accepts the contract fixture and keeps exactly the allow-listed keys', () => {
  const { parsePaintEmbed, PAINT_CONFIG_KEYS, PAINT_EMBED_MAX_BYTES } = need()
  assert.equal(PAINT_EMBED_MAX_BYTES, 6 * 1024)
  assert.ok(new TextEncoder().encode(embedText(embedFixture)).length <= PAINT_EMBED_MAX_BYTES, 'the contract fixture fits under the cap')
  assert.deepEqual([...PAINT_CONFIG_KEYS].sort(), Object.keys(embedFixture.config).sort(), 'the fixture names every allow-listed key once: P1 reads the same file')
  assert.deepEqual(parsePaintEmbed(embedText(embedFixture)), embedFixture.config)
})

await runTest('the paint reader drops every key outside the allow-list (prices, money, points, submissions, AI prompt)', () => {
  const { parsePaintEmbed } = need()
  const smuggled = { ...embedFixture.config, showPrices: true, exchangeRate: 4100, priceDisplay: 'BOTH', redeemPoints: 100, submissionEnabled: true, showMembership: true, aiPrompt: 'secret', faqItems: [{ id: 1 }], promoItems: [{ id: 1 }], aboutBlocks: [{ id: 1 }], lowStockThreshold: 5 }
  const config = parsePaintEmbed(embedText({ kind: 'paint', v: 1, config: smuggled }))
  assert.ok(config)
  for (const key of ['showPrices', 'exchangeRate', 'priceDisplay', 'redeemPoints', 'submissionEnabled', 'showMembership', 'aiPrompt', 'faqItems', 'promoItems', 'aboutBlocks', 'lowStockThreshold']) {
    assert.equal(key in config, false, `${key} must never reach the first paint`)
  }
})

await runTest('the announcement rides the paint embed, so the bar is there at the first paint instead of pushing the header down later', async () => {
  const { parsePaintEmbed } = need()
  const { resolvePortalAnnouncement } = await import('../src/components/catalog/portalAnnouncement.ts')
  const announcement = {
    announcementEnabled: true,
    announcementTextEn: 'Sample sale this week',
    announcementTextKm: 'ការលក់គំរូសប្តាហ៍នេះ',
    announcementLink: 'https://example.test/sale',
    announcementStart: '',
    announcementEnd: '',
    announcementVersion: 'v1',
  }
  const painted = parsePaintEmbed(embedText({ kind: 'paint', v: 1, config: { ...embedFixture.config, ...announcement } }))
  assert.ok(painted)
  for (const [key, value] of Object.entries(announcement)) assert.equal(painted[key], value, `${key} is painted`)
  assert.equal(resolvePortalAnnouncement(painted, 'en', '2026-11-05')?.text, 'Sample sale this week', 'the painted fields are enough to draw the bar')
  assert.equal(parsePaintEmbed(embedText({ kind: 'paint', v: 1, config: { ...announcement, announcementEnabled: 'yes', announcementTextEn: 7 } }))?.announcementEnabled, undefined, 'a value of the wrong type is dropped')
  assert.ok(new TextEncoder().encode(embedText({ kind: 'paint', v: 1, config: { ...embedFixture.config, ...announcement, announcementTextEn: 'a'.repeat(200), announcementTextKm: 'ក'.repeat(200), announcementLink: 'https://example.test/' + 'a'.repeat(480) } })).length <= need().PAINT_EMBED_MAX_BYTES, 'a full-length message in both languages and a long link still fit the cap')
})

await runTest('the paint reader rejects another kind, another version, arrays, malformed JSON and oversized text', () => {
  const { parsePaintEmbed, PAINT_EMBED_MAX_BYTES } = need()
  const config = { businessName: 'Paint Fixture Shop' }
  const rejected: Array<[string, string]> = [
    ['kind bootstrap', embedText({ kind: 'bootstrap', v: 1, config })],
    ['no kind', embedText({ v: 1, config })],
    ['version 2', embedText({ kind: 'paint', v: 2, config })],
    ['version as text', embedText({ kind: 'paint', v: '1', config })],
    ['top-level array', embedText([{ kind: 'paint', v: 1, config }])],
    ['config array', embedText({ kind: 'paint', v: 1, config: [config] })],
    ['config null', embedText({ kind: 'paint', v: 1, config: null })],
    ['malformed JSON', '{"kind":"paint","v":1,'],
    ['empty', ''],
  ]
  for (const [label, raw] of rejected) assert.equal(parsePaintEmbed(raw), null, label)

  const padded = (filler: string, count: number) => embedText({ kind: 'paint', v: 1, config: { businessName: 'Paint', aboutContent: filler.repeat(count) } })
  assert.ok(parsePaintEmbed(padded('a', PAINT_EMBED_MAX_BYTES - 200)), 'just under the cap is accepted')
  assert.equal(parsePaintEmbed(padded('a', PAINT_EMBED_MAX_BYTES)), null, 'over the cap is refused')
  const khmer = padded('ក', 2100)
  assert.ok(khmer.length < PAINT_EMBED_MAX_BYTES, 'fewer characters than the cap...')
  assert.ok(new TextEncoder().encode(khmer).length > PAINT_EMBED_MAX_BYTES, '...but more bytes: Khmer is three bytes a character')
  assert.equal(parsePaintEmbed(khmer), null, 'the cap counts serialized bytes, like the Worker that writes it')
})

await runTest('the paint reader drops a value of the wrong type instead of letting it reach the page', () => {
  const { parsePaintEmbed } = need()
  const config = parsePaintEmbed(embedText({ kind: 'paint', v: 1, config: { businessName: { html: '<b>x</b>' }, showAbout: 'yes', logoSize: '96', links: ['https://x.test'], contactLinks: { telegram: 7 }, businessTagline: 'Kept' } }))
  assert.deepEqual(config, { businessTagline: 'Kept' })
  const links = parsePaintEmbed(embedText({ kind: 'paint', v: 1, config: { links: { facebook: 'https://facebook.com/shop', telegram: null, website: 7 }, contactLinks: { telegram: 7 }, businessTagline: 'Kept' } }))
  assert.deepEqual(links, { links: { facebook: 'https://facebook.com/shop' }, businessTagline: 'Kept' }, 'one bad link does not take the good ones with it')
})

await runTest('readPaintEmbed reads #business-os-portal-paint and nothing else', () => {
  const { readPaintEmbed, PAINT_EMBED_ELEMENT_ID } = need()
  assert.equal(PAINT_EMBED_ELEMENT_ID, 'business-os-portal-paint')
  const docWith = (nodes: Record<string, string>) => ({ getElementById: (id: string) => (id in nodes ? { textContent: nodes[id] } : null) })
  assert.deepEqual(readPaintEmbed(docWith({ 'business-os-portal-paint': `  ${embedText(embedFixture)}\n` })), embedFixture.config)
  assert.equal(readPaintEmbed(docWith({})), null)
  assert.equal(readPaintEmbed(docWith({ 'business-os-portal-bootstrap': embedText({ config: embedFixture.config, products: [] }) })), null, 'the retired full-bootstrap id is never read')
  assert.equal(readPaintEmbed(undefined), null)
})

// ---------------------------------------------------------------------------
// Fail closed (D4) and URLs as-is.
// ---------------------------------------------------------------------------

function loadDefaultPublicConfig(): Record<string, unknown> {
  const literal = between(read('../src/components/catalog/PublicCatalogPage.tsx'), 'const DEFAULT_PUBLIC_CONFIG: PortalConfig = {', '\n}\n')
  return new Function(`return ${literal.slice(literal.indexOf('{'))}\n}`)() as Record<string, unknown>
}

await runTest('DEFAULT_PUBLIC_CONFIG carries no shop name, fails closed, and has no navy/green/orange hero', () => {
  const defaults = loadDefaultPublicConfig()
  assert.equal(defaults.businessName, '', 'no default shop name')
  assert.equal(defaults.title, '', 'no default title')
  for (const key of ['showPrices', 'showStockStatus', 'showOutOfStockProducts', 'showMembership', 'submissionEnabled', 'aiEnabled']) {
    assert.equal(defaults[key], false, `${key} must default to false`)
  }
  for (const key of ['heroGradientStart', 'heroGradientMid', 'heroGradientEnd']) {
    assert.equal(OLD_DEFAULT_GRADIENT.includes(String(defaults[key]).toLowerCase()), false, `${key} must not be the old default colour`)
  }
})

await runTest('the storefront uses the cover, logo and About picture URLs as-is (no self-seeded ?v=)', () => {
  const page = publicPage()
  assert.doesNotMatch(page, /withAssetVersion/, 'a ?v= seed makes the page request a different URL than the Worker preloads')
  assert.match(page, /versionedBusinessCover=\{coverState === 'failed' \? '' : businessCoverUrl\}/, 'the config\'s own URL, blanked only when the file failed to load')
  assert.match(page, /versionedBusinessLogo=\{businessLogoUrl\}/)
})

await runTest('the header is one row with no social row under it, so the config arriving adds nothing below the header (P2-3 layout shift)', () => {
  const surface = previewSurface()
  const header = surface.slice(surface.indexOf('<header className="portal-header-shell'), surface.indexOf('</header>'))
  assert.doesNotMatch(header, /PortalSocialRow|data-portal-social/, 'the 56 px social row (and its skeleton) is gone')
  assert.match(header, /configPending\s*\?\s*<span aria-hidden="true" className="portal-skeleton-block inline-block h-5 w-40/, 'while the config is pending the name is a skeleton block in the same row')
})

await runTest('the About card mounts after its cover has arrived (or a bounded wait), so the whole card lands at its final size (P2-3 layout shift)', () => {
  const page = publicPage()
  assert.match(page, /const COVER_WAIT_MS = \d+/)
  const hook = between(page, 'function useCoverState(', '\n}\n')
  assert.match(hook, /new Image\(\)/)
  assert.match(hook, /image\.onload = \(\) => finish\('ready'\)/)
  assert.match(hook, /image\.onerror = \(\) => finish\('failed'\)/)
  assert.match(hook, /window\.setTimeout\(\(\) => finish\('ready'\), COVER_WAIT_MS\)/, 'a slow file does not hold the card for ever')
  assert.match(hook, /if \(!live\) return\s*live = false\s*window\.clearTimeout\(timer\)\s*setSettled\(/, 'the first outcome stands: a failed file is not turned back into ready by the timer running out')
  assert.match(page, /coverState = useCoverState\(activeTab === 'about' && realConfigInHand && displayConfig\.showCover && businessCoverUrl \? businessCoverUrl : ''\)/, 'only the About tab waits, and only when it has a cover to show')
  assert.match(page, /secondaryTabSection = activeTab !== 'products' \? \(realConfigInHand && coverState !== 'waiting' \?/, 'the skeleton stays until the cover is settled; the footer waits for the content, so it waits too')
  const css = read('../src/components/catalog/CatalogSecondaryTabs.tsx')
  assert.doesNotMatch(between(css, 'function AboutCover(', '\n}\n'), /min-h-/, 'no fixed minimum height on the cover frame')
})

await runTest('with prices hidden, the promo strip names the promotion instead of printing a price (P2-7)', () => {
  const strip = code(read('../src/components/catalog/PortalPromoStrip.tsx'))
  const priceText = between(strip, 'label: resolveProductNames(product).heading,', 'color: evaluation.badge_color')
  assert.match(priceText, /priceText: showPrices && evaluation\.active\s*\?\s*formatPrice\(/, 'a price is formatted only while prices are shown')
  assert.match(priceText, /:\s*\(evaluation\.title \|\| copy\('promotionBadge', 'Promo'\)\)/)
  assert.equal(strip.match(/formatPrice\(/g)?.length, 1, 'no other path prints a price')
  const section = code(read('../src/components/catalog/CatalogProductsSection.tsx'))
  assert.match(between(section, '<PortalPromoStrip', '/>'), /showPrices=\{previewConfig\.showPrices === true\}/)
})

// ---------------------------------------------------------------------------
// Bounded failure (R1, C9): the pending state always ends.
// ---------------------------------------------------------------------------

type Outcome = { config: unknown[]; bootstrap: unknown[]; bootstrapFailed: number; failed: number }
const flush = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve() }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
function track(): { outcome: Outcome; handlers: { onConfig: (c: unknown) => void; onBootstrap: (p: unknown) => void; onBootstrapFailed: () => void; onFailed: () => void } } {
  const outcome: Outcome = { config: [], bootstrap: [], bootstrapFailed: 0, failed: 0 }
  return {
    outcome,
    handlers: {
      onConfig: (c) => { outcome.config.push(c) },
      onBootstrap: (p) => { outcome.bootstrap.push(p) },
      onBootstrapFailed: () => { outcome.bootstrapFailed += 1 },
      onFailed: () => { outcome.failed += 1 },
    },
  }
}

await runTest('timer-driven: with nothing answering, the failure state arrives at the bootstrap budget, not before', async () => {
  const { startStorefrontLoad, PUBLIC_PORTAL_BOOTSTRAP_TIMEOUT_MS, PUBLIC_PORTAL_CONFIG_TIMEOUT_MS } = need()
  assert.equal(PUBLIC_PORTAL_BOOTSTRAP_TIMEOUT_MS, 15_000)
  assert.equal(PUBLIC_PORTAL_CONFIG_TIMEOUT_MS, 8_000)
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { outcome, handlers } = track()
    startStorefrontLoad({ fetchBootstrap: () => new Promise(() => {}), fetchConfig: () => new Promise(() => {}), ...handlers })
    mock.timers.tick(PUBLIC_PORTAL_CONFIG_TIMEOUT_MS)
    await flush()
    assert.equal(outcome.failed, 0, 'the config budget alone does not end the wait while the bootstrap may still answer')
    mock.timers.tick(PUBLIC_PORTAL_BOOTSTRAP_TIMEOUT_MS - PUBLIC_PORTAL_CONFIG_TIMEOUT_MS - 1)
    await flush()
    assert.equal(outcome.failed, 0)
    mock.timers.tick(1)
    await flush()
    assert.equal(outcome.failed, 1, 'the skeleton is never permanent')
    assert.equal(outcome.bootstrapFailed, 0)
  } finally {
    mock.timers.reset()
  }
})

await runTest('both requests refused at once (offline, 500) end the wait at once', async () => {
  const { startStorefrontLoad } = need()
  const { outcome, handlers } = track()
  startStorefrontLoad({ fetchBootstrap: () => Promise.reject(new Error('Portal bootstrap failed: 500')), fetchConfig: () => Promise.reject(new Error('Portal config failed: 500')), ...handlers })
  await flush()
  assert.equal(outcome.failed, 1)
})

await runTest('the config paints first, the bootstrap still wins, and a later bootstrap failure is not a page failure', async () => {
  const { startStorefrontLoad } = need()
  const bootstrap = deferred<unknown>()
  const { outcome, handlers } = track()
  startStorefrontLoad({ fetchBootstrap: () => bootstrap.promise, fetchConfig: () => Promise.resolve({ businessName: 'From config' }), ...handlers })
  await flush()
  assert.deepEqual(outcome.config, [{ businessName: 'From config' }])
  bootstrap.reject(new Error('Portal bootstrap failed: 500'))
  await flush()
  assert.equal(outcome.failed, 0, 'a real config is on screen: only the products fail')
  assert.equal(outcome.bootstrapFailed, 1)

  const late = deferred<unknown>()
  const second = track()
  startStorefrontLoad({ fetchBootstrap: () => Promise.resolve({ config: { businessName: 'From bootstrap' } }), fetchConfig: () => late.promise, ...second.handlers })
  await flush()
  late.resolve({ businessName: 'Late config' })
  await flush()
  assert.equal(second.outcome.bootstrap.length, 1)
  assert.deepEqual(second.outcome.config, [], 'a config that lands after the bootstrap never overwrites it')
})

await runTest('a failed config fetch waits for the bootstrap instead of failing the page', async () => {
  const { startStorefrontLoad } = need()
  const bootstrap = deferred<unknown>()
  const { outcome, handlers } = track()
  startStorefrontLoad({ fetchBootstrap: () => bootstrap.promise, fetchConfig: () => Promise.reject(new Error('Portal config failed: 503')), ...handlers })
  await flush()
  assert.equal(outcome.failed, 0)
  bootstrap.resolve({ config: { businessName: 'Recovered' } })
  await flush()
  assert.equal(outcome.bootstrap.length, 1)
  assert.equal(outcome.failed, 0)
})

await runTest('with a paint embed in hand, the config is never fetched and a bootstrap failure never fails the page', async () => {
  const { startStorefrontLoad } = need()
  const { outcome, handlers } = track()
  startStorefrontLoad({ fetchBootstrap: () => Promise.reject(new Error('Portal bootstrap failed: 500')), fetchConfig: null, ...handlers })
  await flush()
  assert.equal(outcome.failed, 0)
  assert.equal(outcome.bootstrapFailed, 1)
})

await runTest('a cancelled load (unmount, pull-to-refresh) reports nothing', async () => {
  const { startStorefrontLoad } = need()
  const bootstrap = deferred<unknown>()
  const { outcome, handlers } = track()
  const cancel = startStorefrontLoad({ fetchBootstrap: () => bootstrap.promise, fetchConfig: () => Promise.reject(new Error('x')), ...handlers })
  cancel()
  bootstrap.reject(new Error('Portal bootstrap failed: 500'))
  await flush()
  assert.deepEqual(outcome, { config: [], bootstrap: [], bootstrapFailed: 0, failed: 0 })
})

await runTest('the page wires the load: parallel config only without an embed, translated failure, Retry on every tab, no raw error text', () => {
  const page = publicPage()
  assert.match(page, /readPaintEmbed\(\)/, 'the page reads the paint embed')
  assert.match(page, /startStorefrontLoad\(/)
  assert.match(page, /fetchConfig: realConfigInHand \? null : /, 'the config is fetched only when no real config is in hand yet')
  assert.match(page, /getPortalConfig/)
  assert.doesNotMatch(page, /setPortalError\(getErrorMessage\(/, 'a raw error message ("Portal bootstrap failed: 500") never reaches the shopper')
  assert.match(page, /copy\('portalLoadFailed', "We couldn't open the shop\. Check your connection and try again\.", '[^']+'\)/)
  assert.match(page, /copy\('retry', 'Try again', 'ព្យាយាមម្ដងទៀត'\)/)
  const failurePanel = between(page, 'const loadFailedPanel = ', '\n  )\n')
  assert.match(failurePanel, /data-portal-load-failed="true"/)
  assert.match(failurePanel, /role="alert"/)
  assert.match(failurePanel, /<RotateCw /, 'Retry is icon + one word')
  assert.match(page, /secondaryTabSection=\{loadFailed \? loadFailedPanel : /, 'the failure replaces the content of every tab')
})

await runTest('a visitor whose network used its minute up reads that the website is busy, not that the connection is bad', async () => {
  const { startStorefrontLoad } = need()
  const transport = await import('../src/api/portalPublicTransport.ts')
  const { isWebsiteBusy, websiteBusyText } = await import('../src/components/catalog/portalAccount.ts')
  const realFetch = globalThis.fetch
  const answer = (status: number, body: string) => { globalThis.fetch = async () => new Response(body, { status }) }
  try {
    for (const [status, body, busy] of [[429, '{"code":"request_rate_limited"}', true], [429, '{"code":"portal_search_rate_limited"}', true], [503, '{"code":"portal_search_busy"}', true], [500, '{"error":"x"}', false], [502, '<html>', false]] as const) {
      answer(status, body)
      const search: unknown = await transport.searchPortalCatalogProducts({}).catch((error: unknown) => error)
      const page: unknown = await new Promise((resolve) => { startStorefrontLoad({ fetchBootstrap: transport.getPortalBootstrap, fetchConfig: transport.getPortalConfig, onConfig() {}, onBootstrap() {}, onBootstrapFailed() {}, onFailed: resolve }) })
      const withEmbed: unknown = await new Promise((resolve) => { startStorefrontLoad({ fetchBootstrap: transport.getPortalBootstrap, fetchConfig: null, onConfig() {}, onBootstrap() {}, onBootstrapFailed: resolve, onFailed() {} }) })
      assert.deepEqual([search, page, withEmbed].map(isWebsiteBusy), [busy, busy, busy], `${status} ${body}`)
    }
  } finally { globalThis.fetch = realFetch }
  assert.equal(websiteBusyText((_key, english) => english ?? ''), 'The website is busy. Try again in one minute.')
  assert.match(websiteBusyText((_key, _english, khmer) => khmer ?? ''), /^[\u1780-\u17ff\s]+$/)
  const page = publicPage()
  assert.equal(page.split('setWebsiteBusy(isWebsiteBusy(error))').length - 1, 3, 'the first page, the page with a shop already on screen, and the product list')
  assert.match(page, /const loadFailedText = websiteBusy \? websiteBusyText\(copy\) : copy\('portalLoadFailed'/)
})

await runTest('the pack key sits next to loadingPortal in both packs with the approved wording', () => {
  const en = read('../src/lang/en.json')
  const km = read('../src/lang/km.json')
  assert.match(en, /\n {2}"loadingPortal": "Loading website\.\.\.",\n {2}"portalLoadFailed": "We couldn't open the shop\. Check your connection and try again\.",\n/)
  assert.match(km, /\n {2}"loadingPortal": "[^"]+",\n {2}"portalLoadFailed": "យើងមិនអាចបើកហាងបានទេ។ សូមពិនិត្យការតភ្ជាប់អ៊ីនធឺណិត ហើយព្យាយាមម្ដងទៀត។",\n/)
})

// ---------------------------------------------------------------------------
// The skeleton: one neutral, hero-shaped look everywhere the real one is not ready.
// ---------------------------------------------------------------------------

await runTest('the skeleton is hero-shaped, busy, labelled, nameless, and not mistaken for product skeletons', () => {
  const skeleton = code(read('../src/components/catalog/PublicStorefrontSkeleton.tsx'))
  assert.match(skeleton, /aria-busy="true"/)
  assert.match(skeleton, /role="status"/)
  assert.match(skeleton, /\{label\}/, 'the translated label is announced')
  assert.match(skeleton, /data-portal-skeleton="true"/)
  assert.match(skeleton, /h-20 sm:h-28/, 'the same strip height as the About hero')
  assert.doesNotMatch(skeleton, /Leang|Welcome to our store|aspect-square/, 'no name, no fallback story, no product-skeleton lookalike')
})

await runTest('the About tab and header show the skeleton while pending; the Website Editor preview is untouched', () => {
  const page = publicPage()
  assert.match(page, /const secondaryTabSection = activeTab !== 'products' \? \(realConfigInHand && coverState !== 'waiting' \? \(\n\s*<Suspense fallback=\{storefrontSkeleton\}>/, 'the About tab holds the skeleton until a real config is in hand and its cover has settled, and while its chunk loads')
  assert.match(page, /\) : storefrontSkeleton\) : null/)
  assert.match(page, /if \(!paintConfigRef\.current\) loadCatalogSecondaryTabs\(\)/, 'the About chunk downloads while the config is on its way')
  assert.doesNotMatch(secondaryTabs(), /PublicStorefrontSkeleton|configPending/, 'the editor preview renders CatalogSecondaryTabs exactly as before, and the skeleton stays out of the catalog-products closure')
  const surface = previewSurface()
  assert.match(surface, /configPending = false/, 'CatalogPreviewSurface defaults to the real look')
  const heading = between(surface, '<h1', '</h1>')
  assert.match(heading, /configPending\s*\?/, 'the header name keeps its height as a skeleton while pending')
  assert.match(page, /configPending=\{!realConfigInHand\}/)
})

await runTest('the footer commits with the tab content, never under the skeleton it would be pushed out of (P2-3 layout shift)', () => {
  const page = publicPage()
  const secondary = between(page, 'const secondaryTabSection = ', ') : storefrontSkeleton) : null')
  assert.match(secondary, /<CatalogSecondaryTabs[\s\S]*?\/>\s*<SignalOnMount onMount=\{markTabContentMounted\} \/>\s*<\/Suspense>/, 'the signal shares the content\'s Suspense boundary, so it mounts only when the content does')
  assert.match(between(page, 'function SignalOnMount(', '\n}\n'), /useEffect\(onMount, \[onMount\]\)/, 'a passive effect: the footer is appended after the content, so nothing above it moves, and the cover fetch never waits for a synchronous footer render')
  assert.match(page, /const footerReady = realConfigInHand && \(activeTab === 'products' \|\| tabContentMounted\)/, 'the footer waits for the real business details and for the tab content')
  assert.match(page, /footer=\{footerReady \? <PortalFooter /)
})

await runTest('the landing cover is fetched first and fades in; the PublicCatalogRoot fallback is the same skeleton', () => {
  const about = secondaryTabs()
  assert.ok(about.indexOf('data-portal-cover="true"') > -1, 'the cover image is still marked')
  const cover = about.slice(about.indexOf('data-portal-cover="true"') - 300, about.indexOf('data-portal-cover="true"') + 300)
  assert.match(cover, /fetchPriority=\{imageFetchPriority\}/)
  assert.match(about, /<AboutCover\s+src=\{versionedBusinessCover \|\| ''\}\s+imageFetchPriority=\{imageFetchPriority\}/, 'the section hands its fetch priority to the cover')
  assert.match(cover, /onLoad=/, 'the cover fades in once decoded')
  assert.match(publicPage(), /imageFetchPriority="high"/)
  const css = read('../src/styles/public-portal.css')
  const coverRules = css.match(/^[^{}\n]*\.portal-cover-image[^{}\n]*\{/gm) || []
  assert.equal(coverRules.length, 2, 'one hidden rule and one loaded rule')
  for (const selector of coverRules) {
    assert.match(selector, /^body\[data-public-portal='true'\] \.portal-cover-image/, 'the fade is the storefront\'s only: the Website Editor preview loads this stylesheet too and must render exactly as before')
  }
  const root = publicRoot()
  assert.match(root, /<PublicStorefrontSkeleton /)
  assert.match(root, /'loadingPortal'/)
  assert.doesNotMatch(root, /Loading catalog\.\.\./)
})

await runTest('build placement: the skeleton and the first-paint logic live with the storefront page, outside the catalog-products closure', () => {
  const vite = read('../vite.config.ts')
  const core = between(vite, "normalized.includes('/src/components/catalog/catalogImages.tsx')", "return 'catalog-public-core'")
  assert.doesNotMatch(core, /PublicStorefrontSkeleton|publicFirstPaint/, 'catalog-public-core is inside the catalog-products closure')
  const pub = between(vite, "normalized.includes('/src/components/catalog/PublicCatalogPage.tsx')", "return 'catalog-public'")
  assert.match(pub, /\/src\/components\/catalog\/publicFirstPaint\.ts/)
  assert.match(pub, /\/src\/components\/catalog\/PublicStorefrontSkeleton\.tsx/)
})

if (failed) {
  console.error(`\n${failed} publicFirstPaint check(s) failed`)
  process.exit(1)
}
console.log('\nPASS publicFirstPaint')
