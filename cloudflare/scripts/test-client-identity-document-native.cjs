'use strict'
// The REAL Worker (src/index.ts in workerd) and the real asset layer under the
// [assets] settings of each wrangler config. HTMLRewriter and the asset layer
// exist only inside workerd.
//
// - the first shop serves what it served before, on both hosts (literals below)
// - a deployment without settings serves nothing of the first shop, anywhere
// - a hostile name cannot change the document's structure
// - every address that answers with the app document goes through the Worker
//
// No D1, KV or R2 is bound: a document or manifest that read one would fail.
// The assets are a folder of this test's own, made from the committed
// frontend/index.html and frontend/public: no build is read, because a release
// runs the Worker tests before it builds. What only a build can show is in
// frontend/tests/builtDocumentIdentity.test.ts. Run (from cloudflare/):
//   node scripts/test-client-identity-document-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { wranglerVars, wranglerStringArray, wranglerString } = require('./harness/wrangler_vars.cjs')

const root = path.resolve(__dirname, '..')
const frontend = path.join(root, '..', 'frontend')
const MADE_UP = ['assets/made-up-AbCd1234.js', 'assets/made-up-AbCd1234.css']
// Set by main(): the folder the asset layer serves in this run.
let site = ''

function makeSite() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-assets-'))
  fs.cpSync(path.join(frontend, 'public'), folder, { recursive: true })
  fs.copyFileSync(path.join(frontend, 'index.html'), path.join(folder, 'index.html'))
  fs.mkdirSync(path.join(folder, 'assets'), { recursive: true })
  for (const file of MADE_UP) fs.writeFileSync(path.join(folder, file), '/* made up */\n')
  // The build writes this list; its content is not read here.
  fs.writeFileSync(path.join(folder, 'business-os-precache.json'), '[]\n')
  return folder
}

const SHOP = 'leangbeauty.com'
const STAFF = 'admin.leangbeauty.com'
const FIRST_SHOP = /leang|លាង|LC-0/i
const DOCUMENT_CACHE = 'public, max-age=0, must-revalidate'

// The static head of the shop document before this change.
const SHOP_HEAD = {
  title: 'Leang Cosmetics',
  'meta name=description': 'Browse Leang Cosmetics products and contact the store.',
  'meta name=apple-mobile-web-app-title': 'Leang Cosmetics',
  'meta name=theme-color': '#ffffff',
  'meta name=viewport': 'width=device-width, initial-scale=1, viewport-fit=cover',
  'meta property=og:type': 'website',
  'meta property=og:site_name': 'Leang Cosmetics',
  'meta property=og:title': 'Leang Cosmetics',
  'meta property=og:description': 'Browse Leang Cosmetics products and contact the store.',
  'meta property=og:url': 'https://leangbeauty.com/',
  'meta property=og:image': 'https://leangbeauty.com/leang-cosmetics-icon-512-v2.png',
  'link rel=canonical': 'https://leangbeauty.com/',
  'link rel=manifest': '/portal-manifest.json',
  'link rel=icon': '/leang-cosmetics-favicon-v2.ico',
  'link rel=icon 192x192': '/leang-cosmetics-icon-192-v2.png',
  'link rel=icon 512x512': '/leang-cosmetics-icon-512-v2.png',
  'link rel=apple-touch-icon': '/leang-cosmetics-apple-touch-icon-v2.png',
}
// What the admin-host rewrite wrote before this change.
const STAFF_HEAD = {
  title: 'Leang Cosmetics Admin',
  'meta name=description': 'Till, stock and sales for Leang Cosmetics staff',
  'meta name=apple-mobile-web-app-title': 'Leang Admin',
  'meta name=theme-color': '#fffdf8',
  'meta name=viewport': 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover',
  'meta property=og:type': 'website',
  'meta property=og:site_name': 'Leang Cosmetics Admin',
  'meta property=og:title': 'Leang Cosmetics Admin',
  'meta property=og:description': 'Till, stock and sales for Leang Cosmetics staff',
  'meta property=og:url': '/',
  'meta property=og:image': '/icon-512.png',
  'link rel=canonical': '/',
  'link rel=manifest': '/manifest.json',
  'link rel=icon': '/admin-favicon-v1.ico',
  'link rel=icon 192x192': '/icon-192.png',
  'link rel=icon 512x512': '/icon-512.png',
  'link rel=apple-touch-icon': '/admin-apple-touch-icon-v1.png',
}
const icons = (a, b, c, d) => [
  { src: a, sizes: '192x192', type: 'image/png', purpose: 'any' },
  { src: b, sizes: '192x192', type: 'image/png', purpose: 'maskable' },
  { src: c, sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: d, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
]
// public/manifest.json and portal-manifest.json before this change.
const STAFF_MANIFEST = {
  name: 'Leang Cosmetics Admin', short_name: 'Leang Admin', description: 'Till, stock and sales for Leang Cosmetics staff',
  id: '/', start_url: '/', scope: '/', display: 'standalone', background_color: '#f4f1ea', theme_color: '#fffdf8',
  icons: icons('/icon-192.png', '/icon-192-maskable-v2.png', '/icon-512.png', '/icon-512-maskable-v2.png'),
}
const SHOP_MANIFEST = {
  name: 'Leang Cosmetics', short_name: 'Leang Cosmetics', description: 'Browse Leang Cosmetics products and contact the store.',
  id: '/', start_url: '/', scope: '/', display: 'standalone', background_color: '#ffffff', theme_color: '#ffffff',
  icons: icons('/leang-cosmetics-icon-192-v2.png', '/leang-cosmetics-icon-192-maskable-v2.png', '/leang-cosmetics-icon-512-v2.png', '/leang-cosmetics-icon-512-maskable-v2.png'),
}

// A small quote-aware HTML tokenizer: start and end tags with their attributes
// and the text that follows; script, style and title content is raw text.
const RAW_TEXT = new Set(['script', 'style', 'title'])
const decode = (text) => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
function tokenize(html) {
  const tokens = []
  let at = 0
  while ((at = html.indexOf('<', at)) >= 0) {
    if (html.startsWith('<!--', at)) { at = html.indexOf('-->', at) + 3; continue }
    const open = /^<(\/?)([a-zA-Z][\w-]*)/.exec(html.slice(at, at + 64))
    if (!open) { at += 1; continue }
    at += open[0].length
    const attributes = {}
    for (;;) {
      const attribute = /^[\s/]*([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/.exec(html.slice(at, at + 4000))
      if (!attribute) break
      attributes[attribute[1]] = decode(attribute[2] ?? attribute[3] ?? attribute[4] ?? '')
      at += attribute[0].length
    }
    at = html.indexOf('>', at) + 1
    const tag = open[2].toLowerCase()
    const raw = !open[1] && RAW_TEXT.has(tag)
    const end = raw ? html.toLowerCase().indexOf(`</${tag}`, at) : html.indexOf('<', at)
    tokens.push({ tag: open[1] + tag, attributes, text: html.slice(at, end < 0 ? html.length : end) })
    if (raw) at = end
  }
  return tokens
}
const shape = (html) => tokenize(html).map((token) => `${token.tag} ${Object.keys(token.attributes).join(',')}`)

function headOf(html) {
  const values = {}
  for (const { tag, attributes, text } of tokenize(html)) {
    if (tag === 'title') values.title = decode(text)
    if (tag === 'meta' && attributes.name) values[`meta name=${attributes.name}`] = attributes.content
    if (tag === 'meta' && attributes.property) values[`meta property=${attributes.property}`] = attributes.content
    if (tag === 'link') values[`link rel=${attributes.rel}${attributes.sizes && attributes.rel === 'icon' ? ` ${attributes.sizes}` : ''}`] = attributes.href
  }
  return values
}
function identityBlock(html) {
  const tags = tokenize(html).filter((token) => token.tag === 'meta' && token.attributes.name === 'business-os-identity')
  assert.equal(tags.length, 1, 'the document carries one identity tag')
  return JSON.parse(tags[0].attributes.content)
}
const inlineScripts = (html) => tokenize(html).filter((token) => token.tag === 'script' && !token.attributes.src).map((token) => token.text)
// The two names on the loading screen, which CSS shows one of by route.
function shellNames(html) {
  const names = {}
  let inTitle = false
  for (const { tag, attributes, text } of tokenize(html)) {
    if (tag === 'h1') inTitle = attributes.class === 'business-os-initial-title'
    if (tag === '/h1') inTitle = false
    if (inTitle && tag === 'span') names['data-business-os-admin' in attributes ? 'adminTitle' : 'shopName'] = decode(text).trim()
  }
  return names
}

// The real Worker; `transform(file, source)` may plant a fault in the bundle only.
async function bundle(transform) {
  const { build } = require('esbuild')
  const plugins = transform ? [{
    name: 'plant',
    setup: (b) => b.onLoad({ filter: /src[\\/]lib[\\/].*\.ts$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8')
      return { contents: transform(args.path, source), loader: 'ts', resolveDir: path.dirname(args.path) }
    }),
  }] : []
  return (await build({
    entryPoints: [path.join(root, 'src', 'index.ts')], plugins,
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], logLevel: 'error',
  })).outputFiles[0].text
}

const quiet = (vars) => Object.fromEntries(Object.entries(vars).filter(([name]) => name === 'PLAN_TIER' || name.startsWith('BUSINESS_OS_')))

async function boot(script, config, vars, assetOverrides = {}) {
  const { Miniflare, Log, LogLevel } = require('miniflare')
  const patterns = wranglerStringArray('run_worker_first', config)
  assert.ok(wranglerStringArray('compatibility_flags', config).includes('nodejs_compat'), `${config} runs with nodejs_compat`)
  return new Miniflare({
    modules: true, script,
    compatibilityDate: wranglerString('compatibility_date', config),
    compatibilityFlags: wranglerStringArray('compatibility_flags', config),
    assets: {
      directory: site,
      binding: wranglerString('binding', config) && 'STATIC_ASSETS',
      routerConfig: {
        has_user_worker: true,
        static_routing: {
          user_worker: patterns.filter((p) => !p.startsWith('!')),
          asset_worker: patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1)),
        },
      },
      assetConfig: { not_found_handling: wranglerString('not_found_handling', config), ...assetOverrides },
    },
    bindings: quiet(vars),
    outboundService: () => new Response('no network in this test', { status: 599 }),
    log: new Log(LogLevel.ERROR),
  })
}

const NAVIGATE = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'sec-fetch-mode': 'navigate' }
// dispatchFetch writes "cors" over Sec-Fetch-Mode; Miniflare restores the value
// named in MF-Sec-Fetch-Mode. So a request without the header cannot be sent
// from here (test-client-identity-pure.cjs covers that client).
async function get(mf, url, headers = NAVIGATE, method = 'GET') {
  const mode = headers['sec-fetch-mode']
  const response = await mf.dispatchFetch(url, { method, headers: mode ? { ...headers, 'MF-Sec-Fetch-Mode': mode } : headers, redirect: 'manual' })
  return { status: response.status, headers: response.headers, text: await response.text() }
}

// Every page address of the app: each segment the router knows, a deeper path, and a query.
const APP_ROUTES = ['/', '/?legal=privacy', '/index.html', ...wranglerStringArray('run_worker_first', 'wrangler.toml')
  .filter((route) => !/^\/(api|uploads|assets|health|ws|robots\.txt|sitemap\.xml|manifest\.json|portal-manifest\.json|index\.html)(\/|$)/.test(route) && route !== '/')
  .map((route) => route.replace('*', 'deeper/42?x=1'))]

// Every way of asking for the app: the document routes, the file itself, and addresses nothing serves.
const DOCUMENT_PATHS = ['/', '/?legal=privacy', '/?page=products&q=cream', '/index.html', '/products', '/login', '/?settings=integrations', '/pos/open', '/privacy', '/customer-portal', '/no/such/page']
// A name with a file ending that no file has: 404, under a listed route too.
const FILE_PATHS = ['/x.php', '/wp-login.php', '/.env', '/app.js.map', '/index.html/', '/INDEX.HTML', '/pos.html', '/admin/.env', '/pos/shell.php']
const REDIRECTS = ['/index', '/index/', '//index.html', '/%69ndex.html', '/index%2ehtml']

async function assertFirstShop(script, config) {
  const mf = await boot(script, config, wranglerVars(config))
  try {
    for (const route of DOCUMENT_PATHS) {
      for (const [host, expected] of [[SHOP, SHOP_HEAD], [STAFF, STAFF_HEAD]]) {
        const served = await get(mf, `https://${host}${route}`)
        assert.equal(served.status, 200, `${config} ${host}${route}`)
        assert.deepEqual(headOf(served.text), { ...headOf(served.text), ...expected }, `${config} ${host}${route}`)
        assert.deepEqual(shellNames(served.text), { adminTitle: 'Leang Cosmetics Admin', shopName: 'Leang Cosmetics' }, `${host}${route}`)
        assert.equal(served.headers.get('cache-control'), DOCUMENT_CACHE, `${host}${route}`)
        assert.ok(served.headers.get('content-security-policy-report-only'), `${host}${route} keeps the _headers policy`)
      }
    }
    for (const host of [SHOP, STAFF]) {
      for (const route of FILE_PATHS) {
        const served = await get(mf, `https://${host}${route}`)
        assert.deepEqual([served.status, served.text], [404, 'Not found'], `${config} ${host}${route}`)
      }
    }
    for (const redirect of REDIRECTS) {
      const served = await get(mf, `https://${SHOP}${redirect}`)
      assert.ok(served.status >= 300 && served.status < 400, `${redirect} redirects (${served.status}), it never serves the raw file`)
    }
    const identity = identityBlock((await get(mf, `https://${SHOP}/`)).text)
    assert.equal(identity.shopNames, 'Leang Cosmetics/Leang Beauty')
    assert.equal(identity.shopNameKm, 'លាង កូស្មេធីក', 'Khmer survives the rewrite')
    assert.equal(identity.membershipPrefix, 'LC-')
    for (const host of [SHOP, STAFF]) {
      for (const [route, expected] of [['/manifest.json', STAFF_MANIFEST], ['/portal-manifest.json', SHOP_MANIFEST]]) {
        const served = await get(mf, `https://${host}${route}`, { accept: '*/*' })
        assert.deepEqual(JSON.parse(served.text), expected, `${config} ${host}${route}`)
        assert.match(served.headers.get('content-type'), /application\/json/)
        assert.equal(served.headers.get('cache-control'), DOCUMENT_CACHE)
      }
    }
    // What the service worker's install asks for.
    for (const route of ['/', '/index.html']) {
      assert.equal(headOf((await get(mf, `https://${SHOP}${route}`, { accept: '*/*' })).text).title, 'Leang Cosmetics', route)
    }
    const first = await get(mf, `https://${SHOP}/privacy`)
    const again = await get(mf, `https://${SHOP}/privacy`, { ...NAVIGATE, 'if-none-match': first.headers.get('etag') })
    assert.equal(again.status, 304, 'an unchanged document still revalidates')
    for (const route of ['/', '/no/such/page']) {
      const head = await get(mf, `https://${SHOP}${route}`, NAVIGATE, 'HEAD')
      assert.equal(head.status, 200, `HEAD ${route}`)
    }
  } finally {
    await mf.dispose()
  }
}

// A made-up second shop: its own name, no icon set.
const SECOND = { PLAN_TIER: 'free', BUSINESS_OS_SHOP_NAME: 'Made Up Mart', BUSINESS_OS_PUBLIC_URL: 'https://mart.example', BUSINESS_OS_ADMIN_URL: 'https://admin.mart.example' }
const NEUTRAL_ICON_HEAD = {
  'link rel=icon': '/admin-favicon-v1.ico',
  'link rel=icon 192x192': '/icon-192.png',
  'link rel=icon 512x512': '/icon-512.png',
  'link rel=apple-touch-icon': '/admin-apple-touch-icon-v1.png',
}

async function assertSecondShop(script) {
  const mf = await boot(script, 'wrangler.free.toml', SECOND)
  try {
    for (const [host, title, short, canonical] of [['mart.example', 'Made Up Mart', 'Made Up Mart', 'https://mart.example/'], ['admin.mart.example', 'Made Up Mart Admin', 'Made Up Mart Admin', '/']]) {
      for (const route of ['/', '/products', '/mistyped']) {
        const { text } = await get(mf, `https://${host}${route}`)
        const expected = { title, 'meta name=apple-mobile-web-app-title': short, 'meta property=og:title': title, 'link rel=canonical': canonical, ...NEUTRAL_ICON_HEAD }
        assert.deepEqual(headOf(text), { ...headOf(text), ...expected }, `${host}${route}`)
        assert.deepEqual(shellNames(text), { adminTitle: 'Made Up Mart Admin', shopName: 'Made Up Mart' }, `${host}${route}`)
        assert.doesNotMatch(text, FIRST_SHOP, `${host}${route}`)
      }
      for (const [route, name] of [['/manifest.json', 'Made Up Mart Admin'], ['/portal-manifest.json', 'Made Up Mart']]) {
        const manifest = JSON.parse((await get(mf, `https://${host}${route}`)).text)
        assert.deepEqual([manifest.name, manifest.short_name, manifest.id, manifest.start_url, manifest.scope], [name, name, '/', '/', '/'], `${host}${route}`)
        assert.deepEqual(manifest.icons, STAFF_MANIFEST.icons, `${host}${route}`)
      }
    }
  } finally {
    await mf.dispose()
  }
}

// The page policy may name the start script by its text's fingerprint, so no
// shop may be served another one; pictures and manifests come from the shop's own address.
async function assertSameScriptsAndOwnAddresses(script) {
  const built = inlineScripts(fs.readFileSync(path.join(site, 'index.html'), 'utf8').replace(/\r\n/g, '\n'))
  assert.ok(built.some((text) => text.includes('setInitialBusinessOsRoute')), 'the start script was read')
  for (const [vars, hosts] of [[wranglerVars('wrangler.toml'), [SHOP, STAFF]], [SECOND, ['mart.example', 'admin.mart.example']], [{ PLAN_TIER: 'free' }, ['shop.example', 'admin.shop.example']]]) {
    const mf = await boot(script, 'wrangler.toml', vars)
    try {
      for (const host of hosts) {
        const { text } = await get(mf, `https://${host}/`)
        assert.deepEqual(inlineScripts(text).map((s) => s.replace(/\r\n/g, '\n')), built, `${host}: every inline script is the file's own`)
        assert.ok(text.indexOf('name="business-os-identity"') < text.indexOf('setInitialBusinessOsRoute'), `${host}: the identity stands before the start script`)
        const head = headOf(text)
        for (const [key, value] of Object.entries(head)) {
          if (!/^link rel=(icon|apple-touch-icon|manifest)/.test(key)) continue
          assert.match(value, /^\/(?!\/)/, `${host} ${key} is on the shop's own address`)
        }
        assert.match(head['meta property=og:image'], host.startsWith('admin.') ? /^\/(?!\/)/ : new RegExp(`^https://${host}/`), `${host} share picture`)
        for (const route of ['/manifest.json', '/portal-manifest.json']) {
          for (const icon of JSON.parse((await get(mf, `https://${host}${route}`)).text).icons) assert.match(icon.src, /^\/(?!\/)/, `${host}${route}`)
        }
      }
    } finally {
      await mf.dispose()
    }
  }
}

// If the document step fails, the asset layer's answer goes out as it was produced.
async function assertFailureHandsBackTheAsset() {
  const raw = fs.readFileSync(path.join(site, 'index.html'), 'utf8')
  for (const [label, line] of [
    ['before the asset is asked', 'let hash = 0x811c9dc5'],
    ['after the asset answered', "const etag = response.headers.get('etag')"],
  ]) {
    const script = await bundle((file, source) => {
      if (!file.endsWith('documentIdentity.ts')) return source
      const broken = source.replace(line, `throw new Error("broken"); ${line}`)
      assert.notEqual(broken, source, `${label}: the fault was planted`)
      return broken
    })
    const mf = await boot(script, 'wrangler.toml', wranglerVars('wrangler.toml'))
    try {
      for (const route of ['/', '/index.html', '/pos', '/mistyped']) {
        const served = await get(mf, `https://${SHOP}${route}`)
        assert.equal(served.status, 200, `${label} ${route}`)
        assert.equal(served.text, raw, `${label} ${route}: the file, unchanged`)
        assert.match(served.headers.get('etag'), /^(W\/)?"[0-9a-f]+"$/, `${label} ${route}: the file's own ETag`)
      }
    } finally {
      await mf.dispose()
    }
  }
}

// /index.html answers a redirect in the asset layer; the service worker would
// store it and serve a redirected response to a navigation, which is a blank page.
async function assertNoRedirectReachesTheBrowser(script) {
  const mf = await boot(script, 'wrangler.toml', wranglerVars('wrangler.toml'))
  try {
    for (const host of [SHOP, STAFF]) {
      for (const headers of [NAVIGATE, { accept: '*/*' }, { accept: 'application/json' }]) {
        for (const method of ['GET', 'HEAD']) {
          const served = await get(mf, `https://${host}/index.html`, headers, method)
          assert.equal(served.status, 200, `${method} ${host}/index.html`)
          assert.equal(served.headers.get('location'), null)
        }
      }
    }
  } finally {
    await mf.dispose()
  }
}

async function assertOnlyPagesGetTheDocument(script) {
  const mf = await boot(script, 'wrangler.toml', wranglerVars('wrangler.toml'))
  try {
    const cases = [
      [SHOP, '/missing.png', { accept: 'image/png,image/*', 'sec-fetch-mode': 'no-cors' }],
      [SHOP, '/missing.js', { accept: '*/*' }],
      [SHOP, '/nothing', { accept: '*/*', 'sec-fetch-mode': 'cors' }],
      [SHOP, '/wp-login.php', { accept: '*/*' }],
      [SHOP, '/.env', { accept: '*/*' }],
      [SHOP, '/assets/gone-AbCd1234.js', NAVIGATE],
      [SHOP, '/assets/gone-AbCd1234.css', { accept: '*/*' }],
      [SHOP, '/api/products', NAVIGATE],
      [STAFF, '/sitemap.xml', NAVIGATE],
    ]
    for (const [host, route, headers] of cases) {
      const served = await get(mf, `https://${host}${route}`, headers)
      assert.equal(served.status, 404, `${host}${route} is a 404 (${served.status})`)
      assert.doesNotMatch(served.text, /business-os-identity/, `${host}${route} is not the app document`)
      if (route.startsWith('/assets/')) assert.equal(served.headers.get('cache-control'), 'no-store', `${route} is never cached`)
    }
    assert.equal((await get(mf, `https://${SHOP}/nothing`, { accept: 'text/html' }, 'POST')).status, 404, 'POST')
    // Behind the database on the staff host (none is bound here), and never the document.
    assert.doesNotMatch((await get(mf, `https://${STAFF}/api/no-such-route`)).text, /business-os-identity/, 'staff API')
    assert.match((await get(mf, `https://${SHOP}/robots.txt`)).text, /Sitemap: https:\/\/leangbeauty\.com\/sitemap\.xml/)
    assert.equal((await get(mf, `https://${STAFF}/robots.txt`)).text, 'User-agent: *\nDisallow: /\n')
    // Files are still the asset layer's own.
    for (const file of ['/sw.js', '/leang-cosmetics-icon-192-v2.png', '/business-os-precache.json', ...MADE_UP.map((name) => `/${name}`)]) {
      assert.equal((await get(mf, `https://${SHOP}${file}`, { accept: '*/*' })).status, 200, file)
    }
  } finally {
    await mf.dispose()
  }
  // Control: with the old SPA fallback an unknown address never reaches the Worker and shows the neutral file.
  const before = await boot(script, 'wrangler.toml', wranglerVars('wrangler.toml'), { not_found_handling: 'single-page-application' })
  try {
    assert.equal(headOf((await get(before, `https://${SHOP}/privacy`)).text).title, 'FlexOS', 'the fallback setting is what keeps the name on a mistyped address')
  } finally {
    await before.dispose()
  }
}

const shortLived = (value) => value === null || /\bno-store\b|\bmax-age=0\b/.test(value)
const MISSING = [
  '/assets/gone-AbCd1234.js', '/assets/gone-AbCd1234.css', '/assets/', '/missing-icon-192.png', '/favicon-gone.ico',
  '/manifest.webmanifest', '/other-manifest.json', '/missing.js', '/images/missing.svg', '/.env', '/wp-login.php',
]

// No 404 may leave with a long cache (the asset layer gives a missing /assets/
// file the year of /assets/*), and everything the Worker is asked for gets the
// same answer with the old fallback setting, so either setting is safe with this code.
async function assertNoLongLived404AndSameAnswers(script) {
  const answers = async (overrides) => {
    const mf = await boot(script, 'wrangler.toml', wranglerVars('wrangler.toml'), overrides)
    const out = {}
    try {
      for (const host of [SHOP, STAFF]) {
        for (const route of [...MISSING, '/api/no-such-route', ...APP_ROUTES, `/${MADE_UP[0]}`, '/manifest.json', '/portal-manifest.json', '/robots.txt', '/sitemap.xml', '/sw.js']) {
          for (const method of ['GET', 'HEAD']) {
            const served = await get(mf, `https://${host}${route}`, { accept: '*/*' }, method)
            out[`${method} ${host}${route}`] = `${served.status} ${served.headers.get('cache-control')} ${served.text}`
            if (served.status === 404) assert.ok(shortLived(served.headers.get('cache-control')), `${method} ${host}${route}: 404 with ${served.headers.get('cache-control')}`)
            if (MISSING.includes(route) && overrides === undefined) assert.equal(served.status, 404, `${method} ${host}${route}`)
          }
        }
      }
    } finally {
      await mf.dispose()
    }
    return out
  }
  const now = await answers()
  const old = await answers({ not_found_handling: 'single-page-application' })
  for (const [key, value] of Object.entries(now)) {
    // Only an address that is no file and no route reaches the Worker under one setting and not the other.
    const route = key.slice(key.indexOf('/'))
    if (MISSING.includes(route) && !route.startsWith('/assets/')) continue
    assert.equal(old[key], value, key)
  }
}

// Point 4: what a scanner's request costs.
async function measureRefusal(script) {
  const mf = await boot(script, 'wrangler.toml', wranglerVars('wrangler.toml'))
  try {
    const times = []
    let bytes = 0
    for (let i = 0; i < 250; i += 1) {
      const started = process.hrtime.bigint()
      const served = await get(mf, `https://${SHOP}/wp-login.php`, { accept: '*/*' })
      if (i >= 50) times.push(Number(process.hrtime.bigint() - started) / 1e6)
      bytes = Buffer.byteLength(served.text)
      assert.equal(served.status, 404)
    }
    console.log(`  refused request: 404, ${bytes} bytes, ${times.sort((a, b) => a - b)[100].toFixed(2)} ms median round trip, no D1, KV or R2 bound`)
  } finally {
    await mf.dispose()
  }
}

// What a scan costs in Worker requests (Free plan: 100,000 a day for the whole
// shop): the old setting starts no Worker for a made-up address, "none" starts
// it for every one. Only the Worker says "Not found" or names the shop.
async function assertWorkerStartsForMadeUpAddresses(script) {
  const paths = Array.from({ length: 1000 }, (_, i) => `/scan-${i}${['', '.php', '.env', '.map', '.js'][i % 5]}`)
  for (const [setting, expected] of [['none', 1000], ['single-page-application', 0]]) {
    const mf = await boot(script, 'wrangler.toml', wranglerVars('wrangler.toml'), { not_found_handling: setting })
    try {
      let started = 0
      for (const route of paths) {
        const served = await get(mf, `https://${SHOP}${route}`)
        if (served.text === 'Not found' || served.text.includes('<title>Leang Cosmetics</title>')) started += 1
      }
      assert.equal(started, expected, `${setting}: Worker starts per 1,000 made-up addresses`)
    } finally {
      await mf.dispose()
    }
  }
}

async function assertNeutral(script) {
  const mf = await boot(script, 'wrangler.toml', { PLAN_TIER: 'free' })
  try {
    for (const host of ['shop.example', 'admin.shop.example']) {
      for (const route of [...DOCUMENT_PATHS, '/manifest.json', '/portal-manifest.json', '/robots.txt', '/sitemap.xml', '/business-os-precache.json', '/sw.js', '/theme-bootstrap.js', '/runtime-noise-guard.js']) {
        const served = await get(mf, `https://${host}${route}`)
        assert.doesNotMatch(served.text, FIRST_SHOP, `${host}${route} names nothing of the first shop`)
      }
      const served = await get(mf, `https://${host}/`)
      assert.equal(headOf(served.text).title, host.startsWith('admin.') ? 'FlexOS Admin' : 'FlexOS', host)
      assert.deepEqual(shellNames(served.text), { adminTitle: 'FlexOS Admin', shopName: 'FlexOS' })
    }
    assert.equal(headOf((await get(mf, 'https://shop.example/')).text)['link rel=canonical'], 'https://shop.example/')
  } finally {
    await mf.dispose()
  }
  const vars = wranglerVars('wrangler.toml')
  delete vars.BUSINESS_OS_SHOP_ICON_PREFIX
  const noIcons = await boot(script, 'wrangler.toml', vars)
  try {
    const head = headOf((await get(noIcons, `https://${SHOP}/`)).text)
    assert.equal(head.title, 'Leang Cosmetics')
    assert.equal(head['link rel=icon'], '/admin-favicon-v1.ico')
    assert.equal(head['link rel=icon 192x192'], '/icon-192.png')
    assert.equal(head['link rel=apple-touch-icon'], '/admin-apple-touch-icon-v1.png')
    assert.doesNotMatch((await get(noIcons, `https://${SHOP}/portal-manifest.json`)).text, /leang-cosmetics-/)
  } finally {
    await noIcons.dispose()
  }
}

const HOSTILE = [
  'A<B', 'Say "hi"', 'Tom & Co', 'A &lt; B &amp; C', "O'Neil", '</title><script>window.x=1</script>',
  '</script><script>window.x=1</script>', '"><img src=x onerror=window.x=1>', '<!--', 'ហាង​ស្រស់​ស្អាត', 'N'.repeat(200), '{shop} $& $1',
]

async function assertHostileNames(script) {
  const neutral = await boot(script, 'wrangler.toml', { PLAN_TIER: 'free' })
  const shapes = {}
  try {
    for (const host of ['shop.example', 'admin.shop.example']) shapes[host] = shape((await get(neutral, `https://${host}/`)).text)
  } finally {
    await neutral.dispose()
  }
  assert.ok(shapes['shop.example'].length > 30, 'the tokenizer read the document')
  for (const name of [...HOSTILE, '     ']) {
    const shown = name.trim() || 'FlexOS'
    const mf = await boot(script, 'wrangler.toml', { PLAN_TIER: 'free', BUSINESS_OS_SHOP_NAME: name, BUSINESS_OS_SHOP_ALIAS: name, BUSINESS_OS_ADMIN_SHORT_NAME: name })
    try {
      for (const host of ['shop.example', 'admin.shop.example']) {
        const staff = host.startsWith('admin.')
        const { text } = await get(mf, `https://${host}/`)
        const label = `${host} ${name.slice(0, 40)}`
        assert.deepEqual(shape(text), shapes[host], `${label}: no tag or attribute appears or disappears`)
        const head = headOf(text)
        const title = staff ? `${shown} Admin` : shown
        assert.equal(head.title, title, label)
        assert.equal(head['meta property=og:title'], title, label)
        assert.equal(head['meta name=apple-mobile-web-app-title'], staff ? name.trim() || 'FlexOS Admin' : shown, label)
        assert.deepEqual(shellNames(text), { adminTitle: `${shown} Admin`, shopName: shown }, label)
        assert.equal(identityBlock(text).shopName, shown, label)
      }
      assert.equal(JSON.parse((await get(mf, 'https://shop.example/portal-manifest.json')).text).name, shown)
    } finally {
      await mf.dispose()
    }
  }
}

// Point 7: the same document with and without the Worker's rewrite (an Accept
// that asks for no HTML is passed through). Wall time in workerd, so a ceiling.
async function measure(script) {
  const mf = await boot(script, 'wrangler.toml', wranglerVars('wrangler.toml'))
  try {
    const time = async (accept) => {
      const started = process.hrtime.bigint()
      await get(mf, `https://${SHOP}/`, { accept })
      return Number(process.hrtime.bigint() - started) / 1e6
    }
    const median = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)]
    const rewritten = []
    const raw = []
    for (let i = 0; i < 50; i += 1) await time('text/html')
    for (let i = 0; i < 400; i += 1) { rewritten.push(await time('text/html')); raw.push(await time('application/json')) }
    const cost = median(rewritten) - median(raw)
    console.log(`  document request: ${median(raw).toFixed(2)} ms passed through, ${median(rewritten).toFixed(2)} ms rewritten (difference ${cost.toFixed(2)} ms, median of 400)`)
    assert.ok(cost < 3, `the rewrite costs ${cost.toFixed(2)} ms`)
  } finally {
    await mf.dispose()
  }
}

async function main() {
  for (const config of ['wrangler.toml', 'wrangler.free.toml']) assert.equal(wranglerString('not_found_handling', config), 'none', config)

  const script = await bundle()
  assert.doesNotMatch(fs.readFileSync(path.join(site, 'index.html'), 'utf8'), FIRST_SHOP, 'the committed document names no shop')
  // Every part runs, and the failed ones are named together at the end.
  const failures = []
  const part = async (label, run) => {
    try {
      await run()
      console.log(`  ok  ${label}`)
    } catch (error) {
      failures.push(`FAILED ${label}: ${String(error.message).split('\n')[0].slice(0, 300)}`)
    }
  }
  await part('the first shop serves the head, loading titles and manifests it served before, under both configs', async () => {
    for (const config of ['wrangler.toml', 'wrangler.free.toml']) await assertFirstShop(script, config)
  })
  await part('unknown addresses give the named document to a page request and 404 to everything else', () => assertOnlyPagesGetTheDocument(script))
  await part('no 404 carries a long cache, and the Worker answers the same under both fallback settings', () => assertNoLongLived404AndSameAnswers(script))
  await part('a refused request is small and reads no database', () => measureRefusal(script))
  await part('1,000 made-up addresses start the Worker 1,000 times, 0 times under the old setting', () => assertWorkerStartsForMadeUpAddresses(script))
  await part('without settings nothing of the first shop is served; one missing setting is neutral alone', () => assertNeutral(script))
  await part('hostile names change no tag or attribute and are shown as typed', () => assertHostileNames(script))
  await part('a made-up second shop is served its own name, the neutral icons and nothing of the first shop', () => assertSecondShop(script))
  await part('every shop is served the same scripts, and pictures and manifests from its own address', () => assertSameScriptsAndOwnAddresses(script))
  await part('no redirect reaches the browser', () => assertNoRedirectReachesTheBrowser(script))
  await part('a failing document step hands back the asset unchanged', () => assertFailureHandsBackTheAsset())
  await part('the rewrite is cheap', () => measure(script))
  assert.equal(failures.length, 0, failures.join(' | '))
}

async function inOwnFolder() {
  site = makeSite()
  try {
    await main()
  } finally {
    fs.rmSync(site, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

inOwnFolder().then(() => console.log('PASS test-client-identity-document-native')).catch((error) => {
  // One failed part per line, last, where a shortened log still shows it.
  console.error(error.stack)
  for (const line of String(error.message).split(' | ')) console.error(line.slice(0, 390))
  process.exitCode = 1
})
