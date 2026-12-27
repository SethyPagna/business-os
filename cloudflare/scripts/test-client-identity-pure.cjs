#!/usr/bin/env node
// Which shop is this deployment? src/lib/clientIdentity.ts turns optional
// wrangler [vars] into the one identity object; documentIdentity.ts writes it
// into the app document and documentRoutes.ts says which requests get one.
//
// The contract: every var unset is the neutral FlexOS (never a shop), one var
// unset is neutral for that value only, the first shop's vars give exactly the
// strings the code held before, and a hostile var reaches no HTML, URL or GLOB.
//
// Run (from cloudflare/): node scripts/test-client-identity-pure.cjs
'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const { wranglerVars } = require('./harness/wrangler_vars.cjs')

const libDir = path.join(__dirname, '..', 'src', 'lib')
const loaded = new Map()
function load(name) {
  if (loaded.has(name)) return loaded.get(name)
  const file = path.join(libDir, `${name}.ts`)
  const module = { exports: {} }
  loaded.set(name, module.exports)
  new Function('exports', 'require', 'module', ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText)(module.exports, (specifier) => load(specifier.replace('./', '')), module)
  return module.exports
}

const id = load('clientIdentity')
const doc = load('documentIdentity')
const routes = load('documentRoutes')

let checks = 0
const check = (label, fn) => { fn(); checks += 1; process.stdout.write('  ok  ' + label + '\n') }

const NEUTRAL_ICONS = {
  favicon: '/admin-favicon-v1.ico',
  icon192: '/icon-192.png',
  icon512: '/icon-512.png',
  maskable192: '/icon-192-maskable-v2.png',
  maskable512: '/icon-512-maskable-v2.png',
  appleTouch: '/admin-apple-touch-icon-v1.png',
}
const NEUTRAL = {
  shopName: 'FlexOS',
  shopNameKm: 'FlexOS',
  shopAlias: '',
  shopNames: 'FlexOS',
  shopCategory: '',
  shopDescription: 'Browse FlexOS products and contact the store.',
  adminTitle: 'FlexOS Admin',
  adminShortName: 'FlexOS Admin',
  adminDescription: 'Till, stock and sales for FlexOS staff',
  organizationName: 'FlexOS',
  membershipPrefix: 'M-',
  staffHost: '',
  publicHost: '',
  shopIcons: NEUTRAL_ICONS,
}
// Frozen from the code before this change (index.html, adminDocumentIdentity.ts,
// the two manifests); the Khmer spelling, alias and prefix are the settings the
// October release used.
const FIRST_SHOP = {
  shopName: 'Leang Cosmetics',
  shopNameKm: 'លាង កូស្មេធីក',
  shopAlias: 'Leang Beauty',
  shopNames: 'Leang Cosmetics/Leang Beauty',
  shopCategory: 'beauty',
  shopDescription: 'Browse Leang Cosmetics products and contact the store.',
  adminTitle: 'Leang Cosmetics Admin',
  adminShortName: 'Leang Admin',
  adminDescription: 'Till, stock and sales for Leang Cosmetics staff',
  organizationName: 'LeangBeauty',
  membershipPrefix: 'LC-',
  staffHost: 'admin.leangbeauty.com',
  publicHost: 'leangbeauty.com',
  shopIcons: {
    favicon: '/leang-cosmetics-favicon-v2.ico',
    icon192: '/leang-cosmetics-icon-192-v2.png',
    icon512: '/leang-cosmetics-icon-512-v2.png',
    maskable192: '/leang-cosmetics-icon-192-maskable-v2.png',
    maskable512: '/leang-cosmetics-icon-512-maskable-v2.png',
    appleTouch: '/leang-cosmetics-apple-touch-icon-v2.png',
  },
}
const FIRST_SHOP_WORDS = /leang|លាង|LC-0/i
const NAME_VARS = ['SHOP_NAME', 'SHOP_NAME_KM', 'SHOP_ALIAS', 'SHOP_CATEGORY', 'SHOP_ICON_PREFIX', 'ADMIN_SHORT_NAME', 'MEMBERSHIP_PREFIX', 'ORGANIZATION_NAME']
  .map((name) => `BUSINESS_OS_${name}`)

check('with no setting at all the identity is the neutral FlexOS', () => {
  assert.deepStrictEqual(id.resolveClientIdentity({}), NEUTRAL)
  assert.deepStrictEqual(id.NEUTRAL_CLIENT_IDENTITY, NEUTRAL)
})

check('blank, spaces-only and null settings count as unset', () => {
  for (const blank of ['', '   ', '\t\n', null, undefined]) {
    assert.deepStrictEqual(id.resolveClientIdentity(Object.fromEntries(NAME_VARS.map((name) => [name, blank]))), NEUTRAL, JSON.stringify(blank))
  }
})

for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
  check(`${file}'s settings give exactly the first shop's words and icons`, () => {
    assert.deepStrictEqual(id.resolveClientIdentity(wranglerVars(file)), FIRST_SHOP)
  })
}

check('one setting missing is neutral for that one only, never the first shop\'s', () => {
  const full = wranglerVars('wrangler.toml')
  for (const name of NAME_VARS) {
    const identity = id.resolveClientIdentity({ ...full, [name]: undefined })
    const changed = Object.keys(FIRST_SHOP).filter((key) => JSON.stringify(identity[key]) !== JSON.stringify(FIRST_SHOP[key]))
    assert.ok(changed.length > 0, `${name} changes nothing`)
    for (const key of changed) assert.doesNotMatch(JSON.stringify(identity[key]).replace(/Leang (Beauty|Admin)|Leang Cosmetics/g, ''), FIRST_SHOP_WORDS, `${name}: ${key}`)
    if (name === 'BUSINESS_OS_SHOP_NAME') assert.strictEqual(identity.shopName, 'FlexOS')
    if (name === 'BUSINESS_OS_SHOP_ICON_PREFIX') assert.deepStrictEqual(identity.shopIcons, NEUTRAL_ICONS)
    if (name === 'BUSINESS_OS_MEMBERSHIP_PREFIX') assert.strictEqual(identity.membershipPrefix, 'M-')
    if (name === 'BUSINESS_OS_ADMIN_SHORT_NAME') assert.strictEqual(identity.adminShortName, FIRST_SHOP.adminTitle)
  }
})

check('a malformed icon or membership prefix, or staff address, falls back', () => {
  for (const bad of ['//evil.test/x-', 'https://evil.test/', '../x-', '/a"b', 'icons/']) {
    assert.deepStrictEqual(id.resolveClientIdentity({ BUSINESS_OS_SHOP_ICON_PREFIX: bad }).shopIcons, NEUTRAL_ICONS, bad)
  }
  for (const bad of ['*-', 'A?-', '[a]-', 'TOOLONGX-', 'AB']) assert.strictEqual(id.membershipPrefixFrom(bad), 'M-', bad)
  assert.strictEqual(id.staffHostFrom('https://shop.test', 'https://shop.test'), '')
  assert.strictEqual(id.staffHostFrom('https://www.shop.test', 'https://shop.test'), '')
  assert.strictEqual(id.staffHostFrom('javascript:alert(1)', ''), '')
})

check('the two manifests of the first shop are what public/ shipped before', () => {
  const icons = (a, b, c, d) => [
    { src: a, sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: b, sizes: '192x192', type: 'image/png', purpose: 'maskable' },
    { src: c, sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: d, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ]
  const identity = id.resolveClientIdentity(wranglerVars('wrangler.toml'))
  assert.deepStrictEqual(id.MANIFEST_ROUTES['/manifest.json'](identity), {
    name: 'Leang Cosmetics Admin', short_name: 'Leang Admin', description: 'Till, stock and sales for Leang Cosmetics staff',
    id: '/', start_url: '/', scope: '/', display: 'standalone', background_color: '#f4f1ea', theme_color: '#fffdf8',
    icons: icons('/icon-192.png', '/icon-192-maskable-v2.png', '/icon-512.png', '/icon-512-maskable-v2.png'),
  })
  assert.deepStrictEqual(id.MANIFEST_ROUTES['/portal-manifest.json'](identity), {
    name: 'Leang Cosmetics', short_name: 'Leang Cosmetics', description: 'Browse Leang Cosmetics products and contact the store.',
    id: '/', start_url: '/', scope: '/', display: 'standalone', background_color: '#ffffff', theme_color: '#ffffff',
    icons: icons('/leang-cosmetics-icon-192-v2.png', '/leang-cosmetics-icon-192-maskable-v2.png', '/leang-cosmetics-icon-512-v2.png', '/leang-cosmetics-icon-512-maskable-v2.png'),
  })
  for (const manifest of Object.values(id.MANIFEST_ROUTES)) assert.doesNotMatch(JSON.stringify(manifest(id.NEUTRAL_CLIENT_IDENTITY)), FIRST_SHOP_WORDS)
})

function stub(attributes = {}) {
  return {
    writes: [],
    getAttribute(name) { return attributes[name] ?? null },
    setAttribute(name, value) { this.writes.push([name, value]) },
    setInnerContent(content, options) { this.writes.push(['inner', content, options]) },
  }
}
function written(rules) {
  return rules.map((rule) => {
    const element = stub({ sizes: null })
    rule.element(element)
    return [rule.selector, element.writes]
  })
}
const rulesFor = (identity, hostname, shopOrigin = 'https://shop.test') => doc.documentRewrites({ identity, hostname, shopOrigin })

check('a neutral deployment writes nothing of the first shop on either host', () => {
  for (const hostname of ['shop.test', 'admin.shop.test']) {
    assert.doesNotMatch(JSON.stringify(written(rulesFor(id.NEUTRAL_CLIENT_IDENTITY, hostname))), FIRST_SHOP_WORDS, hostname)
  }
})

check('admin.* and loopback get the staff head, every other host the shop head', () => {
  const identity = id.resolveClientIdentity(wranglerVars('wrangler.toml'))
  const title = (hostname) => written(rulesFor(identity, hostname)).find(([selector]) => selector === 'title')[1][0][1]
  for (const host of ['admin.leangbeauty.com', 'localhost', '127.0.0.1', '[::1]']) assert.strictEqual(title(host), 'Leang Cosmetics Admin', host)
  for (const host of ['leangbeauty.com', 'www.leangbeauty.com', 'notadmin.leangbeauty.com']) assert.strictEqual(title(host), 'Leang Cosmetics', host)
})

check('an ampersand in a name stays an ampersand in an attribute', () => {
  const identity = id.resolveClientIdentity({ BUSINESS_OS_SHOP_NAME: 'A &lt; B' })
  const site = written(rulesFor(identity, 'shop.test')).find(([selector]) => selector === 'meta[property="og:site_name"]')[1][0]
  assert.deepStrictEqual(site, ['content', 'A &amp;lt; B'])
})

check('the identity tag\'s content holds no <, > or &, so the quote is all the attribute escapes', () => {
  const name = '"><script>alert(1)</script> &amp; ហាង ' + 'N'.repeat(200)
  const json = id.clientIdentityJson(id.resolveClientIdentity({ BUSINESS_OS_SHOP_NAME: name }))
  assert.doesNotMatch(json, /[<>&]/)
  assert.strictEqual(JSON.parse(json).shopName, name)
})

check('a public address that is not http(s) is never written as the canonical one', () => {
  const request = 'https://shop.test/x'
  for (const bad of ['', undefined, 'javascript:alert(1)', 'data:text/html,x', 'not a url']) assert.strictEqual(doc.shopOriginFrom(bad, request), 'https://shop.test', String(bad))
  assert.strictEqual(doc.shopOriginFrom('https://leangbeauty.com/path?x', request), 'https://leangbeauty.com')
})

check('only a successful GET of HTML is rewritten', () => {
  const base = { method: 'GET', accept: 'text/html', contentType: 'text/html; charset=utf-8', ok: true }
  assert.strictEqual(doc.shouldRewriteAppDocument(base), true)
  for (const accept of ['*/*', undefined]) assert.strictEqual(doc.shouldRewriteAppDocument({ ...base, accept }), true)
  for (const change of [{ method: 'HEAD' }, { method: 'POST' }, { ok: false }, { contentType: 'application/json' }, { accept: 'application/json' }]) {
    assert.strictEqual(doc.shouldRewriteAppDocument({ ...base, ...change }), false, JSON.stringify(change))
  }
})

check('an unmatched address gets the page for a page request only', () => {
  const page = (path, extra = {}) => routes.isAppPageRequest({ method: 'GET', path, ...extra })
  const navigate = { fetchMode: 'navigate', accept: 'text/html' }
  for (const p of ['/nothing', '/privacy', '/a/b/c', '/.git/config']) assert.strictEqual(page(p, navigate), true, 'navigation ' + p)
  for (const p of ['/nothing', '/a/b']) assert.strictEqual(page(p, { accept: '*/*' }), true, 'link preview ' + p)
  // A name with a file ending is never a page, however it is asked for.
  for (const p of ['/missing.png', '/missing.js', '/.env', '/wp-login.php', '/favicon2.ico', '/x.php/', '/pos.html', '/admin/.env']) {
    assert.strictEqual(routes.isMissingFileRequest(p), true, p)
    for (const extra of [navigate, { accept: '*/*' }]) assert.strictEqual(page(p, extra), false, 'file ' + p)
  }
  for (const p of ['/index.html', '/', '/pos', '/api/x.php', '/assets/a.js', '/uploads/a.png', '/.git/config']) assert.strictEqual(routes.isMissingFileRequest(p), false, p)
  for (const mode of ['cors', 'no-cors', 'same-origin']) assert.strictEqual(page('/nothing', { fetchMode: mode, accept: '*/*' }), false, mode)
  for (const p of ['/api/x', '/api', '/uploads/a', '/assets/x', '/health', '/ws', '/sitemap.xml', '/robots.txt']) assert.strictEqual(page(p, navigate), false, 'reserved ' + p)
  assert.strictEqual(page('/nothing', { accept: 'application/json' }), false)
  assert.strictEqual(routes.isAppPageRequest({ method: 'POST', path: '/nothing', ...navigate }), false)
  assert.strictEqual(page('/healthy-skin', navigate), true, 'a reserved word is a whole segment')
})

process.stdout.write(`\nclient identity: ${checks} checks passed\n`)
