// GET /api/sales?afterId=: a short, closed date range keeps its date index; only a long or open one walks the table by id.
// The real route on every migration; the statement it sends is looked at.
//
// Run: node scripts/test-sales-export-walk-plan-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.resolve(__dirname, '../src')
const db = openDb(loadAll())
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } }
const ADMIN = { id: 1, username: 'admin', role_code: 'admin' }
let statements = []

const modules = new Map()
const load = (file) => {
  if (modules.has(file)) return modules.get(file).exports
  const mod = { exports: {} }; modules.set(file, mod)
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  new Function('require', 'module', 'exports', code)((name) => {
    if (name === '../lib/auth') return { requireAuth: async (c, next) => { c.set('user', ADMIN); return next() } }
    if (name === '../lib/db' || name === './db') return { ...load(path.join(root, 'lib/db.ts')), getDb: () => ({ ...db, prepare: (sql) => { statements.push(sql); return db.prepare(sql) } }) }
    if (name.startsWith('.')) return load(path.resolve(path.dirname(file), `${name}.ts`))
    return require(name)
  }, mod, mod.exports)
  return mod.exports
}
const app = new Hono()
app.route('/', load(path.join(root, 'routes/sales.ts')).default)
const env = { DB: {}, CACHE: { get: async () => null, put: async () => {} } }

async function walksTheTable(query) {
  statements = []
  const waits = []
  const response = await app.request(`http://local.test/?${new URLSearchParams({ ...query, afterId: '0', limit: '100' })}`, {}, env, { waitUntil: (work) => waits.push(work), passThroughOnException() {} })
  await Promise.all(waits)
  assert.equal(response.status, 200, await response.clone().text())
  const list = statements.filter((sql) => /FROM sales s\b/.test(sql) && /s\.id > @afterId/.test(sql))
  assert.equal(list.length, 1, 'one list statement')
  return /FROM sales s NOT INDEXED/.test(list[0])
}

const day = (startDate, endDate = startDate) => ({ startDate, endDate })
const CASES = [
  ['today, Completed', { ...day('2026-12-31'), status: 'completed' }, false],
  ['7 days, Not Paid', { ...day('2026-12-25', '2026-12-31'), status: 'awaiting_payment' }, false],
  ['one cashier today', { ...day('2026-12-31'), userId: '7' }, false],
  ['two statuses over 30 days', { ...day('2026-12-02', '2026-12-31'), status: 'awaiting_payment,cancelled' }, false],
  ['one month of 31 days', { ...day('2026-12-01', '2026-12-31'), status: 'completed' }, false],
  ['32 days', { ...day('2026-11-30', '2026-12-31'), status: 'completed' }, true],
  ['a year', { ...day('2026-01-01', '2026-12-31'), status: 'completed' }, true],
  ['all dates', { status: 'completed' }, true],
  ['from a day on', { startDate: '2026-12-31', status: 'completed' }, true],
  ['up to a day', { endDate: '2026-12-31', status: 'completed' }, true],
]

async function main() {
  for (const [name, query, expected] of CASES) assert.equal(await walksTheTable(query), expected, `${name}: ${expected ? 'walks the table by id' : 'keeps its date index'}`)
  console.log('test-sales-export-walk-plan-pure: ok')
}
main().catch((error) => { console.error(error); process.exit(1) })
