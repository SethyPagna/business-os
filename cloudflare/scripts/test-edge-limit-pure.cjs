// Public tries counted outside the database (lib/edgeLimit.ts) and the refusals remembered in the isolate (lib/rateLimit.ts).
//
//   1. A flood of sign-ins or website requests from one network is refused with no database call at all; other networks are not touched.
//   2. A whole shop on one address signs in within one minute, and staff with a session are never counted, even when a stranger on the same address has used up everything.
//   3. A missing or failing limiter admits.
//   4. Every public password or account route of the Worker is on the list, the cookie name is lib/auth.ts's, the bindings are in both Worker settings files.
//   5. checkRateLimit: a refused flood reads the database once per 30 seconds, never admits more than the limit, and a slot given back admits the next try at once.
//
// Run: node scripts/test-edge-limit-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')

const ROOT = path.join(__dirname, '..')
const source = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n')
const ENTRY = `export { Hono } from 'hono'
export { publicEdgeLimit, publicTryOf } from './src/lib/edgeLimit'
export { checkRateLimit, releaseRateLimitSlot } from './src/lib/rateLimit'`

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
  for (const [method, url, name, code] of [['POST', '/api/auth/login', 'SIGN_IN_LIMITER', 'login_rate_limited_network'], ['GET', '/api/portal/catalog/products/search?q=a', 'WEBSITE_LIMITER', 'rate_limited'], ['GET', '/api/products/search', 'WEBSITE_LIMITER', 'rate_limited']]) {
    const { calls, send } = world()
    const limit = limits[name].limit
    let refused = 0, last
    for (let i = 0; i < limit + 500; i += 1) { const r = await send(method, url); if (r.status === 429) { refused += 1; last = r } }
    assert.equal(refused, 500, `${url}: everything above ${limit} is refused`)
    assert.equal(calls.database, limit, `${url}: a refused request reaches nothing behind the limiter`)
    assert.equal(last.headers.get('Retry-After'), '60')
    assert.equal((await last.json()).code, code)
    assert.equal((await send(method, url, { ip: '198.51.100.9' })).status, 200, 'another network is not touched')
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
    for (let till = 0; till < 20; till += 1) for (let tries = 0; tries < 3; tries += 1) assert.equal((await send('POST', '/api/auth/login')).status, 200, `till ${till + 1} signs in`)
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
  for (const route of posts) assert.equal(lib.publicTryOf('POST', route, true), PASSIVE.has(route) ? (route.startsWith('/api/portal/') ? 'website' : null) : 'sign-in', `${route} is counted as a sign-in, or is on this test's list of routes that try nothing`)
  console.log(`ok  the ${posts.length - PASSIVE.size} public routes that try a password, a code or an account are counted`)

  // 5. refusals remembered
  const db = openDb(['CREATE TABLE rate_limit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, bucket TEXT NOT NULL, client_key TEXT NOT NULL, created_at TEXT NOT NULL)'])
  let statements = 0
  const env = { DB: { compat: () => ({ prepare: (sql) => { statements += 1; const statement = db.prepare(sql); return { run: async (params) => ({ changes: statement.run(params).meta.changes }) } } }) } }
  const realNow = Date.now
  let now = Date.parse('2026-12-27T08:00:00Z')
  Date.now = () => now
  try {
    const attempt = (key = 'n1', max = 20, windowMs = 900_000) => lib.checkRateLimit(env, 'auth:login_ip', key, max, windowMs)
    let slot
    for (let i = 0; i < 20; i += 1) { const r = await attempt(); assert.equal(r.allowed, true); slot = r.slot; now += 10 }
    statements = 0
    for (let i = 0; i < 6_000; i += 1) { const r = await attempt(); assert.equal(r.allowed, false); assert.equal(r.retryAfterSeconds, 900); now += 10 }
    assert.equal(statements, 2, 'a minute of 6,000 refused tries reads the database twice')
    assert.equal((await attempt('n2')).allowed, true, 'another network is counted on its own')
    await lib.releaseRateLimitSlot(env, 'auth:login_ip', 'n1', slot)
    assert.equal((await attempt()).allowed, true, 'a slot given back admits the next try at once')
    assert.equal((await attempt()).allowed, false)
    now += 900_000
    assert.equal((await attempt()).allowed, true, 'the window ends as before')

    // Never more than the limit in any window, and never refused more than a tenth of the window longer than the plain count would.
    let seed = 7
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
    const admittedAt = []
    let late = 0, lastFull = 0
    for (let i = 0; i < 4_000; i += 1) {
      now += Math.floor(rnd() * 900)
      const inWindow = (at) => admittedAt.filter((t) => t > at - 60_000 && t <= at).length
      const r = await attempt('n3', 12, 60_000)
      if (!r.allowed && inWindow(now) >= 12) lastFull = now
      if (r.allowed) { assert.ok(inWindow(now) < 12, 'never more than the limit'); admittedAt.push(now) } else if (inWindow(now) < 12) { late += 1; assert.ok(now - lastFull <= 6_000, 'refused at most a tenth of the window longer') }
    }
    assert.ok(admittedAt.length > 300 && late > 0, `admitted ${admittedAt.length}, held back a little longer ${late}`)
  } finally { Date.now = realNow }
  console.log('ok  a refused flood reads the database once per 30 seconds; the limit is never passed; a slot given back counts at once')
  console.log('PASS test-edge-limit-pure')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
