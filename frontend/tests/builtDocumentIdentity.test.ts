// What only a real build can show about the app document. The Worker's answers
// are tested without one (cloudflare/scripts/test-client-identity-document-native.cjs).
// A release runs this after `npm run build`. Without a build it checks nothing,
// and says so.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { firstShopVars, identityContentOf, secondShopVars, servedDocument, startScriptChanges } from './firstShopIdentity.ts'

const dist = new URL('../dist/', import.meta.url)
const read = (path: URL): string => fs.readFileSync(path, 'utf8').replace(/\r\n/g, '\n')

if (!fs.existsSync(new URL('index.html', dist))) {
  console.log('NOTHING CHECKED: there is no frontend/dist/index.html. Run `npm run build`, then this test.')
  process.exit(0)
}

const built = read(new URL('index.html', dist))
const committed = read(new URL('../index.html', import.meta.url))
const FIRST_SHOP = /leang|លាង|LC-0/i
const inlineScripts = (html: string) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, body]) => body)

// The build keeps the identity tag, as committed (an older build has none).
assert.equal([...built.matchAll(/<meta name="business-os-identity"/g)].length, 1, 'the built document carries one identity tag')
assert.equal(identityContentOf(built), identityContentOf(committed), 'frontend/dist is older than frontend/index.html')

// The start script is one text for every shop: the page policy may name it by its fingerprint.
const scripts = inlineScripts(built)
assert.ok(scripts.some((body) => body.includes('setInitialBusinessOsRoute') && body.includes('business-os-identity')), 'the start script reads the identity tag')
const SHOPS = [['leangbeauty.com', firstShopVars, 'Leang Cosmetics'], ['admin.leangbeauty.com', firstShopVars, 'Leang Cosmetics Admin'], ['mart.example', secondShopVars, 'Made Up Mart'], ['shop.example', {}, 'FlexOS']] as const
for (const [hostname, vars, title] of SHOPS) {
  const served = servedDocument(built, hostname, vars)
  assert.ok(served.includes(`<title>${title}</title>`), `${hostname}: the built document takes the title`)
  assert.deepEqual(inlineScripts(served), scripts, `${hostname}: a served script differs from the built one`)
  assert.deepEqual(startScriptChanges(served, hostname), [], `${hostname}: the built start script changes a served value`)
}
assert.notDeepEqual(startScriptChanges(built, 'admin.leangbeauty.com'), [], 'the check sees a change when there is one')

// The page policy: where it names fingerprints, every inline script is among them.
const headers = read(new URL('_headers', dist))
const fingerprints = [...headers.matchAll(/'(sha256-[A-Za-z0-9+/=]+)'/g)].map(([, value]) => value)
if (fingerprints.length) {
  for (const body of scripts) assert.ok(fingerprints.includes(`sha256-${createHash('sha256').update(body).digest('base64')}`), 'an inline script has no fingerprint in the page policy')
} else console.log('  the page policy names no script fingerprint: nothing to match')

// Nothing a visitor gets before the app's scripts run names the first shop, and
// neither does the service worker.
for (const file of ['index.html', '_headers', 'manifest.json', 'portal-manifest.json', 'sw.js', 'theme-bootstrap.js', 'runtime-noise-guard.js', 'business-os-precache.json']) {
  assert.doesNotMatch(read(new URL(file, dist)), FIRST_SHOP, `dist/${file} names the first shop`)
}
// The app's own built scripts still hold words of the first shop (storefront,
// sign-in, install band, language packs). Not checked here; counted.
const assets = new URL('assets/', dist)
const naming = fs.readdirSync(assets).filter((file) => file.endsWith('.js') && FIRST_SHOP.test(read(new URL(file, assets))))
console.log(`  not checked: ${naming.length} built scripts still hold words of the first shop: ${naming.map((file) => file.replace(/-[\w-]{8}\.js$/, '')).join(', ')}`)

console.log('PASS built document identity')
