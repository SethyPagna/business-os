// Public tries counted outside the database (lib/edgeLimit.ts).
//
//   1. A flood of sign-ins or website requests from one network is refused with no database call at all; other networks are not touched.
//   2. A whole shop on one address signs in within one minute, and staff with a session are never counted, even when a stranger on the same address has used up everything.
//   3. A missing or failing limiter admits.
//   4. Every public password or account route of the Worker is on the list, the cookie name is lib/auth.ts's, the bindings are in both Worker settings files.
//   5. Kinds do not touch each other: customers who use up the website or their own sign-in never stop the staff sign-in page or a till's sign-in, and the other way round.
//   6. Two shops of one Cloudflare account that share a limiter number never share a count.
//   7. With a session, no address of the app is counted but those of the sign-in page and of the website; the list of addresses is src/index.ts's own.
//   8. Only the staff's own cookie, on the staff's own host, is a session; a crash report and a HEAD are counted like the rest.
//
// Run: node scripts/test-edge-limit-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')

const ROOT = path.join(__dirname, '..')
const source = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n')
const ENTRY = `export { Hono } from 'hono'
export { publicEdgeLimit, publicTryOf } from './src/lib/edgeLimit'
`

async function load() {
  const plugin = { name: 'db', setup(b) { b.onResolve({ filter: /^\.\/db$/ }, () => ({ path: 'db', namespace: 'stub' })); b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const getDb = (env) => env.DB.compat()', loader: 'js' })) } }
  const out = await build({ stdin: { contents: ENTRY, resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'node', external: ['cloudflare:*'], plugins: [plugin], logLevel: 'error' })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require)
  return mod.exports
}

// The limits as the settings file gives them, so a change of a number is tested with the number.
function limitsOf(file) {
  const found = {}
  for (const block of source(file).split('[[ratelimits]]').slice(1)) {
    const name = /name = "(\w+)"/.exec(block)[1]
    found[name] = { namespace: /namespace_id = "(\d+)"/.exec(block)[1], limit: Number(/limit = (\d+)/.exec(block)[1]), period: Number(/period = (\d+)/.exec(block)[1]) }
  }
  return found
}
const counter = (limit) => { const used = new Map(); return { used, async limit({ key }) { used.set(key, (used.get(key) ?? 0) + 1); return { success: used.get(key) <= limit } } } }

async function main() {
  const lib = await load()
  const limits = limitsOf('wrangler.toml')
  const free = limitsOf('wrangler.free.toml')
  for (const name of ['PORTAL_SEARCH_LIMITER', 'SIGN_IN_LIMITER', 'WEBSITE_LIMITER']) {
    assert.ok(limits[name] && free[name], `${name} is in wrangler.toml and wrangler.free.toml`)
    assert.ok([10, 60].includes(limits[name].period), 'Cloudflare takes a period of 10 or 60 seconds only')
    assert.deepEqual(free[name], limits[name])
  }
  assert.equal(new Set(Object.values(limits).map((l) => l.namespace)).size, Object.keys(limits).length, 'each limiter counts on its own')
  console.log('ok  the three limiters are in both settings files, each with its own counter')

  const world = () => {
    const calls = { database: 0 }
    const env = { SIGN_IN_LIMITER: counter(limits.SIGN_IN_LIMITER.limit), WEBSITE_LIMITER: counter(limits.WEBSITE_LIMITER.limit) }
    const app = new lib.Hono()
    app.use('/api/*', lib.publicEdgeLimit)
    app.all('*', (c) => { calls.database += 1; return c.json({ ok: true }) })
    const send = (method, url, { ip = '203.0.113.7', cookie } = {}) => app.request(url, { method, headers: { 'CF-Connecting-IP': ip, ...(cookie ? { Cookie: cookie } : {}) } }, env)
    return { calls, env, send }
  }

  // 1. floods
  for (const [method, url, name, code, cookie] of [['POST', '/api/auth/login', 'SIGN_IN_LIMITER', 'request_rate_limited'], ['GET', '/api/portal/catalog/products/search?q=a', 'WEBSITE_LIMITER', 'request_rate_limited'], ['GET', '/api/products/search', 'WEBSITE_LIMITER', 'request_rate_limited'],
    ['GET', '/api/auth/bootstrap', 'WEBSITE_LIMITER', 'request_rate_limited', 'bos_session=made-up'], ['GET', '/api/organizations/bootstrap', 'WEBSITE_LIMITER', 'request_rate_limited', 'bos_session=made-up']]) {
    const { calls, send } = world()
    const limit = limits[name].limit
    let refused = 0, last
    for (let i = 0; i < limit + 500; i += 1) { const r = await send(method, url, { cookie }); if (r.status === 429) { refused += 1; last = r } }
    assert.equal(refused, 500, `${url}: everything above ${limit} is refused`)
    assert.equal(calls.database, limit, `${url}: a refused request reaches nothing behind the limiter`)
    assert.equal(last.headers.get('Retry-After'), '60')
    assert.equal((await last.json()).code, code)
    assert.equal((await send(method, url, { cookie, ip: '198.51.100.9' })).status, 200, 'another network is not touched')
  }
  console.log('ok  a flood is refused before the database; another network is not touched')

  // An IPv6 subscriber is one network whatever address of its own it uses.
  {
    const { send } = world()
    let refused = 0
    for (let i = 0; i < limits.SIGN_IN_LIMITER.limit + 50; i += 1) if ((await send('POST', '/api/auth/login', { ip: `2001:db8:1:2::${(i + 1).toString(16)}` })).status === 429) refused += 1
    assert.equal(refused, 50)
  }

  // 2. a shop on one address
  {
    const { calls, send } = world()
    for (let till = 0; till < 20; till += 1) for (let tries = 0; tries < 6; tries += 1) assert.equal((await send('POST', '/api/auth/login')).status, 200, `till ${till + 1} signs in`)
    for (let i = 0; i < 5_000; i += 1) await send('GET', '/api/portal/bootstrap')
    const before = calls.database
    for (let i = 0; i < 2_000; i += 1) assert.equal((await send('GET', '/api/products/search', { cookie: 'bos_session=till' })).status, 200)
    assert.equal((await send('POST', '/api/sales', { cookie: 'bos_session=till' })).status, 200)
    assert.equal(calls.database, before + 2_001)
    assert.equal((await send('GET', '/api/portal/bootstrap', { cookie: 'bos_session=made-up' })).status, 429, 'a cookie does not open the website')
    assert.equal(lib.publicTryOf('OPTIONS', '/api/auth/login', false), null)
    assert.equal(lib.publicTryOf('GET', '/assets/index.js', false), null)
  }
  console.log('ok  20 tills on one address sign in within a minute; staff with a session go on while a stranger there is refused')

  // 3. a guard, not a dependency
  {
    const { env, send } = world()
    delete env.SIGN_IN_LIMITER
    assert.equal((await send('POST', '/api/auth/login')).status, 200)
    const silent = console.error; console.error = () => {}
    env.WEBSITE_LIMITER = { limit: async () => { throw new Error('down') } }
    assert.equal((await send('GET', '/api/portal/bootstrap')).status, 200)
    console.error = silent
  }
  console.log('ok  a missing or failing limiter admits')

  // 4. the lists follow the routes
  const cookie = /const SESSION_COOKIE_NAME = '(\w+)'/.exec(source('src/lib/auth.ts'))[1]
  assert.ok(source('src/lib/edgeLimit.ts').includes(`const STAFF_SESSION_COOKIE = '${cookie}'`), 'the staff cookie name')
  const PASSIVE = new Set(['/api/auth/logout', '/api/auth/device-status', '/api/auth/oauth/complete', '/api/auth/password-reset/otp', '/api/portal/auth/signout'])
  const posts = [['src/routes/auth.ts', '/api/auth'], ['src/routes/portal.ts', '/api/portal/auth']].flatMap(([file, prefix]) =>
    [...source(file).matchAll(/^app\.post\('([^']+)', (async \(c|\(c|requireAuth)/gm)].filter((m) => m[2] !== 'requireAuth').map((m) => (file.includes('portal') ? '/api/portal' : prefix) + m[1])
      .filter((route) => route.startsWith(prefix)))
  assert.ok(posts.length >= 10, `public POST routes found: ${posts.length}`)
  for (const route of posts) assert.equal(lib.publicTryOf('POST', route, true), PASSIVE.has(route) ? (route.startsWith('/api/portal/') ? 'website' : 'sign-in-page-with-cookie') : route.startsWith('/api/portal/') ? 'customer-sign-in' : 'staff-sign-in', `${route} is counted as a sign-in, or is on this test's list of routes that try nothing`)
  console.log(`ok  the ${posts.length - PASSIVE.size} public routes that try a password, a code or an account are counted`)

  // 5. kinds apart, 6. shops apart
  const KINDS = {
    website: ['GET', '/api/portal/bootstrap', 'WEBSITE_LIMITER'], 'customer sign-in': ['POST', '/api/portal/auth/signin', 'SIGN_IN_LIMITER'],
    'staff sign-in': ['POST', '/api/auth/login', 'SIGN_IN_LIMITER'], 'sign-in page': ['GET', '/api/organizations/bootstrap', 'WEBSITE_LIMITER'], 'a till that opens': ['GET', '/api/auth/bootstrap', 'WEBSITE_LIMITER', 'bos_session=till'],
  }
  const PAGE = [['GET', '/api/organizations/search?q=a'], ['GET', '/api/auth/bootstrap'], ['GET', '/api/auth/verification-capabilities'], ['POST', '/api/auth/device-status'], ['GET', '/api/auth/oauth/callback?code=x']]
  for (const [used, [method, url, name, cookie]] of Object.entries(KINDS)) {
    const { send } = world()
    for (let i = 0; i < limits[name].limit; i += 1) assert.equal((await send(method, url, { cookie })).status, 200)
    assert.equal((await send(method, url, { cookie })).status, 429, `${used} is used up`)
    for (const [other, [otherMethod, otherUrl, , otherCookie]] of Object.entries(KINDS)) if (other !== used) assert.equal((await send(otherMethod, otherUrl, { cookie: otherCookie })).status, 200, `${used} used up: ${other} goes on`)
    for (const [pageMethod, pageUrl] of PAGE) assert.equal((await send(pageMethod, pageUrl)).status, used === 'sign-in page' ? 429 : 200, `${used} used up: ${pageUrl}`)
    assert.equal((await send(method, `https://other-shop.example.test${url}`)).status, 200, 'another shop counts on its own')
  }
  console.log('ok  the website, customer sign-in, staff sign-in and the sign-in page are counted apart, and so are two shops')

  // 7. a till with a session
  const areas = [...source('src/index.ts').matchAll(/^late\('(\/api[^']*)', .*?\)(?:, (.*))?\)$/gm)].flatMap((m) => (m[1] === '/api' ? [...m[2].matchAll(/'([^']+)'/g)].map((word) => `/api/${word[1]}`) : [m[1]]))
  assert.ok(areas.length >= 55, `areas of the app: ${areas.length}`)
  const counted = areas.filter((area) => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].some((method) => [area, `${area}/1`, `${area.toUpperCase()}/`].some((at) => lib.publicTryOf(method, at, true) !== null)))
  assert.deepEqual([...new Set(counted)].sort(), ['/api/auth', '/api/auth/devices', '/api/organizations', '/api/portal'], 'a till that sells is not counted')
  for (const area of areas) assert.notEqual(lib.publicTryOf('GET', `${area}/1`, false), null, `${area}: a stranger is counted`)
  console.log(`ok  with a session none of the other ${new Set(areas).size - new Set(counted).size} areas of the app is counted; without one each is`)

  // 8. what is no session
  const SHOP = 'https://shop.example.test'
  for (const [what, method, url, cookie] of [
    ['another cookie', 'GET', '/api/products/search', 'theme=dark; bos_portal=x'], ['a cookie whose name only ends the same', 'GET', '/api/products/search', 'xbos_session=1'], ['an empty session cookie', 'GET', '/api/products/search', 'bos_session='],
    ['HEAD', 'HEAD', '/api/products/search'], ['HEAD on the sign-in page', 'HEAD', '/api/auth/bootstrap', 'bos_session=made-up'],
    ['a crash report', 'POST', '/api/system/client-error', 'bos_session=made-up'], ["a crash report on the website's host", 'POST', `${SHOP}/api/system/client-error`, 'bos_session=made-up'],
    ["a staff cookie on the website's host", 'GET', `${SHOP}/api/products/search`, 'bos_session=made-up'],
  ]) {
    const { env, send } = world()
    env.WEBSITE_LIMITER = { limit: async () => ({ success: false }) }
    assert.equal((await send(method, url, { cookie })).status, 429, `${what} is counted`)
  }
  console.log("ok  only the staff's own cookie on the staff's own host is a session")
  console.log('PASS test-edge-limit-pure')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
