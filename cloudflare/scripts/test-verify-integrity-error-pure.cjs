'use strict'
// GET /api/system/verify-integrity must not hand the caller the raw D1 error text (SQL, table or index names, D1_ERROR).
// The real routes/system.ts handler runs with every import stubbed and the integrity walk forced to throw a D1-shaped error:
//   - the response is a 500 that names a reference id and holds no SQL text, table name or error class of the thrown error;
//   - the server log line (console.error) holds the full detail and the same id;
//   - control: a walk that succeeds still answers 200 with its result;
//   - MUTANT: the previous handler (the message copied into the body) turns the first check red.
// Who may call it: a user with the backup or drive_credentials permission (the route's own gate, checked by the last test).
// Run (from cloudflare/): node scripts/test-verify-integrity-error-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const RAW = 'D1_ERROR: no such index: idx_secret_sales_walk: SQLITE_ERROR SELECT count(*) FROM sales INDEXED BY idx_secret_sales_walk'
const original = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'system.ts'), 'utf8').replace(/\r\n/g, '\n')

function loadRoute(source, walk, permissions = () => true) {
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const routes = new Map()
  class FakeHono {
    constructor() {
      return new Proxy(this, { get: (target, key) => (key === 'get' || key === 'post'
        ? (route, handler) => { if (typeof handler === 'function') routes.set(`${String(key).toUpperCase()} ${route}`, handler) }
        : () => undefined) })
    }
  }
  const stub = (module) => new Proxy({ ...module }, { get: (target, key) => (key in target ? target[key] : key === '__esModule' ? true : () => undefined) })
  const overrides = {
    hono: { Hono: FakeHono },
    '../lib/permissions': { hasPermission: (user, name) => permissions(name) },
    '../lib/dataIntegrity': { parseIntegrityCursor: () => ({ part: 'counts' }), runIntegrityPart: walk },
    '../lib/planTier': { getPlanLimits: () => ({ integritySalesPerRequest: 1, integrityProductsPerRequest: 1 }), resolvePlanTier: () => 'free' },
    '../lib/db': { getDb: () => ({}) },
  }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)((name) => (Object.hasOwn(overrides, name) ? stub(overrides[name]) : stub({})), mod, mod.exports)
  return routes.get('GET /verify-integrity')
}

async function call(handler) {
  const logs = []
  const original = console.error
  console.error = (...args) => logs.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' '))
  let answer
  try {
    const context = { get: () => ({ id: 1 }), req: { query: () => undefined }, env: {}, json: (body, status = 200) => { answer = { body, status }; return answer } }
    await handler(context)
  } finally { console.error = original }
  return { ...answer, logs }
}

const failing = async () => { throw new Error(RAW) }
const clean = (source) => async () => {
  const route = loadRoute(source, failing)
  assert.ok(route, 'GET /verify-integrity is registered')
  const { body, status, logs } = await call(route)
  const text = JSON.stringify(body)
  assert.equal(status, 500)
  assert.equal(body.success, false)
  assert.match(String(body.errorId), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.ok(String(body.error).includes(body.errorId), 'the message names the reference id')
  for (const leak of ['D1_ERROR', 'SQLITE', 'SELECT', 'INDEXED BY', 'sales', 'idx_secret', 'no such index', 'Error']) assert.equal(text.includes(leak), false, `the body must not contain "${leak}": ${text}`)
  const line = logs.find((entry) => entry.includes(body.errorId))
  assert.ok(line, `a log line carries the id: ${JSON.stringify(logs)}`)
  assert.ok(line.includes(RAW), 'the log line holds the full detail')
}

const checks = []
const check = (name, run) => checks.push({ name, run })

check('a forced failure answers 500 with a reference id and no SQL text, table name or D1_ERROR; the log line holds the detail and the id', clean(original))

check('control: a walk that succeeds answers 200 with its result', async () => {
  const route = loadRoute(original, async () => ({ part: 'counts', next: null }))
  const { body, status, logs } = await call(route)
  assert.equal(status, 200)
  assert.equal(body.success, true)
  assert.equal(logs.length, 0)
})

check('the route is gated by backup or drive_credentials: neither permission is refused with 403 before the walk runs', async () => {
  let walked = false
  const route = loadRoute(original, async () => { walked = true; return {} }, () => false)
  const { status } = await call(route)
  assert.equal(status, 403)
  assert.equal(walked, false)
  const only = loadRoute(original, async () => ({ next: null }), (name) => name === 'drive_credentials')
  assert.equal((await call(only)).status, 200)
})

check('MUTANT: the previous handler (the message copied into the body) turns the leak check red', async () => {
  const old = 'return c.json({ success: false, error: `Integrity check failed: ${(error as Error).message}` }, 500)'
  const start = original.indexOf('const errorId = crypto.randomUUID()\n    console.error(\'[worker] verify-integrity failed\'')
  assert.ok(start > 0, 'the handler under test is present')
  const end = original.indexOf('}, 500)', start) + '}, 500)'.length
  const mutated = original.slice(0, start) + old + original.slice(end)
  assert.notEqual(mutated, original)
  await assert.rejects(clean(mutated)())
  const leaked = await call(loadRoute(mutated, failing))
  assert.ok(JSON.stringify(leaked.body).includes('D1_ERROR'), 'the mutant really leaks the raw text')
})

;(async () => {
  let failed = 0
  for (const { name, run } of checks) {
    try { await run(); console.log('PASS', name) } catch (error) { failed += 1; console.log('FAIL', name, '\n    ', String(error.message).split('\n').join('\n     ')) }
  }
  if (failed) process.exit(1)
  console.log(`\n${checks.length} checks passed`)
})()
