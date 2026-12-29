// A crash on the public website or the sign-in page reaches the error service although nobody is signed in there
// (POST /api/system/client-error), within limits a stranger cannot get round, and nothing else in that file opens up.
//
// Run: node scripts/test-client-error-intake-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const raw = openDb(loadAll())
let signedIn = null
const overrides = {}
const auth = {
  getSessionUser: async () => { if (signedIn === 'database down') throw new Error('D1 is down'); return signedIn },
  requireAuth: async (c, next) => { if (!signedIn) return c.json({ error: 'Not authenticated' }, 401); c.set('user', signedIn); return next() },
}
for (const name of ['../lib/auth', './auth']) overrides[name] = auth
const cache = new Map()
function load(rel) {
  if (cache.has(rel)) return cache.get(rel).exports
  const file = path.join(__dirname, '..', 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file }).outputText
  const mod = { exports: {} }
  cache.set(rel, mod)
  new Function('require', 'module', 'exports', output)((request) => {
    if (Object.hasOwn(overrides, request)) return overrides[request]
    if (!request.startsWith('.')) return require(request)
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
    return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
  }, mod, mod.exports)
  return mod.exports
}

let statements = 0
const DB = {
  prepare(sql) {
    const stmt = raw.prepare(sql)
    return { bind: (...args) => ({
      first: async () => { statements += 1; return stmt.get(args) ?? null },
      all: async () => { statements += 1; return { results: stmt.all(args) } },
      run: async () => { statements += 1; return stmt.run(args) },
    }) }
  },
}
const env = { DB, SENTRY_DSN: 'https://key@errors.example.test/1' }

const events = []
globalThis.fetch = async (_url, init) => { events.push(JSON.parse(String(init.body).split('\n')[2])); return new Response('{}') }

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

;(async () => {
  const system = load('routes/system.ts').default
  const { resetReportingState } = load('lib/errorReporting.ts')
  const fresh = () => { raw.prepare('DELETE FROM rate_limit_events').run(); events.length = 0; statements = 0; resetReportingState() }
  let count = 0
  const rows = () => raw.prepare('SELECT COUNT(*) AS n FROM rate_limit_events').get([]).n
  const report = async (body = {}, { ip = '203.0.113.7', to = env } = {}) => {
    const response = await system.request('/client-error', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
      body: JSON.stringify({ message: `x is not a function ${count += 1}`, stack: 'at a.js:1', page: 'public-window', release: 'cf39e3187', ...body }),
    }, to, { waitUntil() {}, passThroughOnException() {} })
    return { status: response.status, ...(await response.json()) }
  }

  await check('a visitor\'s crash is reported with the page, the version and no person', async () => {
    fresh()
    assert.deepEqual(await report(), { status: 200, success: true, reported: true })
    assert.equal(events.length, 1)
    assert.deepEqual([events[0].release, events[0].extra.location, events[0].tags.role], ['cf39e3187', 'public-window', 'visitor'])
    assert.equal(JSON.stringify(events).includes('203.0.113.7'), false)
  })

  await check('five from one network in ten minutes, an IPv6 home counting as one; the sixth writes nothing and still answers 200', async () => {
    fresh()
    for (let i = 0; i < 5; i += 1) assert.equal((await report({}, { ip: `2001:db8:1:2::${i + 1}` })).reported, true)
    statements = 0
    assert.deepEqual(await report({}, { ip: '2001:db8:1:2:ffff::9' }), { status: 200, success: true, reported: false, reason: 'rate_limited' })
    assert.equal(statements, 2)
    assert.equal((await report({}, { ip: '2001:db8:1:3::1' })).reported, true, 'another home is not shut out')
  })

  await check('all signed-out reports together stop at fifty a day; a signed-in till still gets through', async () => {
    fresh()
    let reported = 0
    for (let i = 0; i < 70; i += 1) if ((await report({}, { ip: `198.51.100.${i}` })).reported) reported += 1
    assert.equal(reported, 50)
    assert.equal(rows(), 100, 'the twenty after the fifty write nothing')
    signedIn = { id: 7, role_code: 'cashier' }
    resetReportingState()
    assert.equal((await report({ page: 'pos' })).reported, true)
    assert.equal(events.at(-1).tags.role, 'cashier')
    signedIn = null
  })

  await check('free text in the page or version field is dropped, a contact in the message is blanked', async () => {
    fresh()
    await report({ page: 'https://shop.example.test/?q=Synthetic Person', release: 'x'.repeat(900), message: 'No customer for 012 345 678 or a@b.example' })
    assert.equal(events[0].extra.location, null)
    assert.equal(events[0].release, undefined)
    assert.equal(events[0].message.formatted, 'No customer for [number] or [email]')
  })

  await check('without an error service nothing is read or written; with the database down it answers all the same', async () => {
    fresh()
    assert.deepEqual(await report({}, { to: { DB } }), { status: 200, success: true, reported: false, reason: 'off' })
    assert.equal(statements, 0)
    signedIn = 'database down'
    assert.equal((await report()).status, 200)
    signedIn = null
    const away = { ...env, DB: { prepare() { throw new Error('D1_ERROR: Network connection lost.') } } }
    for (const who of [null, { id: 7, role_code: 'cashier' }]) {
      signedIn = who
      assert.deepEqual(await report({}, { to: away }), { status: 200, success: true, reported: false, reason: 'rate_limited' })
    }
    signedIn = null
  })

  await check('it is the only address of this file that opens without a sign-in', async () => {
    const paths = [...new Set(system.routes.filter((route) => route.method !== 'ALL').map((route) => `${route.method} ${route.path}`))]
    assert.ok(paths.length > 10)
    for (const entry of paths.filter((item) => item !== 'POST /client-error')) {
      const [method, route] = entry.split(' ')
      const response = await system.request(route.replace(/:\w+/g, '1'), { method, ...(method === 'GET' ? {} : { body: '{}', headers: { 'Content-Type': 'application/json' } }) }, env, { waitUntil() {}, passThroughOnException() {} })
      assert.equal(response.status, 401, entry)
    }
  })

  await check('its body is small, and a server fault names the version too', () => {
    assert.equal(load('lib/requestBodyGuard.ts').smallBodyAccess('POST', '/api/system/client-error'), 'public')
    const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8')
    assert.match(index, /release: getBuildStamp\(\)\.revision/)
  })

  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1) }
  console.log('test-client-error-intake-pure.cjs: all checks passed')
})()
