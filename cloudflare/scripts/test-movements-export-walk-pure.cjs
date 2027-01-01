// GET /api/inventory/movements?afterId=: the walk the movements export reads by. The real route on every migration.
//
// Run: node scripts/test-movements-export-walk-pure.cjs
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
const ADMIN = { id: 1, username: 'admin', role_code: 'admin', permissions: { all: true } }
let statements = []

const modules = new Map()
const load = (file) => {
  if (modules.has(file)) return modules.get(file).exports
  const mod = { exports: {} }; modules.set(file, mod)
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  new Function('require', 'module', 'exports', code)((name) => {
    if (name === '../lib/auth') return { ...load(path.join(root, 'lib/auth.ts')), requireAuth: async (c, next) => { c.set('user', ADMIN); return next() } }
    if (name === '../lib/db' || name === './db') return { ...load(path.join(root, 'lib/db.ts')), getDb: () => ({ ...db, batch: async (list) => { statements.push(...list.map((entry) => entry.sql)); return db.batch(list) } }) }
    if (name.startsWith('.')) return load(path.resolve(path.dirname(file), `${name}.ts`))
    return require(name)
  }, mod, mod.exports)
  return mod.exports
}
const app = new Hono()
app.route('/', load(path.join(root, 'routes/inventory.ts')).default)

async function read(query) {
  statements = []
  const response = await app.request(`http://local.test/movements?${new URLSearchParams(query)}`, {}, { DB: {}, CACHE: { get: async () => null, put: async () => {} } }, { waitUntil() {}, passThroughOnException() {} })
  assert.equal(response.status, 200, await response.clone().text())
  const body = await response.json()
  return { ids: body.items.map((row) => row.id), total: body.total, counted: statements.filter((sql) => /COUNT\(\*\)/.test(sql)).length, walks: statements.some((sql) => /FROM inventory_movements NOT INDEXED/.test(sql)) }
}

async function main() {
  // The later an id, the earlier its time: an order by date would not be an order by id.
  for (const [id, day] of [[11, '09'], [12, '08'], [13, '07'], [14, '06'], [15, '05']]) {
    db.prepare("INSERT INTO inventory_movements (id, product_id, product_name, movement_type, quantity, created_at) VALUES (?,?,?,'adjustment',1,?)").run([id, id, `P${id}`, `2026-12-${day} 03:00:00`])
  }
  const dates = { startDate: '2026-12-06', endDate: '2026-12-09' }
  assert.deepEqual(await read({ ...dates, pageSize: '2' }), { ids: [11, 12], total: 4, counted: 1, walks: false }, 'the page itself is unchanged: newest first')
  assert.deepEqual(await read({ ...dates, pageSize: '3', afterId: '0' }), { ids: [11, 12, 13], total: 4, counted: 1, walks: false }, 'the first step counts')
  assert.deepEqual(await read({ ...dates, pageSize: '3', afterId: '13' }), { ids: [14], total: null, counted: 0, walks: false }, 'a later step starts after the last id and does not count again')
  assert.deepEqual(await read({ pageSize: '3', afterId: '12' }), { ids: [13, 14, 15], total: null, counted: 0, walks: true }, 'all dates walk the table by id')
  console.log('test-movements-export-walk-pure: ok')
}
main().catch((error) => { console.error(error); process.exit(1) })
