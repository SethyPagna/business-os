// The mobile two-layer navigation chrome (N35).
//
// Three reports, one surface (owner, Sep 6 2026, on a phone):
//   GAP    "it didn't merge the line with the topbar... there is a
//           considerable gap between the open pages and top bar"
//   STALE  "it still shows the page i back from"
//   DESIGN "the color contrast ... it all seems to just use grey, and
//           background white, text and icon black... looks very old"
//
// Every case below is written so that the shipped code and the fixed code
// disagree on it -- not merely so that it passes now. The three that pin a
// changed decision carry their pre-fix answer inline as a negative control,
// so the assertion still means something if the module is ever rewritten.
//
// Run: node tests/navChrome.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  APP_UPDATE_BAR_HEIGHT_REM,
  MOBILE_HEADER_HEIGHT_REM,
  mobileChromeContentOffset,
  mobileChromeViewportOffset,
  navLayerToggle,
} from '../src/utils/mobileNavChrome.ts'
import { resolveChromeSection, resolveHubSection } from '../src/components/shared/hubNavigation.ts'
import { createHarness, propsOf, type MemoryNode } from './mountedComponentHarness.ts'

let failed = 0
const runTest = (name: string, fn: () => void): void => {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error: unknown) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

const read = (rel: string): string =>
  readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** Source with its comments removed. A retired name is worth NAMING in the
 *  comment that explains why it is retired, so "is it gone" has to be asked
 *  of the code, not of the file's text. */
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

const sidebar = read('components/navigation/Sidebar.tsx')
const app = read('App.tsx')
const css = read('components/navigation/nav-chrome.css')
/** The opening of the layer's own JSX block. `{moreOpen ? (` on its own also
 *  matches the Back control's aria-label expression higher up the file. */
const LAYER_ANCHOR = '{moreOpen ? (\n        <>'

// ---------------------------------------------------------------- GAP -----

runTest('the chrome offset answers all four (update bar x auto-hidden header) states', () => {
  assert.equal(MOBILE_HEADER_HEIGHT_REM, 4)
  assert.equal(APP_UPDATE_BAR_HEIGHT_REM, 2.5)
  const v = (headerVisible: boolean, appUpdateVisible: boolean) =>
    mobileChromeViewportOffset({ headerVisible, appUpdateVisible })
  assert.equal(v(true, false), 'calc(4rem + env(safe-area-inset-top))')
  assert.equal(v(true, true), 'calc(6.5rem + env(safe-area-inset-top))')
  assert.equal(v(false, true), 'calc(2.5rem + env(safe-area-inset-top))')
  // Both bars gone: the layer still clears the notch, and only the notch.
  assert.equal(v(false, false), 'env(safe-area-inset-top)')
})

runTest('viewport offset and content offset differ by exactly the update bar', () => {
  // #app-root already carries `pt-[calc(3rem+env(safe-area-inset-top))]` when
  // an update is waiting, so <main> must not count that band a second time
  // while a fixed overlay must count it once. Getting this backwards is the
  // classic way a "flush" bar lands 3rem off, so state the relationship.
  for (const headerVisible of [true, false]) {
    const viewport = mobileChromeViewportOffset({ headerVisible, appUpdateVisible: true })
    const content = mobileChromeContentOffset({ headerVisible, appUpdateVisible: true })
    const bars = headerVisible ? MOBILE_HEADER_HEIGHT_REM : 0
    assert.equal(viewport, `calc(${bars + APP_UPDATE_BAR_HEIGHT_REM}rem + env(safe-area-inset-top))`)
    assert.equal(content, bars > 0 ? `${bars}rem` : '0px')
    // With no update bar the two projections coincide.
    assert.equal(
      mobileChromeViewportOffset({ headerVisible, appUpdateVisible: false }),
      mobileChromeContentOffset({ headerVisible, appUpdateVisible: false }),
    )
  }
})

runTest('the kernel agrees with the padding App.tsx actually ships on <main>', () => {
  // The drift this catches: someone changes the header height in App.tsx's
  // class chain and the layer keeps anchoring to the old one, reopening the
  // band. The kernel is only an authority if it matches the shipped chain.
  const main = app.slice(app.indexOf('<main'), app.indexOf('<PullToRefreshIndicator'))
  assert.ok(main.includes('pt-'), 'located the <main> element and its padding chain')
  const expected: Array<[boolean, boolean, string]> = [
    [true, true, 'pt-16'],
    [true, false, 'pt-[calc(4rem+env(safe-area-inset-top))]'],
    [false, true, 'pt-0'],
    [false, false, 'pt-[env(safe-area-inset-top)]'],
  ]
  for (const [headerVisible, appUpdateVisible, tailwind] of expected) {
    assert.ok(main.includes(tailwind), `<main> still ships ${tailwind}`)
    const offset = mobileChromeContentOffset({ headerVisible, appUpdateVisible })
    const asTailwind = offset === '0px'
      ? 'pt-0'
      : offset === '4rem'
        ? 'pt-16'
        : `pt-[${offset.replace(/\s+/g, '')}]`
    assert.equal(asTailwind, tailwind, `content offset for header=${headerVisible} update=${appUpdateVisible}`)
  }
})

runTest('the pages layer is anchored to the chrome, not to the bottom of the viewport', () => {
  const layer = sidebar.slice(sidebar.indexOf(LAYER_ANCHOR))
  assert.match(sidebar, /const navLayerTop = mobileChromeViewportOffset\(\{ headerVisible: mobileHeaderVisible, appUpdateVisible \}\)/,
    'the layer offset comes from the shared kernel, in both auto-hide states')
  assert.match(layer, /style=\{inline \? \{ top: navLayerTop \} : \{ maxHeight: `min\(calc\(70 \* var\(--app-vh\)\), calc\(100dvh - \$\{navLayerTop\}\)\)` \}\}/,
    'pages mode pins the layer top to that offset; sections mode caps its height at the same header-bottom measurement instead')
  // The pre-fix shape, kept as a negative control: a bottom-anchored sheet
  // capped at a flat 70vh with no top bound at all could still reach up and
  // under the header on a short viewport. Unit-agnostic on purpose: the cap
  // is the shared --app-vh helper in styles/main.css, combined via min()
  // with a header-bottom bound so the tighter of the two always wins.
  assert.doesNotMatch(layer, /inline \? '[^']*max-h-\[/, 'the viewport cap is no longer a static Tailwind class for either mode')
  assert.match(layer, /\{inline \? null : <div className="fixed inset-0 z-30 bg-black\/40 md:hidden"/,
    'an opaque full-height layer needs no scrim; the legacy sheet still gets one')
  assert.match(css, /\.bos-nav-layer \{[^}]*background-color: var\(--nav-ground\)/,
    'and the layer paints an opaque ground so nothing shows through it')
})

runTest('the Back control is a toggle, because the layer now covers its own dismissal', () => {
  assert.deepEqual(navLayerToggle({ open: false, expanded: null }, 'products', true), { open: true, expanded: 'products' })
  assert.deepEqual(navLayerToggle({ open: false, expanded: null }, 'dashboard', false), { open: true, expanded: null })
  // The half the shipped `setMoreOpen(true)` could not do: close again.
  assert.deepEqual(navLayerToggle({ open: true, expanded: 'products' }, 'products', true), { open: false, expanded: null })
  assert.deepEqual(navLayerToggle({ open: true, expanded: null }, 'sales', true), { open: false, expanded: null })
  assert.match(sidebar, /navLayerToggle\(\{ open: moreOpen, expanded: expandedGroup \}, page, currentSections\.length > 0\)/,
    'the header control routes through that kernel')
  assert.match(sidebar, /aria-expanded=\{moreOpen\}\s*\n\s*aria-controls="mobile-nav-layer"/,
    'and announces the layer it controls')
  assert.match(sidebar, /id="mobile-nav-layer"/, 'which is the layer that exists')
})

// -------------------------------------------------------------- STALE -----

runTest('chrome section follows the committed route and claims nothing when the route is silent', () => {
  const products = ['products', 'stock_changes', 'stock_in_sessions', 'duplicates']
  assert.equal(resolveChromeSection('products', '/products', '#hub:products:stock_changes', products), 'stock_changes')
  assert.equal(resolveChromeSection('products', '/products', '', products), '')
  // Another page's anchor is not this page's section.
  assert.equal(resolveChromeSection('products', '/products', '#hub:sales:returns', products), '')
  // A section the current permissions do not grant is not claimable either.
  assert.equal(resolveChromeSection('products', '/products', '#hub:products:duplicates', ['products']), '')
  // Non-hub anchors (a Settings field, a notification target) keep their own
  // meaning and must not be read as a section.
  assert.equal(resolveChromeSection('settings', '/settings', '#business-identity', ['settings', 'users']), '')
  // Legacy routes still name their section, so an old bookmark titles right.
  assert.equal(resolveChromeSection('sales', '/returns', '', ['sales', 'returns']), 'returns')
  assert.equal(resolveChromeSection('sales', '/Returns/', '', ['sales', 'returns']), 'returns')
})

runTest('the chrome no longer guesses the last-visited section the body is not showing', () => {
  // The exact reported state: /products entered with no anchor (cold PWA
  // launch, bookmark, or a page tap that cleared a foreign hub hash) while
  // `bos:hub:products:active` still says stock_changes. Products.tsx's host
  // hook seeds itself from a FIXED 'products' default, not from that key --
  //   useHubSection<...>('products', 'products', productSectionIds, navigateTo)
  // -- so the body renders Products while the bar used to title itself
  // "Stock Changes": the page you backed out of, still showing.
  const products = ['products', 'stock_changes', 'stock_in_sessions', 'duplicates']
  const remembered = 'stock_changes'
  const hostDefault = 'products'
  // Negative control -- what the chrome computed before, spelled out:
  assert.equal(resolveHubSection('products', '/products', '', products, remembered), 'stock_changes')
  // What the body computes for the same location:
  assert.equal(resolveHubSection('products', '/products', '', products, hostDefault), 'products')
  // The chrome now asks a question that cannot disagree with the body.
  assert.equal(resolveChromeSection('products', '/products', '', products), '')
  assert.doesNotMatch(sidebar, /localStorage\.getItem\(`bos:hub:/,
    'the chrome must not read the remembered-section key at all')
  assert.doesNotMatch(sidebar, /page === 'branches' \? 'overview'/,
    'nor carry a per-page fallback of its own')
  assert.match(sidebar, /resolveChromeSection\(page, location\.pathname, location\.hash, currentSections\.map\(\(section\) => section\.id\)\)/,
    'the title and the layer both resolve the committed section')
  // Same input, same answer, for every hub the layer offers.
  for (const [page, ids] of [
    ['sales', ['sales', 'returns', 'fees', 'reports']],
    ['branches', ['overview', 'rfid']],
    ['contacts', ['customers', 'suppliers', 'delivery', 'duplicates']],
    ['promotions', ['rules', 'discounts', 'loyalty']],
    ['settings', ['settings', 'users', 'backup']],
    ['review', ['review', 'audit', 'deleted']],
  ] as Array<[string, string[]]>) {
    assert.equal(resolveChromeSection(page, `/${page}`, '', ids), '', `${page}: no anchor claims no section`)
    for (const id of ids) {
      assert.equal(resolveChromeSection(page, `/${page}`, `#hub:${page}:${id}`, ids), id, `${page}:${id} follows the route`)
    }
  }
  assert.equal(resolveChromeSection('branches', '/branches', '#hub:branches:transfers', ['overview', 'rfid']), 'overview', 'the old Transfer address marks the overview')
})

runTest('Back opens the layer without navigating, so the section it marks is the one you are in', () => {
  // Reconciles the reported STALE with what Back actually does, because the
  // two are easy to read as contradicting each other and they do not.
  //
  // The bug was the chrome naming a section the BODY was not showing: it
  // resolved from `bos:hub:<page>:active` (the last section VISITED) whenever
  // the URL named none, while Products/Promotions/Review/Branches seed their
  // bodies from a fixed default. Nothing to do with Back.
  //
  // Back is a pure layer toggle -- it must be, it is also the close control --
  // so tapping it from a sub page does not navigate. The route still names
  // that sub page, and the layer marks it open. That is the fix working: the
  // chrome shows where you ARE. "It still shows the page i back from" is only
  // a defect when the chrome and the body disagree, and after this they
  // cannot: both read the same location.
  const ids = ['products', 'stock_changes', 'stock_in_sessions', 'duplicates']
  const opened = navLayerToggle({ open: false, expanded: null }, 'products', true)
  assert.deepEqual(opened, { open: true, expanded: 'products' },
    'Back unfolds the sections of the page you are on')
  assert.deepEqual(Object.keys(opened).sort(), ['expanded', 'open'],
    'and produces no navigation intent -- the route is not touched')
  assert.equal(resolveChromeSection('products', '/products', '#hub:products:stock_changes', ids), 'stock_changes',
    'so the layer marks the section the route still names')
  // The pre-fix answer for the SAME location once the anchor is gone, kept as
  // the negative control: a remembered section the route never named.
  assert.equal(resolveHubSection('products', '/products', '', ids, 'stock_changes'), 'stock_changes')
  assert.equal(resolveChromeSection('products', '/products', '', ids), '',
    'the chrome now says "page level" instead of guessing')
  const backHandler = sidebar.slice(sidebar.indexOf('const openSectionMenu = () => {')).split('\n  }\n')[0]
  assert.match(backHandler, /navLayerToggle/, 'located the Back handler')
  assert.doesNotMatch(backHandler, /navigateTo/,
    'Back must not navigate: leaving the sub page would discard its state')
  assert.match(sidebar, /onClick=\{\(\) => navigateTo\(entry\.ownerId, hubAnchor\(entry\.ownerId, section\.id\)\)\}/,
    'only a section row in the layer navigates, and it names the section it goes to')
})

runTest('while the layer is open the bar names the page on screen, not the sub page behind it', () => {
  // Acceptance (2), reconciled with what Back actually does. Back is a pure
  // toggle (the case above), so the route still names the sub page -- and the
  // title read `sectionLabel(currentSection)` with no condition at all, which
  // is why "it still shows the page i back from" outlived the section-state
  // fix: the BAR kept reading "Stock changes" while the screen already showed
  // the Products tile unfolded over it. The chrome now describes what is ON
  // SCREEN. That needs no navigation, so the sub page keeps its state, and
  // closing the layer hands its name straight back.
  const title = sidebar.slice(sidebar.indexOf('const mobileTitle ='), sidebar.indexOf('const brandLogo'))
  assert.match(sidebar, /const mobileTitle = \(moreOpen && inline\) \|\| !currentSection/,
    'the open pages layer -- and "no section at all" -- take the page-level label')
  assert.match(title, /: sectionLabel\(currentSection\)/,
    'and with the layer closed the bar still names the section you are in')
  assert.match(title, /getNavLabel\(NAV_CONFIG_ITEMS\.find\(\(item\) => item\.id === page\)/,
    "the page-level label is the nav item's own, not a second source of names")
  // Negative control: exactly what shipped -- the section label, unconditional.
  assert.doesNotMatch(title, /const mobileTitle = currentSection\s*\n\s*\? sectionLabel/,
    'the unconditional section title must be gone')
})

runTest('resolveHubSection is unchanged for the hosts that own a fallback', () => {
  // The refactor that produced resolveChromeSection must not move the host
  // hook's own answer -- sectionNavigation.test.ts drives the real thing.
  const allowed = ['sales', 'returns', 'fees', 'reports']
  assert.equal(resolveHubSection('sales', '/sales', '#hub:sales:fees', allowed, 'sales'), 'fees')
  assert.equal(resolveHubSection('sales', '/sales', '', allowed, 'fees'), 'fees')
  assert.equal(resolveHubSection('sales', '/sales', '', allowed, 'nope'), 'sales')
  assert.equal(resolveHubSection('sales', '/sales', '', [], 'sales'), '')
  assert.equal(resolveHubSection('sales', '/returns', '', allowed, 'sales'), 'returns')
})

runTest('the open section is marked from the route, and marked visibly', () => {
  assert.match(sidebar, /const isOpenSection = page === entry\.ownerId && currentSectionId === section\.id/,
    'active is a route comparison, computed once')
  assert.match(sidebar, /aria-current=\{isOpenSection \? 'page' : undefined\}/)
  assert.match(sidebar, /bos-nav-section[^`]*\$\{isOpenSection \? 'is-active' : ''\}/,
    'and it drives a real class, not only an aria attribute')
  // Negative control: the shipped section button had ONE className for both
  // states, so the section you were in was indistinguishable from the rest.
  assert.doesNotMatch(sidebar, /className="min-h-11 min-w-0 break-words rounded-lg border border-gray-200 bg-white/,
    'the state-less section button must be gone')
  assert.match(css, /\.bos-nav-section\.is-active \{[\s\S]*?font-weight: 600/,
    'the open section differs by weight as well as colour')
  assert.match(css, /\.bos-nav-section\.is-active \{[\s\S]*?box-shadow: inset 3px 0 0 0 var\(--nav-accent\)/,
    'and by a non-colour cue -- the gold rule on its leading edge')
})

// ------------------------------------------------------------- DESIGN -----

const srgbToLinear = (channel: number): number => {
  const c = channel / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const luminance = (hex: string): number => {
  const clean = hex.replace('#', '')
  return 0.2126 * srgbToLinear(parseInt(clean.slice(0, 2), 16))
    + 0.7152 * srgbToLinear(parseInt(clean.slice(2, 4), 16))
    + 0.0722 * srgbToLinear(parseInt(clean.slice(4, 6), 16))
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
/** The LAST declaration of a token inside a block wins in CSS, but the flat
 *  hex fallback is deliberately the FIRST -- so read that one: it is both the
 *  no-color-mix rendering and the measurable value. */
const token = (block: string, name: string): string => {
  const found = block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))
  assert.ok(found, `nav-chrome.css declares a flat hex for --${name}`)
  return (found as RegExpMatchArray)[1]
}

runTest('the chrome palette is ivory / charcoal / muted gold, and legible in both themes', () => {
  const light = css.slice(css.indexOf('.bos-nav-chrome {'), css.indexOf(':root.dark .bos-nav-chrome'))
  const dark = css.slice(css.indexOf(':root.dark .bos-nav-chrome'), css.indexOf('body.lang-km .bos-nav-chrome'))
  for (const [name, block] of [['light', light], ['dark', dark]] as Array<[string, string]>) {
    const surface = name === 'light' ? token(block, 'nav-surface') : '#141414'
    const ink = name === 'light' ? token(block, 'nav-ink') : '#fafafa'
    const ink2 = name === 'light' ? token(block, 'nav-ink-2') : '#d4d4d4'
    const soft = token(block, 'nav-accent-soft')
    const strong = token(block, 'nav-accent-strong')
    assert.ok(contrast(ink, surface) >= 12, `${name}: body ink on the bar (${contrast(ink, surface).toFixed(2)}:1)`)
    // The reported failure was "grey": secondary ink has to stay well clear
    // of AA, not scrape it.
    assert.ok(contrast(ink2, surface) >= 6, `${name}: resting section ink (${contrast(ink2, surface).toFixed(2)}:1)`)
    assert.ok(contrast(strong, soft) >= 4.5, `${name}: open section ink on its gold ground (${contrast(strong, soft).toFixed(2)}:1)`)
    // The account initials sit on the bar's own surface, not on the accent
    // ground the pill around them uses, so they are measured there.
    assert.ok(contrast(strong, surface) >= 4.5, `${name}: account initials on the bar (${contrast(strong, surface).toFixed(2)}:1)`)
    // Open vs resting differ on independent axes. The GROUND carries the
    // measurable share of it (the inks are close in luminance by design --
    // both have to stay legible on their own ground), so it is the ground
    // that has to be a real step, not a tint you cannot see.
    assert.notEqual(strong, ink2, `${name}: open ink differs from resting ink`)
    assert.ok(contrast(soft, surface) >= 1.15, `${name}: open ground is a visible step off the resting one (${contrast(soft, surface).toFixed(3)}:1)`)
  }
  // The accent is the app's existing token, themed, not a second palette.
  assert.match(css, /--nav-accent: var\(--ui-accent, #9c7a3c\)/)
  assert.match(read('styles/main.css'), /--ui-accent: #9c7a3c/, 'that global token is the muted gold this builds on')
})

runTest('every color-mix value ships a flat hex fallback ahead of it', () => {
  const mixes = [...css.matchAll(/^\s*(--[a-z-]+):\s*color-mix\(/gm)].map((m) => m[1])
  assert.ok(mixes.length >= 8, `expected the mixed tokens, found ${mixes.length}`)
  for (const name of mixes) {
    const flat = new RegExp(`${name}:\\s*#[0-9a-fA-F]{6};\\s*\\n\\s*${name}:\\s*color-mix\\(`)
    assert.match(css, flat, `${name} is preceded by its flat equivalent`)
  }
})

runTest('the bar, the tiles and the title carry the design language, not grey utilities', () => {
  const header = sidebar.slice(sidebar.indexOf('data-bos-mobile-header'), sidebar.indexOf('{!inline ? ('))
  assert.match(header, /bos-nav-chrome bos-nav-topbar fixed left-0 right-0 z-50/,
    'the top bar is a chrome surface')
  assert.doesNotMatch(header, /border-b border-gray-200 bg-white/, 'and no longer a grey-on-white box')
  assert.match(header, /<SectionTitleMenu/, 'the bar title is the section title component')
  assert.match(read('components/navigation/SectionTitleMenu.tsx'), /bos-nav-title min-w-0 [^"]*text-sm font-semibold/,
    'the title uses the display face')
  assert.match(css, /\.bos-nav-title \{[\s\S]*?font-family: var\(--nav-display-font\)/)
  assert.match(css, /body\.lang-km \.bos-nav-chrome \{[\s\S]*?--nav-display-font: var\(--ui-khmer-font-family/,
    'Khmer falls back to the Khmer stack, never a Latin serif')
  assert.match(sidebar, /bos-nav-tile relative flex min-h-16/, 'tiles are chrome surfaces')
  assert.doesNotMatch(sidebar, /expanded \? 'bg-blue-50 text-blue-600 dark:bg-blue-900\/30 dark:text-blue-400' : 'bg-gray-50 dark:bg-gray-800'/,
    'the old blue-on-grey tile states are gone')
  assert.match(sidebar, /\$\{expanded \? 'is-open' : ''\}/, 'the unfolded tile is a state, styled once in CSS')
  // The account control at the bar's right end. It renders in pages mode too
  // (it sits outside the `inline ?` branch), so while it stayed a blue pill the
  // merged bar read charcoal-and-gold everywhere except its own right end.
  assert.doesNotMatch(header, /bg-blue-50\/90|dark:bg-blue-900\/30/,
    'the account control is not a blue pill any more')
  assert.doesNotMatch(header, /bg-blue-100|dark:bg-blue-900\/40|text-blue-600 dark:text-blue-400/,
    'nor is its face, nor the initials inside it -- in the bar or in the panel it opens')
  assert.match(header, /className="bos-nav-avatar flex h-11 w-11/, 'it is a chrome surface')
  assert.match(header, /bos-nav-avatar-face[\s\S]*?<AccountAvatarImage/,
    'the mobile bar face uses the chrome class and shared saved-photo renderer')
  const profile = sidebar.slice(sidebar.indexOf('const renderAccountProfile ='), sidebar.indexOf('const accountActionToneClass ='))
  assert.match(profile, /bos-nav-avatar-face[\s\S]*?<AccountAvatarImage/,
    'the shared account-menu face uses the same chrome and saved-photo renderer')
  assert.equal((sidebar.match(/\{renderAccountProfile\(\)\}/g) || []).length, 2,
    'desktop and mobile account menus both render the shared profile identity')
  assert.match(css, /\.bos-nav-avatar \{[\s\S]*?background-color: var\(--nav-accent-soft\);[\s\S]*?color: var\(--nav-accent-strong\)/,
    'ground and ink come from the chrome tokens, like .bos-nav-back')
  assert.match(css, /\.bos-nav-avatar-face \{[\s\S]*?background-color: var\(--nav-surface\)/,
    "and the face is the bar's surface, so the pill still reads as a ring around it")
})

runTest('compact density and touch targets survive the restyle', () => {
  assert.match(sidebar, /bos-nav-section flex min-h-16 min-w-0 flex-col items-center justify-center gap-1\.5 break-words rounded-lg px-2 py-2\.5 text-center text-\[13px\]/,
    'section tiles are compact, vertically composed, and comfortably above 44px')
  assert.match(sidebar, /bos-nav-tile relative flex min-h-16 min-w-0 flex-col items-center justify-center gap-1\.5 rounded-xl px-2 py-3 text-\[13px\]/,
    'tiles are 13px and comfortably above the touch minimum')
  assert.match(css, /--nav-row-h: 32px/, 'the compact row height is declared')
  assert.match(css, /\.bos-nav-section \{[\s\S]*?min-height: max\(44px, var\(--nav-row-h\)\)/,
    'and can never drop a touch target below 44px')
  // No horizontal overflow at 375: everything in the layer wraps.
  assert.match(sidebar, /grid grid-cols-2 gap-2 px-3 pb-4 pt-3/)
  assert.match(sidebar, /col-span-2 grid min-w-0 grid-cols-2/)
  assert.doesNotMatch(sidebar.slice(sidebar.indexOf(LAYER_ANCHOR)), /overflow-x-auto|whitespace-nowrap/,
    'the layer must not scroll sideways at 375')
})

runTest('large screens keep the merged single row -- the earlier rule is not regressed', () => {
  assert.match(sidebar, /<aside className={`sticky top-0 hidden h-full w-\[calc\(220px\+env\(safe-area-inset-left\)\)\]/, 'the desktop rail is unchanged')
  assert.match(sidebar, /md:hidden/, 'the mobile chrome stays mobile-only')
  const header = sidebar.slice(sidebar.indexOf('data-bos-mobile-header'), sidebar.indexOf('{!inline ? ('))
  assert.ok(header.includes('md:hidden'), 'the top bar never appears at md+')
  const layer = sidebar.slice(sidebar.indexOf(LAYER_ANCHOR), sidebar.indexOf('{profileOpen ? ('))
  assert.ok(layer.includes('md:hidden'), 'nor does the layer')
  assert.doesNotMatch(app, /<header[^>]*className="[^"]*h-14/, 'App.tsx still has no standalone desktop top bar')
})

// ----------------------------------------------- HUB CHIP ROW (parity) -----
//
// The second layer of the same two-layer navigation: the chips a hub renders
// in its own body. Large screens show it INSTEAD of the compact top bar (the
// "merge into one row" rule), and compact "sections" mode shows it too -- so
// it has to carry the same language as the bar, on every hub.

/** Every page that renders the shared row, enumerated so a new hub cannot
 *  quietly opt out of the chrome. Products is handled separately below: it
 *  renders its own copy of the same row. */
const HUB_PAGES: Array<[string, string]> = [
  ['SalesHubPage', 'components/sales/SalesHubPage.tsx'],
  ['BranchesHubPage', 'components/branches/BranchesHubPage.tsx'],
  ['Contacts', 'components/contacts/Contacts.tsx'],
  ['PromotionsPage', 'components/promotions/PromotionsPage.tsx'],
  ['ReviewLogsPage', 'components/review/ReviewLogsPage.tsx'],
  ['SettingsHubPage', 'components/utils-settings/SettingsHubPage.tsx'],
]

const hubNav = read('components/shared/HubSectionNav.tsx')
const mainCss = read('styles/main.css')
const products = read('components/products/Products.tsx')

runTest('every hub reaches the chip row through the one shared component', () => {
  for (const [label, rel] of HUB_PAGES) {
    assert.match(read(rel), /<HubSectionNav/, `${label} renders the shared row`)
  }
  // Two call sites of one row is the standing exception, and both are the shared ChipRail (kit/ChipRail.tsx):
  // the chips, the scrolling and the selected state come from one rule set, not a fork.
  assert.match(products, /<ChipRail label=\{tr\('product_sections', 'Product sections'\)\} oneLine className="hub-section-pills chip-rail-tall">/,
    'the Products copy is the same row')
  assert.match(hubNav, /<ChipRail label=\{[^\n]*\} oneLine className="hub-section-pills chip-rail-tall">/,
    'so is the shared one')
})

runTest('the chip row wears the chrome, not grey-on-white with a per-hub hue', () => {
  for (const [label, source] of [['HubSectionNav', hubNav], ['Products', products]] as Array<[string, string]>) {
    // Negative controls -- exactly what each row shipped.
    assert.doesNotMatch(source, /hub-section-pills[^"'`]*bg-gray-100/, `${label}: the grey well is gone`)
    assert.doesNotMatch(source, /hub-section-pill[^"'`]*text-gray-500/, `${label}: the grey resting ink is gone`)
    assert.doesNotMatch(source, /hub-section-pill[^"'`]*bg-white/, `${label}: the white active chip is gone`)
    // The state is carried by aria-pressed alone, which the stylesheet reads,
    // so the accessible state and the visible state cannot come apart.
    assert.match(source, /<RailChip\s+selected=\{isActive\}|<RailChip selected=\{isActive\}/, `${label}: state is announced (RailChip renders aria-pressed from it)`)
  }
  assert.doesNotMatch(hubNav, /section\.tone/, 'the per-hub active ink is gone from the row')
  assert.doesNotMatch(hubNav, /tone\?: string/, 'and from HubSectionDef')
  for (const [label, rel] of HUB_PAGES) {
    const source = read(rel)
    assert.doesNotMatch(source, /icon: [^,\n]+, tone:/, `${label} no longer hands the row a tone`)
    // A hue handed in as a whole forked ROW is the same defect wearing a
    // different prop name: Review passed `desktopNavigation`, HubSectionNav
    // returned it verbatim at md+ and the shared row below never rendered --
    // so on every large screen Review kept bg-gray-100 / bg-white / blue,
    // teal, rose while the other five hubs wore the chrome.
    assert.doesNotMatch(code(source), /desktopNavigation/, `${label} does not fork its own desktop row`)
    assert.doesNotMatch(code(source), /activeColor/, `${label} carries no per-chip active hue`)
  }
  assert.doesNotMatch(code(hubNav), /desktopNavigation/, 'the escape hatch is gone from the shared component')
  assert.doesNotMatch(code(hubNav), /if \(!isCompact && desktopNavigation\)/,
    'and with it the early return that shipped a host row instead of the chrome')
  assert.doesNotMatch(code(hubNav), /useIsCompactViewport|isCompact/,
    'the viewport hook went with the escape hatch it existed for')
  // One early return for "this hub shows no chip row", one path that draws
  // it. The shipped file had a THIRD: an `if (!layered)` wrapper whose
  // condition the early return above it had already decided, and a second
  // `return <>{content}</>` behind it that no input could reach.
  assert.equal((code(hubNav).match(/return <>\{content\}<\/>/g) || []).length, 1,
    'exactly one content-only return -- the unreachable twin is gone')
  assert.doesNotMatch(code(hubNav), /if \(!layered\)/,
    'and the branch that guarded it, whose condition was already decided')
  // The escape hatch existed for one row-wide behaviour -- sideways scrolling
  // for Review's long "Deleted sales (old system)" label. The shared row wraps
  // instead (the standing "no horizontal overflow at 375" rule), so there is
  // nothing left to preserve; the case below re-asserts it never scrolls.
  assert.match(mainCss, /\.chip-rail-item\[aria-pressed='true'\],\s*\.chip-rail-item\[aria-selected='true'\] \{[\s\S]*?box-shadow: inset 0 -2px 0 0 var\(--chip-open-rule/,
    'the open chip carries the gold underline')
  assert.match(css, /\.hub-section-rule \{[\s\S]*?border-bottom: 2px solid var\(--nav-line\)/,
    'and the rule under the row is the chrome line, not gray-200')
  assert.doesNotMatch(hubNav, /border-b-2 border-gray-200/, 'that grey rule is gone from the source')
})

runTest('the chip row is legible in both themes, resting and open', () => {
  const light = css.slice(css.indexOf('.bos-nav-chrome {'), css.indexOf(':root.dark .bos-nav-chrome'))
  const dark = css.slice(css.indexOf(':root.dark .bos-nav-chrome'), css.indexOf('body.lang-km .bos-nav-chrome'))
  for (const [name, block] of [['light', light], ['dark', dark]] as Array<[string, string]>) {
    // Dark's ink-2 is a `var(--dm-*)` ref; its documented fallback is what a
    // theme-less render shows, so measure that.
    const well = token(block, 'nav-panel')
    const chip = token(block, 'nav-chip-open')
    const resting = name === 'light' ? token(block, 'nav-ink-2') : '#d4d4d4'
    const open = token(block, 'nav-accent-strong')
    assert.ok(contrast(resting, well) >= 5.5, `${name}: resting chip ink on the well (${contrast(resting, well).toFixed(2)}:1)`)
    assert.ok(contrast(open, chip) >= 4.5, `${name}: open chip ink on its ground (${contrast(open, chip).toFixed(2)}:1)`)
    // Open vs resting is a real step, not a tint: a different ink AND a
    // ground that lifts the chip off the well it sits in.
    assert.notEqual(open, resting, `${name}: the open chip's ink differs`)
    // The lift has to be REAL in both themes. --nav-surface used for both gave
    // dark a 1.07:1 step -- a state you cannot see -- which is why the open
    // chip's ground is its own token rather than the bar's.
    assert.ok(contrast(chip, well) >= 1.15, `${name}: the open chip's ground lifts off the well (${contrast(chip, well).toFixed(3)}:1)`)
    assert.match(mainCss, /\.chip-rail-item\[aria-pressed='true'\],\s*\.chip-rail-item\[aria-selected='true'\] \{[\s\S]*?background-color: var\(--chip-open-ground/,
      'the open chip paints its own ground token')
  }
  // The shared chip re-declares the chrome palette (main.css cannot read --nav-*, which only exists under
  // .bos-nav-chrome), so the two declarations are held to ONE palette: a drift in either is a red here.
  const chipLight = mainCss.slice(mainCss.indexOf(':where(.chip-rail) {'), mainCss.indexOf('.dark .chip-rail {'))
  const chipDark = mainCss.slice(mainCss.indexOf('.dark .chip-rail {'), mainCss.indexOf('.chip-rail::-webkit-scrollbar'))
  for (const [name, navBlock, chipBlock] of [['light', light, chipLight], ['dark', dark, chipDark]] as Array<[string, string, string]>) {
    assert.equal(token(chipBlock, 'chip-ground'), token(navBlock, 'nav-panel'), `${name}: a resting chip is the old well's tint`)
    assert.equal(token(chipBlock, 'chip-open-ground'), token(navBlock, 'nav-chip-open'), `${name}: the open chip's ground`)
    assert.equal(token(chipBlock, 'chip-open-ink'), token(navBlock, 'nav-accent-strong'), `${name}: the open chip's ink`)
    assert.equal(token(chipBlock, 'chip-open-line'), token(navBlock, 'nav-accent-line'), `${name}: the open chip's border`)
  }
  assert.equal(token(chipLight, 'chip-ink'), token(light, 'nav-ink-2'), 'light: resting ink')
})

runTest('the chip row stays compact and touch-safe on every screen it appears on', () => {
  // R1 (2 Nov 2026): the row is the shared ChipRail -- one chip height for every row of choices (36px, 40px on
  // touch; it was 44px here and 40px / 36px on the date presets), 12px type, one row scrolling inside its own box.
  // Owner choice (5 Oct 2026) stands: the page never gains a horizontal scrollbar, and Khmer keeps a >=1.6
  // leading inside the clipped scroller.
  for (const [label, source] of [['HubSectionNav', hubNav], ['Products', products]] as Array<[string, string]>) {
    assert.match(source, /<ChipRail [^\n]*className="hub-section-pills chip-rail-tall">/, `${label}: the shared one-row scroller`)
    assert.doesNotMatch(source, /hub-section-pill inline-flex|text-\[13px\] font-semibold|md:h-8 md:min-h-0/, `${label}: no private chip geometry left`)
  }
  assert.match(mainCss, /--chip-rail-h:\s*2\.25rem/)
  assert.match(mainCss, /@media \(pointer: coarse\)\s*\{\s*:where\(\.chip-rail\)\s*\{\s*--chip-rail-h:\s*2\.5rem/, 'a 40px target on touch')
  assert.match(mainCss, /\.chip-rail-item \{[^}]*min-height:\s*var\(--chip-rail-h[^}]*white-space:\s*nowrap/, 'chips keep their width, never wrap')
  assert.match(mainCss, /body\.lang-km \.chip-rail-item\s*\{\s*line-height:\s*var\(--km-line-height/, 'Khmer-safe leading inside the clipped scroller')
})

runTest('mobile page titles scroll locally rather than losing their ending', () => {
  const title = read('components/navigation/SectionTitleMenu.tsx')
  assert.match(title, /bos-nav-title[^"\n]*overflow-x-auto[^"\n]*whitespace-nowrap/)
  assert.doesNotMatch(title, /bos-nav-title[^"\n]*truncate/)
  assert.match(title, /bos-nav-title[^"\n]*\[scrollbar-width:none\]/)
})

runTest('the header always paints above the open page menu, and the sheet never grows under it', () => {
  // Owner report (phone, Sep 16 2026): the avatar/account button is covered
  // when the page menu is open. #mobile-nav-layer is a later DOM sibling of
  // <header>, not a child, so equal z-index let it paint over the header.
  const headerSlice = sidebar.slice(sidebar.indexOf('data-bos-mobile-header'), sidebar.indexOf('{!inline ? ('))
  const headerZ = Number(headerSlice.match(/\bz-(\d+)\b/)?.[1])
  const layerBlock = sidebar.slice(sidebar.indexOf('id="mobile-nav-layer"') - 40, sidebar.indexOf('id="mobile-nav-layer"') + 900)
  const layerZ = Number(layerBlock.match(/\bz-(\d+)\b/)?.[1])
  assert.ok(Number.isFinite(headerZ) && Number.isFinite(layerZ), 'both z-indexes parsed')
  assert.ok(headerZ > layerZ, `header z-${headerZ} must paint above the nav layer z-${layerZ}`)
  // Bottom nav (z-40) and its scrim (z-30) keep their own order -- only the
  // header-vs-layer relationship changed.
  assert.match(sidebar, /<nav className="safe-area-inset-bottom fixed bottom-0 left-0 right-0 z-40/)
  assert.match(sidebar, /fixed inset-0 z-30 bg-black\/40 md:hidden" onClick=\{\(\) => setMoreOpen\(false\)\}/)
  // Sections mode (the bottom sheet, `inline` false) used to have no top
  // bound at all -- only `bottom` + a flat 70vh cap -- so on a short
  // viewport it could still reach up and under the header. It now carries
  // an explicit maxHeight derived from the same header-bottom measurement
  // pages mode uses for `top`.
  assert.match(layerBlock, /maxHeight: `min\(calc\(70 \* var\(--app-vh\)\), calc\(100dvh - \$\{navLayerTop\}\)\)`/,
    'the sheet is capped at the header\'s bottom edge, not just a flat 70vh')
})

const harness = await createHarness()
try {
  const app = {
    page: 'products', language: 'en', user: { id: 42, name: 'Synthetic owner', role_name: 'Owner', avatar_path: '/uploads/owner.png', updated_at: 'photo-1' },
    settings: { language: 'en' }, t: (key: string) => ({ account: 'Account', profile: 'Profile', no_role: 'No role' } as Record<string, string>)[key] || key,
    navigateTo: () => {}, logout: () => {}, notify: () => {}, hasPermission: () => false, getPermissionTier: () => 'none', can: () => false, canAccessPage: () => false,
  }
  ;(window as unknown as { api: unknown }).api = { getSyncServerUrl: () => 'http://127.0.0.1:4173', debugLog: () => {} }
  const surface = await harness.mount({ component: 'components/navigation/Sidebar.tsx', props: { showQuickPreferences: false }, app, doubles: {} })
  const descendants = (node: MemoryNode): MemoryNode[] => [node, ...node.childNodes.flatMap(descendants)]
  const hasFaceClass = (node: MemoryNode) => String(propsOf(node).className || '').split(' ').includes('bos-nav-avatar-face')
  await surface.click(surface.button('Account'))
  const faces = surface.findAll(hasFaceClass)
  const profiles = surface.findAll(node => propsOf(node)['data-bos-profile-action'] === 'true')
  const checkFaces = (observed: MemoryNode[]) => {
    assert.equal(profiles.length, 2, 'desktop and mobile menu identities render')
    assert.equal(observed.length, 3, 'the header plus both menu faces carry chrome')
    for (const identity of profiles) {
      const face = descendants(identity).find(hasFaceClass)
      assert.ok(face && observed.includes(face), 'each menu has its own visible chrome face')
      assert.ok(descendants(face).some(node => node.tagName === 'IMG' && propsOf(node).alt === app.user.name), 'menu face shows the current owner photo')
    }
    const barFace = observed.find(face => !profiles.some(identity => descendants(identity).includes(face)))
    assert.ok(barFace && descendants(barFace).some(node => node.tagName === 'IMG' && propsOf(node).alt === app.user.name), 'header face shows the same current owner photo')
  }
  runTest('mounted header and both shared account-menu faces retain chrome and the current photo', () => {
    checkFaces(faces)
    assert.throws(() => checkFaces(faces.filter(face => profiles.some(identity => descendants(identity).includes(face)))), 'a missing header face must fail')
    const menuFace = descendants(profiles[0]).find(hasFaceClass)
    assert.throws(() => checkFaces(faces.filter(face => face !== menuFace)), 'a missing menu face must fail independently')
  })
  await surface.unmount()
} catch (error) {
  failed += 1
  console.error('FAIL mounted avatar chrome', error)
} finally {
  await harness.close()
}
if (failed > 0) process.exitCode = 1
