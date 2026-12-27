#!/usr/bin/env node
// G4: the admin host must never serve the storefront's install identity, and no
// document may name a shop the deployment is not.
//
// One built index.html serves every deployment and both hosts and names no
// shop. src/index.ts streams each app document through HTMLRewriter with the
// rules in src/lib/documentIdentity.ts: the staff identity on a staff host, the
// shop's everywhere else, both from the deployment's wrangler [vars]. iOS "Add
// to Home Screen" can read the RAW HTML, so the in-page script alone is not
// enough.
//
// HTMLRewriter does not exist outside workerd (test-client-identity-document-
// native.cjs runs it there), so these checks run the REAL rule handlers on a
// stub element and pin the wiring the rewrite depends on: run_worker_first in
// both wrangler configs, src/index.ts and frontend/public/_headers.
'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { load } = require('./test-request-body-guard-pure.cjs')
const { wranglerVars, wranglerStringArray, wranglerString, readConfig } = require('./harness/wrangler_vars.cjs')

const CF = path.join(__dirname, '..')
const REPO = path.join(CF, '..')
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

const clientIdentity = load('lib/clientIdentity.ts')
const hostGate = load('lib/publicHostGate.ts')
const documentRoutes = load('lib/documentRoutes.ts')
const documentIdentity = load('lib/documentIdentity.ts', { './clientIdentity': clientIdentity, './publicHostGate': hostGate, './documentRoutes': documentRoutes })

const workerIndex = read(path.join(CF, 'src', 'index.ts'))
const wrangler = readConfig('wrangler.toml')
const headersFile = read(path.join(REPO, 'frontend', 'public', '_headers'))
const pathRouting = read(path.join(REPO, 'frontend', 'src', 'app', 'pathRouting.ts'))
const serviceWorker = read(path.join(REPO, 'frontend', 'src', 'public-runtime', 'service-worker.ts'))
const indexHtml = read(path.join(REPO, 'frontend', 'index.html'))

const identity = clientIdentity.resolveClientIdentity(wranglerVars('wrangler.toml'))
const staffManifest = clientIdentity.staffManifest(identity)
const shopManifest = clientIdentity.shopManifest(identity)
const rewritesFor = (hostname) => documentIdentity.documentRewrites({ identity, hostname, shopOrigin: 'https://leangbeauty.com' })
const ADMIN_REWRITES = rewritesFor('admin.leangbeauty.com')

let checks = 0
const check = (label, fn) => { fn(); checks += 1; process.stdout.write('  ok  ' + label + '\n') }

// A stand-in for HTMLRewriter's Element: the same three methods the rules use.
function stubElement(attributes = {}) {
  return {
    attributes: { ...attributes },
    innerContent: null,
    // Only what the rule itself wrote.
    writes: [],
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null },
    setAttribute(name, value) { this.attributes[name] = value; this.writes.push(value) },
    setInnerContent(content) { this.innerContent = content; this.writes.push(content) },
  }
}

const ruleFor = (selector) => {
  const rule = ADMIN_REWRITES.find((candidate) => candidate.selector === selector)
  assert.ok(rule, 'no rewrite rule for ' + selector)
  return rule
}
const isShop = (hostname) => {
  const element = stubElement()
  rewritesFor(hostname).find((rule) => rule.selector === 'title').element(element)
  assert.ok(['Leang Cosmetics', 'Leang Cosmetics Admin'].includes(element.innerContent), element.innerContent)
  return element.innerContent === 'Leang Cosmetics'
}

const documentRequest = (overrides) => ({
  method: 'GET',
  accept: 'text/html,application/xhtml+xml',
  contentType: 'text/html; charset=utf-8',
  ok: true,
  ...overrides,
})

// --- the gate: what gets rewritten, and what must never be touched ----------

check('a document navigation is rewritten', () => {
  assert.strictEqual(documentIdentity.shouldRewriteAppDocument(documentRequest({})), true)
})

check('the staff head goes to the API gate\'s staff hosts, the shop head to every other host', () => {
  for (const hostname of ['admin.leangbeauty.com', 'ADMIN.LeangBeauty.com', 'localhost', '127.0.0.1', '[::1]', 'admin.other.example']) {
    assert.strictEqual(isShop(hostname), false, hostname)
    assert.strictEqual(hostGate.isStaffHostname(hostname), true, hostname)
  }
  for (const hostname of ['leangbeauty.com', 'www.leangbeauty.com', 'leangcosmetics.dpdns.org', 'notadmin.leangbeauty.com', '127.0.0.2', '']) {
    assert.strictEqual(isShop(hostname), true, hostname + ' must be served the storefront identity')
  }
})

check('nothing but a document response is rewritten', () => {
  const gate = documentIdentity.shouldRewriteAppDocument
  assert.strictEqual(gate(documentRequest({ contentType: 'application/json' })), false, 'JSON')
  assert.strictEqual(gate(documentRequest({ contentType: 'image/png' })), false, 'an image')
  assert.strictEqual(gate(documentRequest({ contentType: '' })), false, 'no content type')
  assert.strictEqual(gate(documentRequest({ ok: false })), false, 'a 304 or an error')
  assert.strictEqual(gate(documentRequest({ method: 'HEAD' })), false, 'HEAD has no body')
  assert.strictEqual(gate(documentRequest({ method: 'POST' })), false, 'POST is not a navigation')
  assert.strictEqual(gate(documentRequest({ accept: 'application/json' })), false, 'an explicit JSON fetch')
})

check('the service worker precache fetch is still rewritten', () => {
  // precacheAppShell caches '/index.html' with a wildcard Accept. If that were
  // excluded, the OFFLINE shell would carry the neutral identity.
  assert.match(serviceWorker, /new Request\(url, \{ cache: 'reload' \}\)/, 'the precache still asks for the shell with a plain, wildcard-Accept Request')
  // cache.add FOLLOWS redirects and stores the response with its `redirected`
  // flag set, which blanked the app on Sep 17.
  const workerCode = serviceWorker.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')
  assert.doesNotMatch(workerCode, /cache\.add\(/, 'the shipped worker must never use cache.add: it stores redirected responses')
  assert.strictEqual(documentIdentity.shouldRewriteAppDocument(documentRequest({ accept: '*/*' })), true, 'wildcard Accept')
  assert.strictEqual(documentIdentity.shouldRewriteAppDocument(documentRequest({ accept: undefined })), true, 'no Accept header')
})

// --- the rules themselves ---------------------------------------------------

check('the title becomes Leang Cosmetics Admin', () => {
  const element = stubElement()
  ruleFor('title').element(element)
  assert.strictEqual(element.innerContent, 'Leang Cosmetics Admin')
})

check('the Apple home-screen name becomes Leang Admin', () => {
  const element = stubElement({ name: 'apple-mobile-web-app-title', content: 'FlexOS' })
  ruleFor('meta[name="apple-mobile-web-app-title"]').element(element)
  assert.strictEqual(element.attributes.content, 'Leang Admin')
})

check('the description becomes the staff one', () => {
  const element = stubElement({ name: 'description', content: 'Browse FlexOS products and contact the store.' })
  ruleFor('meta[name="description"]').element(element)
  assert.strictEqual(element.attributes.content, 'Till, stock and sales for Leang Cosmetics staff')
})

check('the browser chrome takes the staff top-bar colour', () => {
  const element = stubElement({ name: 'theme-color', content: '#ffffff' })
  ruleFor('meta[name="theme-color"]').element(element)
  assert.strictEqual(element.attributes.content, '#fffdf8')
})

check('the rewritten head names the same app the staff manifest installs', () => {
  const written = (selector) => { const element = stubElement(); ruleFor(selector).element(element); return element.writes[0] }
  assert.strictEqual(written('title'), staffManifest.name)
  assert.strictEqual(written('meta[name="apple-mobile-web-app-title"]'), staffManifest.short_name)
  assert.strictEqual(written('meta[name="description"]'), staffManifest.description)
  assert.strictEqual(written('meta[name="theme-color"]'), staffManifest.theme_color)
})

check('the installed app points at the ADMIN manifest', () => {
  const element = stubElement({ rel: 'manifest', href: '/portal-manifest.json' })
  ruleFor('link[rel="manifest"]').element(element)
  assert.strictEqual(element.attributes.href, '/manifest.json')
})

check('the home-screen icon is the staff BO one', () => {
  const element = stubElement({ rel: 'apple-touch-icon', sizes: '180x180', href: '/leang-cosmetics-apple-touch-icon-v2.png' })
  ruleFor('link[rel="apple-touch-icon"]').element(element)
  assert.strictEqual(element.attributes.href, '/admin-apple-touch-icon-v1.png')
})

check('every favicon size maps to its admin twin', () => {
  const iconRule = ruleFor('link[rel="icon"]')
  for (const [sizes, href, type] of [
    ['192x192', '/icon-192.png', 'image/png'],
    ['512x512', '/icon-512.png', 'image/png'],
    [undefined, '/admin-favicon-v1.ico', 'image/x-icon'],
  ]) {
    const element = stubElement({ rel: 'icon', ...(sizes ? { sizes } : {}), href: '/leang-cosmetics-favicon-v2.ico' })
    iconRule.element(element)
    assert.strictEqual(element.attributes.href, href, sizes || 'unsized')
    assert.strictEqual(element.attributes.type, type, sizes || 'unsized')
  }
  // An unknown size must still land on an admin icon.
  const unknown = stubElement({ rel: 'icon', sizes: '64x64', href: '/leang-cosmetics-icon-192-v2.png' })
  iconRule.element(unknown)
  assert.doesNotMatch(unknown.attributes.href, /leang/i)
})

check('the raw admin HTML and the page bootstrap give the staff app the same icons', () => {
  const brand = /\? \{\s*title: identity\.adminTitle,[\s\S]*?icons: \{ favicon: '([^']+)', icon192: '([^']+)', icon512: '([^']+)', appleTouch: '([^']+)' \}/.exec(indexHtml)
  assert.ok(brand, 'the admin branch of the bootstrap was read, not missed')
  const iconRule = ruleFor('link[rel="icon"]')
  for (const [sizes, bootstrapHref] of [[undefined, brand[1]], ['192x192', brand[2]], ['512x512', brand[3]]]) {
    const element = stubElement({ rel: 'icon', ...(sizes ? { sizes } : {}) })
    iconRule.element(element)
    assert.strictEqual(element.attributes.href, bootstrapHref, (sizes || 'unsized') + ' favicon')
  }
  const appleElement = stubElement({ rel: 'apple-touch-icon' })
  ruleFor('link[rel="apple-touch-icon"]').element(appleElement)
  assert.strictEqual(appleElement.attributes.href, brand[4])
})

check('the admin document never advertises the storefront address', () => {
  const canonical = stubElement({ rel: 'canonical', href: 'https://leangbeauty.com/' })
  ruleFor('link[rel="canonical"]').element(canonical)
  assert.strictEqual(canonical.attributes.href, '/')

  const ogUrl = stubElement({ property: 'og:url', content: 'https://leangbeauty.com/' })
  ruleFor('meta[property="og:url"]').element(ogUrl)
  assert.strictEqual(ogUrl.attributes.content, '/')
})

check('every tag index.html publishes for the storefront has an answer on both hosts', () => {
  const head = indexHtml.split('<script')[0]
  const published = [
    ...[...head.matchAll(/<meta property="(og:[a-z_]+)"/g)].map((match) => 'meta[property="' + match[1] + '"]'),
    ...(head.includes('<link rel="canonical"') ? ['link[rel="canonical"]'] : []),
  ]
  assert.ok(published.length >= 6, 'the static head was read, not missed')
  for (const host of ['admin.leangbeauty.com', 'leangbeauty.com']) {
    const rewritten = new Set(rewritesFor(host).map((rule) => rule.selector))
    for (const selector of published) {
      // og:type is 'website' on both hosts.
      if (selector === 'meta[property="og:type"]') continue
      assert.ok(rewritten.has(selector), selector + ' keeps the neutral value on ' + host)
    }
  }
})

check('no staff rule leaves a storefront value behind', () => {
  const storefrontValues = new Set([shopManifest.name, shopManifest.short_name, shopManifest.description, shopManifest.theme_color])
  for (const rule of ADMIN_REWRITES) {
    // The identity tag and the loading screen name the shop for both hosts.
    if (rule.selector.includes('business-os-identity') || rule.selector.includes('business-os-initial-title')) continue
    const element = stubElement({ href: '/leang-cosmetics-icon-512-v2.png', content: shopManifest.name, sizes: '192x192' })
    rule.element(element)
    assert.ok(element.writes.length > 0, rule.selector + ' wrote nothing at all')
    for (const value of element.writes) {
      assert.ok(!storefrontValues.has(value), rule.selector + ' still writes the storefront value ' + value)
      assert.doesNotMatch(value, /leang-cosmetics-|portal-manifest|leangbeauty\.com/i, rule.selector + ' still points at a storefront file or address')
    }
  }
})

const bootstrapSource = /\(function setInitialBusinessOsRoute\(\)[\s\S]*?\}\(\)\)/.exec(indexHtml)?.[0]

check('every identity tag the page bootstrap swaps is also rewritten', () => {
  assert.ok(bootstrapSource, 'the index.html bootstrap was read')
  const swapped = new Set([...bootstrapSource.matchAll(/(?:querySelector(?:All)?|setHeadAttribute)\('([^']+)'/g)].map((match) => match[1]))
  assert.ok(swapped.has('link[rel="manifest"]') && swapped.has('meta[name="theme-color"]'), 'the bootstrap selectors were read, not missed')
  if (/document\.title = /.test(bootstrapSource)) swapped.add('title')
  const rewritten = new Set(ADMIN_REWRITES.map((rule) => rule.selector))
  for (const selector of swapped) {
    assert.ok(rewritten.has(selector), selector + ' is swapped in the page but never rewritten in the raw admin HTML')
  }
})

check('the admin host serves the locked viewport the page sets, and the storefront keeps the zoomable one', () => {
  const staticViewport = /<meta name="viewport" content="([^"]*)"/.exec(indexHtml)
  assert.ok(staticViewport, 'the static head carries a viewport')
  assert.doesNotMatch(staticViewport[1], /user-scalable=no|maximum-scale/, 'the storefront viewport stays zoomable')
  const pageSwap = /adminViewport\.setAttribute\('content', '([^']+)'\)/.exec(indexHtml)
  assert.ok(pageSwap, 'the page bootstrap locks the viewport on admin routes')
  const element = stubElement({ content: staticViewport[1] })
  ruleFor('meta[name="viewport"]').element(element)
  assert.deepStrictEqual(element.writes, [pageSwap[1]], 'the rule writes exactly the value the page sets')
  assert.match(pageSwap[1], /maximum-scale=1/)
  assert.match(pageSwap[1], /user-scalable=no/)
  assert.ok(!rewritesFor('leangbeauty.com').some((rule) => rule.selector === 'meta[name="viewport"]'), 'the storefront viewport is not rewritten')
})

check('no rule touches a script, and the identity tag stands before the start script', () => {
  for (const host of ['admin.leangbeauty.com', 'leangbeauty.com']) {
    for (const rule of rewritesFor(host)) assert.doesNotMatch(rule.selector, /(^|[\s>+~,])script\b/, rule.selector)
  }
  const tag = indexHtml.indexOf('<meta name="business-os-identity" content="')
  assert.ok(tag > 0 && tag < indexHtml.indexOf('setInitialBusinessOsRoute'), 'the start script reads a tag that is already parsed')
})

// --- how the handler runs it ------------------------------------------------

check('the document is streamed, never buffered', () => {
  // Free plan: 10 ms CPU per invocation.
  const handler = workerIndex.slice(
    workerIndex.indexOf('async function serveAppDocument'),
    workerIndex.indexOf('// GET and HEAD:'),
  )
  assert.ok(handler.length > 200, 'the handler was found, not an empty slice')
  assert.match(handler, /new HTMLRewriter\(\)/, 'HTMLRewriter streams the rewrite')
  assert.match(handler, /rewriter\.transform\(new Response\(response\.body/, 'the body is piped, not read')
  assert.doesNotMatch(handler, /response\.text\(\)|response\.arrayBuffer\(\)|response\.json\(\)/, 'the body must never be buffered')
  assert.doesNotMatch(handler, /c\.env\.DB|c\.env\.CACHE|env\.DB|env\.CACHE|getDb\(/, 'no D1 or KV on a document request')
  assert.match(handler, /if \(!shouldRewrite\) return response/, 'everything else falls through untouched')
})

check('the rewritten body cannot carry a stale Content-Length', () => {
  assert.match(workerIndex, /headers\.delete\('content-length'\)/)
})

check('the static-asset binding the handler reads is declared', () => {
  assert.match(wrangler, /\nbinding = "STATIC_ASSETS"/, 'wrangler.toml binds the built frontend as STATIC_ASSETS')
  assert.match(workerIndex, /STATIC_ASSETS\?: Fetcher/, 'Env declares the binding')
  assert.match(workerIndex, /const assets = c\.env\.STATIC_ASSETS/, 'the document handler reads it')
  assert.match(workerIndex, /app\.on\(\['GET', 'HEAD'\], route, serveAppDocument\)/, 'GET and HEAD are both served')
})

// --- the wiring the rewrite depends on --------------------------------------

const MANIFEST_ROUTES = Object.keys(clientIdentity.MANIFEST_ROUTES)

check('every document and manifest route is routed to the Worker by both configs', () => {
  for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
    const routed = new Set(wranglerStringArray('run_worker_first', file))
    for (const route of [...documentRoutes.APP_DOCUMENT_ROUTES, ...MANIFEST_ROUTES]) {
      assert.ok(routed.has(route), file + ' run_worker_first is missing ' + route + ', so the asset layer would answer it unrewritten')
    }
  }
})

check('no route is sent to the Worker without a handler', () => {
  const handled = new Set([...documentRoutes.APP_DOCUMENT_ROUTES, ...MANIFEST_ROUTES, '/api/*', '/uploads/*', '/health', '/ws', '/robots.txt', '/sitemap.xml', '/assets/*'])
  for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
    for (const route of wranglerStringArray('run_worker_first', file)) {
      assert.ok(handled.has(route), file + ': ' + route + ' reaches the Worker but nothing handles it; that 404s a whole page')
    }
  }
  assert.match(workerIndex, /for \(const \[route, manifest\] of Object\.entries\(MANIFEST_ROUTES\)\)/, 'the manifests have a handler')
})

check('an address that is no file reaches the Worker too, above the D1 middleware', () => {
  for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
    assert.strictEqual(wranglerString('not_found_handling', file), 'none', file + ' must not answer unknown addresses with the neutral file')
  }
  const catchAll = workerIndex.indexOf("app.on(['GET', 'HEAD'], '*'")
  const dbMiddleware = workerIndex.indexOf('await ensureCoreDataInvariantsForRequest(c.env)')
  assert.ok(catchAll > 0 && dbMiddleware > catchAll, 'the catch-all is registered before the seeding middleware')
  assert.match(workerIndex.slice(catchAll, catchAll + 400), /isAppPageRequest\([\s\S]*page \? serveAppDocument\(c\) : next\(\)/)
})

check('every admin route this Worker serves is a staff host', () => {
  const routes = wrangler.slice(wrangler.indexOf('routes = ['), wrangler.indexOf('\n]', wrangler.indexOf('routes = [')))
  const patterns = [...routes.matchAll(/pattern = "([^"]+)"/g)].map((m) => m[1])
  assert.ok(patterns.length >= 2, 'the route table was read, not missed')
  assert.ok(patterns.includes('admin.leangbeauty.com'), 'the admin route was read')
  for (const pattern of patterns) {
    const hostname = pattern.split('/')[0].toLowerCase()
    assert.strictEqual(hostGate.isStaffHostname(hostname), hostname.startsWith('admin.'), hostname)
  }
})

check('the SPA segments match the frontend admin route table', () => {
  const table = pathRouting.slice(
    pathRouting.indexOf('ADMIN_ROUTE_PAGE_BY_SEGMENT = new Map'),
    pathRouting.indexOf('const ADMIN_AUTH_ROUTE_SEGMENTS'),
  )
  const frontendSegments = [...table.matchAll(/\['([a-z0-9-]+)',\s*'[a-z_]+'\]/g)].map((m) => m[1])
  assert.ok(frontendSegments.length > 20, 'the frontend route table was read, not missed')
  const auth = /ADMIN_AUTH_ROUTE_SEGMENTS = new Set<string>\(\[([^\]]*)\]/.exec(pathRouting)
  const authSegments = [...auth[1].matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1])
  const covered = new Set(documentRoutes.ADMIN_DOCUMENT_SEGMENTS)
  for (const segment of [...frontendSegments, ...authSegments]) {
    assert.ok(covered.has(segment), 'admin route /' + segment + ' serves index.html but is not rewritten on the admin host')
  }
})

check('the document cache rule still matches _headers', () => {
  const rule = /\n\/index\.html\n\s+Cache-Control: ([^\n]+)/.exec(headersFile)
  assert.ok(rule, '_headers still declares a cache rule for /index.html')
  assert.match(
    workerIndex,
    new RegExp("APP_DOCUMENT_CACHE_CONTROL = '" + rule[1].trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "'"),
    'the Worker must serve the document with the same Cache-Control as _headers',
  )
  assert.ok(rule[1].includes('must-revalidate'), 'the document must still revalidate')
})

process.stdout.write('\nadmin-host document rewrite: ' + checks + ' checks passed\n')
