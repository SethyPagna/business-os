// The Dashboard's low / out of stock list with read switch list_walk: the same rows, order, total and pages as today's two statements, from the index walk
// (lib/familyStockStats.ts getFamilyStockAlertPage with listWalk).
//
//   1. Oracle: random catalogues, both states, several page sizes, every page and one past the end, with and without the list of removed products that hold stock.
//   2. Controls: four plausible wrong versions, each caught by 1.
//   3. A database without the index answers with today's statements, and says so once.
//   4. The real route GET /api/dashboard/stock-alerts: the same bytes with the switch on and off, and with it on the walk is what runs.
//
// Run: node scripts/test-dashboard-alert-walk-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { createInvApp } = require('./harness/inv-app.cjs')

const ROOT = path.join(__dirname, '..')
let state = 1
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]
const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Aloe Gel', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'សាប៊ូ', 'Éclat', 'éclat', 'Zinc', 'Balm', 'Mask']
const COLUMNS = ['id', 'name', 'category', 'unit', 'stock_quantity', 'low_stock_threshold', 'out_of_stock_threshold', 'is_active', 'is_group', 'parent_id']

function catalogue(db) {
  for (const { name } of db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'products' AND name NOT LIKE '%name_key%'").all()) db.db.exec(`DROP TRIGGER "${name}"`)
  const insert = db.db.prepare(`INSERT INTO products (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)
  return (size) => {
    db.db.exec('DELETE FROM products')
    for (let id = 1; id <= size; id += 1) {
      const roll = rnd()
      const name = roll < 0.06 ? pick(['', '  ']) : roll < 0.11 ? `id:${1 + Math.floor(rnd() * size)}` : roll < 0.5 ? pick(NAMES) : `${pick(NAMES)} ${Math.floor(rnd() * size)}`
      const row = { id, name, category: pick(['A', null]), unit: 'pcs', stock_quantity: pick([null, -2, 0, 0, 0, 0.1, 0.2, 1, 2.5, 3, 3, 5, 9, 10, 11, 25]), low_stock_threshold: pick([null, null, 3, 5, 12]), out_of_stock_threshold: pick([null, 0, 0, 1, 2]),
        is_active: rnd() < 0.8 ? 1 : pick([0, 0, null]), is_group: rnd() < 0.12 ? 1 : 0, parent_id: rnd() < 0.2 ? pick([1 + Math.floor(rnd() * size), 1 + Math.floor(rnd() * size), 0, 999999]) : null }
      insert.run(...COLUMNS.map((c) => row[c] ?? null))
    }
  }
}

async function load(edit) {
  const out = await build({ stdin: { contents: "export { getFamilyStockAlertPage } from './src/lib/familyStockStats'; export { REMOVED_WITH_STOCK_SQL } from './src/lib/removedStock'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'node', external: ['cloudflare:*'], logLevel: 'error' })
  let text = out.outputFiles[0].text
  if (edit) { assert.equal(text.split(edit[0]).length, 2, `the edit must match once: ${edit[0]}`); text = text.replace(edit[0], () => edit[1]) }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', text)(mod, mod.exports, require)
  return mod.exports
}

const round = (value) => JSON.stringify(value, (key, v) => (typeof v === 'number' ? Math.round(v * 1e9) / 1e9 : v))
const LOW = [{ enabled: true, mode: 'product', threshold: 10 }, { enabled: true, mode: 'global', threshold: 4 }, { enabled: false, mode: 'product', threshold: 10 }]
const world = openDb(loadAll())
const fill = catalogue(world)
const statements = []
const db = { prepare: (sql) => { statements.push(sql); const statement = world.prepare(sql); return { all: async (params) => statement.all(params), get: async (params) => statement.get(params) } } }
const WALKED = /idx_products_list_order/

async function differences(lib, sizes = [0, 1, 4, 15, 40, 90]) {
  let differing = 0, compared = 0, shown = 0
  state = 20261229
  for (const size of sizes) {
    fill(size)
    const removed = JSON.stringify(world.prepare(lib.REMOVED_WITH_STOCK_SQL).all().map((row) => row.id))
    for (const lowStock of LOW) for (const kind of ['low', 'out']) for (const pageSize of [1, 3, 7, 1000]) {
      for (let page = 1; page <= 100; page += 1) {
        const off = await lib.getFamilyStockAlertPage({ db, lowStock, state: kind, page, pageSize })
        for (const list of [null, removed]) {
          const on = await lib.getFamilyStockAlertPage({ db, lowStock, state: kind, page, pageSize, listWalk: true, removed: list })
          compared += 1
          if (round(on) !== round(off)) differing += 1
        }
        shown += off.items.length
        if (!off.items.length || page > 3) break
      }
      const past = { db, lowStock, state: kind, page: 500, pageSize }
      compared += 1
      if (round(await lib.getFamilyStockAlertPage({ ...past, listWalk: true })) !== round(await lib.getFamilyStockAlertPage(past))) differing += 1
    }
  }
  return { differing, compared, shown }
}

async function main() {
  const lib = await load()
  statements.length = 0
  fill(40)
  await lib.getFamilyStockAlertPage({ db, lowStock: LOW[0], state: 'low', page: 1, pageSize: 5, listWalk: true })
  assert.equal(statements.filter((sql) => WALKED.test(sql)).length, 1, 'with the switch on the walk runs, once')
  assert.equal(statements.length, 1, 'and nothing else')
  const result = await differences(lib)
  assert.equal(result.differing, 0, `${result.differing} of ${result.compared} pages differ`)
  assert.ok(result.shown > 500, `rows shown ${result.shown}`)
  console.log(`ok  ${result.compared} pages: same rows, order, total and paging`)

  for (const [label, edit] of Object.entries({
    'the offset forgotten': ['" OFFSET @offset"', '" OFFSET 0 * @offset"'],
    'the other state listed': ['only ? [only] : ["low", "out"]', 'only ? [only === "low" ? "out" : "low"] : ["low", "out"]'],
    'products with a parent forgotten': ['WHERE p.parent_id IS NOT NULL AND', 'WHERE p.parent_id IS NOT NULL AND 1 = 0 AND'],
    'the previews not ordered by quantity': ['ORDER BY minimum_qty ASC, family_name ASC, family_root_id ASC LIMIT', 'ORDER BY family_name ASC, family_root_id ASC LIMIT'],
  })) {
    const wrong = await differences(await load(edit), [40, 90])
    assert.ok(wrong.differing > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (${wrong.differing} of ${wrong.compared} pages differ)`)
  }

  fill(90)
  const ask = (listWalk) => lib.getFamilyStockAlertPage({ db, lowStock: LOW[0], state: 'low', page: 2, pageSize: 3, listWalk })
  const off = await ask(false)
  world.db.exec('DROP INDEX idx_products_list_order')
  const logged = [], error = console.error
  console.error = (...args) => logged.push(args.join(' '))
  try { assert.deepEqual(await ask(true), off, 'without the index the default statements answer') } finally { console.error = error }
  assert.equal(logged.length, 1)
  console.log('ok  a missing index falls back to the default statements')

  const app = createInvApp({ mount: { '/api': 'routes/compat.ts' }, seed(raw, seedStockFixture) {
    seedStockFixture(raw.db, () => {
      for (let id = 1; id <= 60; id += 1) raw.db.prepare('INSERT INTO products(id,name,stock_quantity,low_stock_threshold,is_active) VALUES(?,?,?,10,1)').run(id, `${NAMES[id % NAMES.length]} ${id % 25}`, id % 14)
    })
  } })
  for (const kind of ['low', 'out']) for (const page of [1, 2, 9]) {
    const url = `/api/dashboard/stock-alerts?state=${kind}&page=${page}&pageSize=4`
    app.setSwitch('list_walk', 'off')
    const before = app.mark()
    const plain = await app.get(url)
    assert.equal(plain.status, 200, plain.text.slice(0, 200))
    assert.ok(!app.since(before).some((sql) => WALKED.test(sql)), 'off: today\'s statements')
    app.setSwitch('list_walk', 'on')
    const mark = app.mark()
    const walked = await app.get(url)
    assert.equal(walked.text, plain.text, url)
    assert.ok(app.since(mark).some((sql) => WALKED.test(sql)), 'on: the walk')
  }
  assert.ok((await app.get('/api/dashboard/stock-alerts?state=low&page=1&pageSize=4')).json.total > 4)
  console.log('ok  the real route: same bytes on and off, and the walk when on')
  console.log('PASS test-dashboard-alert-walk-pure')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
