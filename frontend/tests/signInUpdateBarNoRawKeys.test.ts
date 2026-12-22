import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

// Before a visitor signs in only the small built-in English pack is loaded
// (AppContext's CORE_ENGLISH_PACK); the full English and Khmer packs arrive a
// moment later. t() answers with the key itself when no pack has the text, and
// a key is truthy, so `t(key) || 'English'` never fell back: the sign-in
// screen and the update bar showed `app_update_ready`, `restart_now` and
// `password`. This renders both screens with no pack and with each pack and
// fails on any visible text or accessible name that is a raw key.

const require = createRequire(import.meta.url)
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server') as { renderToStaticMarkup: (node: unknown) => string }
const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const readSrc = (rel: string): string => fs.readFileSync(path.join(srcRoot, rel), 'utf8').replace(/\r\n/g, '\n')

type Translate = (key: string) => string
type Pack = Record<string, string>

const cache = new Map<string, Record<string, unknown>>()
const iconStub = () => null
let activeApp: Record<string, unknown> = {}

function loadFile(file: string): Record<string, unknown> {
  const hit = cache.get(file)
  if (hit) return hit
  const exports: Record<string, unknown> = {}
  cache.set(file, exports)
  const source = fs.readFileSync(file, 'utf8')
  const code = transformSync(source, { loader: file.endsWith('.tsx') ? 'tsx' : 'ts', format: 'cjs', jsx: 'automatic' }).code
  const mod = { exports }
  const resolve = (id: string): unknown => {
    if (id.startsWith('lucide-react')) return { default: iconStub, __esModule: true }
    if (!id.startsWith('.')) return require(id)
    let target = path.resolve(path.dirname(file), id)
    if (path.basename(id) === 'AppContext.tsx') return { useApp: () => activeApp, __esModule: true }
    if (target.endsWith('.json')) return JSON.parse(fs.readFileSync(target, 'utf8'))
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      target = ['.tsx', '.ts', '/index.tsx', '/index.ts'].map((ext) => target + ext).find((candidate) => fs.existsSync(candidate)) || target
    }
    return loadFile(target)
  }
  new Function('require', 'module', 'exports', code)(resolve, mod, exports)
  cache.set(file, mod.exports)
  return mod.exports as Record<string, unknown>
}

function flatten(tree: unknown, into: Pack = {}): Pack {
  for (const [key, value] of Object.entries((tree || {}) as Record<string, unknown>)) {
    if (typeof value === 'string') into[key] = value
    else if (value && typeof value === 'object' && !Array.isArray(value)) flatten(value, into)
  }
  return into
}

const contextSource = readSrc('AppContext.tsx')
const coreMatch = /const CORE_ENGLISH_PACK: TranslationPack = (\{[\s\S]*?\n\})/.exec(contextSource)
assert.ok(coreMatch, 'AppContext.tsx must still declare CORE_ENGLISH_PACK')
const CORE: Pack = new Function(`return (${transformSync(`(${coreMatch![1]})`, { loader: 'ts' }).code.trim().replace(/;$/, '')})`)()
const EN: Pack = flatten(JSON.parse(readSrc('lang/en.json')))
const KM: Pack = flatten(JSON.parse(readSrc('lang/km.json')))
const { isBrokenLocalizedString } = loadFile(path.join(srcRoot, 'app/AppContextCore.tsx')) as { isBrokenLocalizedString: (v: unknown) => boolean }

// Same lookup order as the t() in AppContext.tsx.
function makeT(language: string, loaded: Record<string, Pack>): Translate {
  return (key) => {
    const localized = loaded[language]?.[key]
    if (localized !== undefined && localized !== null && !isBrokenLocalizedString(localized)) return localized
    const english = loaded.en?.[key]
    if (english !== undefined && english !== null && !isBrokenLocalizedString(english)) return english
    return key
  }
}

const scenarios: Array<{ name: string; t: Translate }> = [
  { name: 'English, no full pack yet', t: makeT('en', { en: CORE }) },
  { name: 'Khmer chosen, Khmer pack not arrived', t: makeT('km', { en: CORE }) },
  { name: 'English pack loaded', t: makeT('en', { en: EN }) },
  { name: 'Khmer pack loaded', t: makeT('km', { en: CORE, km: KM }) },
]

const KEY_SHAPE = /^[a-z0-9]+(_[a-z0-9]+)+$/
const packKeys = new Set([...Object.keys(EN), ...Object.keys(KM)])

function visibleStrings(html: string): string[] {
  const out: string[] = []
  for (const match of html.matchAll(/(?:aria-label|title|placeholder|alt|aria-description)="([^"]*)"/g)) out.push(match[1])
  for (const match of html.matchAll(/(?:^|>)([^<>]+)(?=<|$)/g)) out.push(match[1])
  return out.map((text) => text.replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').trim()).filter(Boolean)
}

function rawKeys(html: string): string[] {
  return visibleStrings(html).filter((text) => KEY_SHAPE.test(text) || packKeys.has(text))
}

const Login = loadFile(path.join(srcRoot, 'components/auth/Login.tsx')).default as () => unknown
const AppUpdateBanner = loadFile(path.join(srcRoot, 'components/shared/AppUpdateBanner.tsx')).default as (props: { update: object | null; onDismiss: () => void }) => unknown

function renderSignIn(t: Translate): string {
  activeApp = { t, settings: {}, login: async () => ({}), persistAuthenticatedUser: async () => ({}) }
  const target = globalThis as Record<string, unknown>
  const before = target.window
  target.window = {
    api: {},
    location: { href: 'http://localhost/', search: '', hash: '', pathname: '/', origin: 'http://localhost' },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  try {
    return renderToStaticMarkup(React.createElement(Login))
  } finally {
    if (before === undefined) delete target.window
    else target.window = before
  }
}
function renderBar(t: Translate): string {
  activeApp = { t }
  return renderToStaticMarkup(React.createElement(AppUpdateBanner, { update: { reason: 'new build' }, onDismiss: () => {} }))
}

// Positive control: the detector must see a raw key when one is there.
assert.deepEqual(rawKeys('<span>restart_now</span>'), ['restart_now'], 'detector sees a snake_case key')
assert.deepEqual(rawKeys('<label><span>password</span></label>'), ['password'], 'detector sees a one-word pack key')
assert.deepEqual(rawKeys('<button aria-label="app_update_ready">x</button>'), ['app_update_ready'], 'detector sees a key in an accessible name')
assert.deepEqual(rawKeys('<span>Password</span>'), [], 'a real word is not a key')

for (const { name, t } of scenarios) {
  const bar = renderBar(t)
  assert.ok(visibleStrings(bar).length >= 3, `${name}: the update bar rendered its text`)
  assert.deepEqual(rawKeys(bar), [], `${name}: the update bar shows a raw key`)
  const signIn = renderSignIn(t)
  assert.ok(visibleStrings(signIn).length >= 5, `${name}: the sign-in screen rendered its text`)
  assert.deepEqual(rawKeys(signIn), [], `${name}: the sign-in screen shows a raw key`)
}

// Real words, not just "no key": English before any pack, Khmer once it lands.
const noPack = scenarios[1].t
assert.match(renderBar(noPack), /A new version is ready\./, 'no pack: the bar reads in English')
assert.match(renderBar(noPack), />Restart now</, 'no pack: the button reads in English')
assert.match(renderSignIn(noPack), /<span>Password<\/span>/, 'no pack: the password label reads in English')
const khmerBar = renderBar(scenarios[3].t)
assert.ok(khmerBar.includes(KM.app_update_ready) && khmerBar.includes(KM.restart_now), 'Khmer pack: the bar reads in Khmer')
assert.ok(renderSignIn(scenarios[3].t).includes(`<span>${KM.password}</span>`), 'Khmer pack: the password label reads in Khmer')

// Every built-in word the bar and the sign-in screen use is the same English as the full pack.
for (const key of ['app_update_ready', 'restart_now', 'restarting_app', 'dismiss_notification', 'save_or_discard_before_update', 'password']) {
  assert.equal(CORE[key], EN[key], `CORE_ENGLISH_PACK.${key} matches en.json`)
}

// The sign-in button's loading state is internal to Login, so the test renders the same
// expression Login uses (found in its source) for each pack state and checks one ellipsis.
const loginSource = readSrc('components/auth/Login.tsx')
const loadingExpression = /<span>\{(loadingWithEllipsis\(tr\('loading', 'Loading'\)\))\}<\/span>/.exec(loginSource)?.[1]
assert.ok(loadingExpression, 'Login renders its loading text through loadingWithEllipsis')
const { loadingWithEllipsis } = loadFile(path.join(srcRoot, 'utils/loadingText.ts')) as { loadingWithEllipsis: (text: string) => string }
const loadingStates: Array<{ name: string; t: Translate; expected: string }> = [
  { name: 'no pack (built-in English)', t: scenarios[1].t, expected: 'Loading...' },
  { name: 'English pack', t: scenarios[2].t, expected: 'Loading...' },
  { name: 'Khmer pack', t: scenarios[3].t, expected: `${KM.loading.replace(/\.+$/, '')}...` },
]
for (const { name, t, expected } of loadingStates) {
  const tr = (key: string, fallback: string) => { const value = t(key); return value === key ? fallback : value }
  const text = new Function('loadingWithEllipsis', 'tr', `return ${loadingExpression}`)(loadingWithEllipsis, tr) as string
  assert.equal(text, expected, `${name}: the sign-in loading text`)
  assert.ok(!text.includes('......'), `${name}: the sign-in loading text has no doubled ellipsis`)
  assert.equal(text.match(/\.{3}/g)?.length, 1, `${name}: exactly one ellipsis`)
}
assert.ok(KM.loading.endsWith('...') && EN.loading.endsWith('...'), 'the pack values keep their own ellipsis (other screens print them as they are)')

console.log('signInUpdateBarNoRawKeys.test.ts passed')
