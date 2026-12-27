// P3-L3 item E: robots.txt / sitemap.xml split by host, and the storefront's
// link-preview tags.
//
// One Worker serves the public shop (leangbeauty.com) and the internal admin
// app (admin.leangbeauty.com). The shop should be findable and preview well
// when its link is shared; the admin app must never be indexed or previewed
// as the shop. This runs the REAL lib/publicSeo.ts and the REAL document
// rewrite rules, and pins the wiring that makes them reachable: both paths in
// run_worker_first of BOTH wrangler configs (else the asset layer answers them
// itself), handlers above the D1 middleware, and the raw index.html carrying
// every Open Graph tag the Worker fills for a preview crawler.
//
// Run (from cloudflare/): node scripts/test-public-seo-pure.cjs
'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { load } = require('./test-request-body-guard-pure.cjs')
const { wranglerVars } = require('./harness/wrangler_vars.cjs')

const CF = path.join(__dirname, '..')
const REPO = path.join(CF, '..')
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

// The real host rule: the split is only as good as it is.
const hostGate = load('lib/publicHostGate.ts')
const clientIdentity = load('lib/clientIdentity.ts')
const documentRoutes = load('lib/documentRoutes.ts')
const documentIdentity = load('lib/documentIdentity.ts', { './clientIdentity': clientIdentity, './publicHostGate': hostGate, './documentRoutes': documentRoutes })
const adminHosts = load('lib/adminDocumentIdentity.ts', { './publicHostGate': hostGate, './documentRoutes': documentRoutes, './documentIdentity': documentIdentity })
const seo = load('lib/publicSeo.ts', { './adminDocumentIdentity': adminHosts })
const vars = wranglerVars('wrangler.toml')
const identity = clientIdentity.resolveClientIdentity(vars)

// What the Worker writes for the first shop on a host, by selector.
function written(hostname) {
  const values = {}
  const rules = documentIdentity.documentRewrites({ identity, hostname, shopOrigin: documentIdentity.shopOriginFrom(vars.BUSINESS_OS_PUBLIC_URL, `https://${hostname}/`) })
  for (const rule of rules) {
    rule.element({
      getAttribute: () => null,
      setAttribute: (name, value) => { if (name !== 'type') values[rule.selector] = value },
      setInnerContent: (value) => { values[rule.selector] = value },
    })
  }
  return values
}
const workerIndex = read(path.join(CF, 'src', 'index.ts'))
const indexHtml = read(path.join(REPO, 'frontend', 'index.html'))

let checks = 0
const check = (label, fn) => { fn(); checks += 1; process.stdout.write('  ok  ' + label + '\n') }

// leangcosmetics.dpdns.org was retired completely (Sep 26 2026) and is no
// longer routed, so it is in neither list.
const PUBLIC_HOSTS = ['leangbeauty.com', 'www.leangbeauty.com']
const ADMIN_HOSTS = ['admin.leangbeauty.com', 'localhost', '127.0.0.1']

check('the storefront host is indexable and points at its sitemap', () => {
  for (const host of PUBLIC_HOSTS) {
    const origin = 'https://' + host
    const robots = seo.robotsTxt(host, origin)
    assert.match(robots, /^User-agent: \*\n/, host)
    assert.match(robots, /\nDisallow: \/api\/\n/, host + ': the API is not a page')
    assert.doesNotMatch(robots, /Disallow: \/\n/, host + ': the shop itself is not blocked')
    assert.ok(robots.includes('Sitemap: ' + origin + '/sitemap.xml\n'), host + ': sitemap on the same origin')
  }
})

check('every admin host is fully disallowed and has no sitemap', () => {
  for (const host of ADMIN_HOSTS) {
    assert.equal(seo.robotsTxt(host, 'https://' + host), 'User-agent: *\nDisallow: /\n', host)
    assert.equal(seo.sitemapXml(host, 'https://' + host), null, host + ': nothing to index')
  }
})

check('the sitemap is the home page and the three legal pages, on the request origin', () => {
  const xml = seo.sitemapXml('leangbeauty.com', 'https://leangbeauty.com')
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/)
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
  assert.deepEqual(locs, [
    'https://leangbeauty.com/',
    'https://leangbeauty.com/?legal=privacy',
    'https://leangbeauty.com/?legal=terms',
    'https://leangbeauty.com/?legal=cookies',
  ])
  assert.doesNotMatch(xml, /admin|dashboard|pos|login/i, 'no admin route is ever listed')
  // The legal pages really are addressed by that query parameter.
  const legal = read(path.join(REPO, 'frontend', 'src', 'components', 'catalog', 'legal', 'LegalPages.tsx'))
  assert.match(legal, /LEGAL_QUERY_PARAM = 'legal'/)
  const legalKeys = read(path.join(REPO, 'frontend', 'src', 'components', 'catalog', 'legal', 'legalContent.ts'))
  assert.ok(legalKeys.includes("export type LegalPageKey = 'privacy' | 'terms' | 'cookies'"), 'the three slugs the sitemap lists are the legal page keys')
})

check('the handlers are registered above the D1 middleware and never touch the database', () => {
  const start = workerIndex.indexOf("app.on(['GET', 'HEAD'], '/robots.txt'")
  const sitemap = workerIndex.indexOf("app.on(['GET', 'HEAD'], '/sitemap.xml'")
  const dbMiddleware = workerIndex.indexOf('await ensureCoreDataInvariantsForRequest(c.env)')
  assert.ok(start > 0 && sitemap > 0, 'both handlers exist')
  assert.ok(dbMiddleware > 0, 'the seeding middleware exists (a renamed entry must fail here, not pass vacuously)')
  assert.ok(start < dbMiddleware && sitemap < dbMiddleware, 'registered before the seeding middleware')
  const handlers = workerIndex.slice(start, workerIndex.indexOf('\n\n', sitemap))
  assert.doesNotMatch(handlers, /getDb|c\.env\.DB|c\.env\.CACHE/, 'no D1 or KV on a crawler probe')
  assert.match(handlers, /if \(body === null\) return c\.notFound\(\)/, 'the admin sitemap is a 404')
  assert.match(handlers, /application\/xml/, 'the sitemap is served as XML')
})

check('both wrangler configs route the two paths to the Worker', () => {
  for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
    const toml = read(path.join(CF, file))
    const start = toml.indexOf('run_worker_first = [')
    const list = toml.slice(start, toml.indexOf('\n]', start))
    for (const route of ['/robots.txt', '/sitemap.xml']) {
      assert.ok(list.includes('"' + route + '"'), file + ' run_worker_first is missing ' + route)
    }
  }
})

const meta = (property) => 'meta[property="' + property + '"]'

check('the served storefront document carries the link-preview tags', () => {
  // A preview crawler runs no script: the tags are in the file, and the Worker fills them.
  const head = indexHtml.slice(0, indexHtml.indexOf('<script'))
  for (const property of ['og:type', 'og:site_name', 'og:title', 'og:description', 'og:url', 'og:image']) {
    assert.match(head, new RegExp('<meta property="' + property + '" content="[^"]*"'), property + ' is in the static head')
  }
  assert.match(head, /<meta property="og:type" content="website" \/>/)
  assert.match(head, /<meta name="twitter:card" content="summary" \/>/)
  const shop = written('leangbeauty.com')
  const shopManifest = clientIdentity.shopManifest(identity)
  assert.equal(shop[meta('og:site_name')], 'Leang Cosmetics')
  assert.equal(shop[meta('og:title')], 'Leang Cosmetics')
  assert.equal(shop[meta('og:description')], shopManifest.description, 'the preview describes the shop the way its installed app does')
  // Prices can be hidden from the public storefront, so the preview never promises them.
  assert.doesNotMatch(shop[meta('og:description')], /price/i)
  assert.equal(shop[meta('og:image')], 'https://leangbeauty.com/leang-cosmetics-icon-512-v2.png', 'absolute, on the public host')
  assert.ok(fs.existsSync(path.join(REPO, 'frontend', 'public', 'leang-cosmetics-icon-512-v2.png')), 'the preview image ships')
})

check('the document declares its canonical URL on the primary host, so the alias cannot rank on its own', () => {
  assert.match(indexHtml, /<link rel="canonical" href="\/" \/>/, 'the file has a canonical tag to fill')
  // Every alias (www.) serving this document folds into the configured public host.
  for (const host of PUBLIC_HOSTS) {
    const shop = written(host)
    assert.equal(shop['link[rel="canonical"]'], 'https://leangbeauty.com/', host)
    assert.equal(shop[meta('og:url')], 'https://leangbeauty.com/', host)
  }
  assert.ok(seo.sitemapXml('www.leangbeauty.com', 'https://www.leangbeauty.com').includes('https://www.leangbeauty.com/'), 'the alias still answers for its own URLs')
})

check('the admin host rewrites every preview tag away from the storefront', () => {
  const shopManifest = clientIdentity.shopManifest(identity)
  const storefrontValues = new Set([shopManifest.name, shopManifest.short_name, shopManifest.description])
  const staff = written('admin.leangbeauty.com')
  for (const property of ['og:site_name', 'og:title', 'og:description', 'og:image', 'og:url']) {
    const value = staff[meta(property)]
    assert.ok(value, 'no admin rewrite for ' + property)
    assert.ok(!storefrontValues.has(value), property + ' still names the storefront')
    assert.doesNotMatch(value, /leang-cosmetics-|leangbeauty.com/i, property + ' still points at a storefront file or address')
  }
  // A canonical address of the shop's front page would be the same leak.
  assert.equal(staff['link[rel="canonical"]'], '/', 'the admin canonical is its own document, never the storefront')
})

console.log('\ntest-public-seo-pure: ' + checks + ' checks passed')
