'use strict'
// Stock Changes with a search text or a supplier filter, read switch ledger_filter_sets: ON must answer exactly what OFF answers.
//
// Runs the REAL SQL of lib/stockLedgerQuery.ts and lib/stockLedgerKeyset.ts on the real migration chain. OFF is the statement set that joins a product and a lot to every
// movement; ON resolves the filters to id sets first (ledger_codes: products whose barcode matches; ledger_lots: lots of the supplier) and reads the movements by membership.
// The ledger is built so that each wrong set breaks a figure:
//   - a supplier whose lots span many products; a product with movements under two suppliers' lots; a lot with no received date; an inactive lot; a lot attributed by
//     name only (supplier_id NULL, name equal after lower/trim, two suppliers sharing that name); a lot with no supplier; movements with no lot; a lot row that is gone;
//   - a search that matches by the movement's own name (a name since changed on the product), by the product's barcode, by a letters-only barcode, by a Khmer name, by
//     Khmer digits (read as the ASCII barcode), by % and _ typed literally, a term matching nothing; an inactive product and a deleted product that still have movements;
//   - created_at in both stored forms, two branches, in and out types, so branch, date, clock and view filters change the set.
// For every filter combination x view x page size, every page (past the end included) of the offset list, and the cursor walk (ledger_keyset), the ON body must equal the
// OFF body: rows, order, before/after, total, totalPages, summary, next_cursor. Mutants are applied to the module source in memory and each must turn the comparison red.
//
// Run (from cloudflare/): node scripts/test-stock-ledger-filter-sets-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.join(__dirname, '..')
const libDir = path.join(root, 'src', 'lib')
const sourceOf = (file) => fs.readFileSync(path.join(libDir, file), 'utf8').replace(/\r\n/g, '\n')
const load = (file, mutate) => {
  let text = sourceOf(file)
  if (mutate) {
    const next = mutate(text)
    assert.notEqual(next, text, 'the mutant changed nothing: its target text moved')
    text = next
  }
  const result = buildSync({ stdin: { contents: text, resolveDir: libDir, sourcefile: file, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent' })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require)
  return module.exports
}
const kernel = load('stockLedgerQuery.ts')
const keyset = load('stockLedgerKeyset.ts')

let passed = 0
async function check(name, fn) { await fn(); passed += 1; console.log('PASS', name) }

const db = openDb(loadAll())
const stockWrite = (fn) => {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
    fn()
    db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
    db.exec('COMMIT')
  } catch (error) { db.exec('ROLLBACK'); throw error }
}

// ---- the fixture -------------------------------------------------------------------------------------------------------------------------------
const PRODUCTS = [
  [9201, 'Fs Serum', '8802000000011', 1], [9202, 'Fs Cream', '8802000000028', 1], [9203, 'Fs Balm', '8802000000035', 1], [9204, 'ក្រែមលាប', '8802000000042', 1],
  [9205, 'Fs Inactive', '8802000000059', 0], [9206, 'Fs Percent 100%', '8802000000066', 1], [9207, 'Fs Under_Score', '8802000000073', 1],
  [9208, 'Fs Letters', 'ABC-LOT-9208', 1], [9210, 'New Name Lotion', '8802000000103', 1],
]
const SNAPSHOT_NAME = { 9210: 'Old Name Lotion', 9299: 'Gone Product' }
const SUPPLIERS = [[71, 'Wide Supply'], [72, 'Name Only Co'], [73, 'Quiet Supplier'], [74, 'Name Only Co'], [75, 'Lotless']]
// [id, product, supplier_id, supplier_name, received_at, is_active]
const LOTS = [
  [601, 9201, 71, 'Wide Supply', '2026-10-01 10:00:00', 1], [602, 9202, 71, 'Wide Supply', '2026-10-02 10:00:00', 1], [603, 9203, 71, 'Wide Supply', null, 1],
  [604, 9204, 71, 'Wide Supply', '2026-10-03 10:00:00', 1], [605, 9205, 71, 'Wide Supply', '2026-10-04T08:00:00.000Z', 1], [606, 9201, 72, 'Name Only Co', '2026-10-05 10:00:00', 1],
  [607, 9202, null, '  NAME ONLY CO ', '2026-10-06 10:00:00', 1], [608, 9203, null, null, '2026-10-07 10:00:00', 1], [609, 9206, 71, 'Wide Supply', '2026-10-08 10:00:00', 1],
  [610, 9210, 72, 'Other Name', '2026-10-09 10:00:00', 1], [611, 9207, 72, 'Name Only Co', '2026-10-09 11:00:00', 0], [612, 9208, null, 'wide supply', '2026-10-09 12:00:00', 1],
  [613, 9206, 73, 'Quiet Supplier', null, 1],
]
const GONE_LOT = 699
stockWrite(() => {
  for (const [id, name, barcode, active] of PRODUCTS) db.prepare('INSERT INTO products (id, name, barcode, unit, stock_quantity, is_active) VALUES (@id, @name, @barcode, @unit, @stock, @active)').bind({ id, name, barcode, unit: 'pcs', stock: 0, active }).run()
  db.prepare("UPDATE products SET sku = 'SHELF-77' WHERE id = 9201").bind({}).run()
  db.prepare("UPDATE products SET barcode = 'Q\"9-207' WHERE id = 9207").bind({}).run()
  for (const [id, name] of SUPPLIERS) db.prepare('INSERT INTO suppliers (id, name) VALUES (@id, @name)').bind({ id, name }).run()
  for (const [id, product, supplier, name, received, active] of LOTS) {
    db.prepare(`INSERT INTO product_batches (id, variant_product_id, batch_key, lot_code, received_at, is_active, batch_number, supplier_id, supplier_name)
      VALUES (@id, @product, @key, @key, @received, @active, 1, @supplier, @name)`).bind({ id, product, key: `LOT-${id}`, received, active, supplier, name }).run()
  }
})
let seed = 20261202
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 10) % n }
const OUT_TYPES = ['sale', 'remove', 'transfer_out', 'damage_out']
const IN_TYPES = ['add', 'return', 'transfer_in', 'stock_in']
const pad = (n, w = 2) => String(n).padStart(w, '0')
const space = (day, h, m, s) => `2026-10-${pad(day)} ${pad(h)}:${pad(m)}:${pad(s)}`
const iso = (day, h, m, s) => `2026-10-${pad(day)}T${pad(h)}:${pad(m)}:${pad(s)}.000Z`
let nextId = 1
const lotsOf = (product) => LOTS.filter((lot) => lot[1] === product).map((lot) => lot[0])
const insert = (createdAt, over = {}) => {
  const productIds = [...PRODUCTS.map((p) => p[0]), 9299]
  const pid = over.product ?? productIds[rnd(productIds.length)]
  const known = PRODUCTS.find((p) => p[0] === pid)
  const name = SNAPSHOT_NAME[pid] || (known ? known[1] : 'Unknown')
  const lots = lotsOf(pid)
  const batch = over.batch !== undefined ? over.batch : (lots.length && rnd(10) < 7 ? lots[rnd(lots.length)] : null)
  const type = over.type || (rnd(8) < 4 ? OUT_TYPES[rnd(4)] : IN_TYPES[rnd(4)])
  db.prepare(`INSERT INTO inventory_movements (id, product_id, product_name, branch_id, branch_name, movement_type, quantity, reason, user_name, created_at, batch_id)
    VALUES (@id, @pid, @name, @branch, 'Branch', @type, @qty, 'fixture', 'tester', @createdAt, @batch)`)
    .bind({ id: nextId++, pid, name, branch: over.branch ?? 1 + rnd(2), type, qty: 1 + rnd(5), createdAt, batch }).run()
}
stockWrite(() => {
  for (let day = 1; day <= 9; day += 1) {
    for (let k = 0; k < 18; k += 1) {
      const h = rnd(24), m = rnd(60), s = rnd(60)
      insert(rnd(2) ? space(day, h, m, s) : iso(day, h, m, s))
    }
    insert(space(day, 5 + day, 15, day)); insert(iso(day, 5 + day, 15, day)); insert(space(day, 5 + day, 15, day))
  }
  for (const [day, h, m, s] of [[3, 16, 59, 59], [3, 17, 0, 0], [4, 16, 59, 59], [4, 17, 0, 0]]) { insert(space(day, h, m, s)); insert(iso(day, h, m, s)) }
  for (const lot of [603, 601, 606, 607, 609, 611, 612]) insert(space(2 + lotsOf(0).length + (lot % 7), 9, 9, 9), { product: LOTS.find((l) => l[0] === lot)[1], batch: lot })
  insert(space(5, 9, 30, 0), { product: 9201, batch: GONE_LOT })
  insert(space(5, 9, 31, 0), { product: 9201, batch: null, type: 'add' })
  for (let k = 0; k < 3; k += 1) insert(null)
  for (const lot of [603, 607]) insert(null, { product: LOTS.find((l) => l[0] === lot)[1], batch: lot })
})
const TOTAL = db.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get().n

// ---- the requests, as routes/products.ts GET /stock-ledger answers them ----------------------------------------------------------------------
const run = (sql, params) => db.prepare(sql).bind(params).all()
const asyncDb = { prepare: (sql) => ({ all: async (params) => db.prepare(sql).bind(params).all(), get: async (params) => db.prepare(sql).bind(params).get() }) }
const viewOf = (filters) => (['all', 'in', 'out'].includes(String(filters.view || '')) ? String(filters.view) : 'all')
function offsetBody(mod, options, filters, page, pageSize) {
  const ledger = mod.buildStockLedgerQuery(filters, options)
  const view = viewOf(filters)
  const readTotals = () => mod.ledgerLeanTotals(db.prepare(ledger.leanSummarySql).bind(ledger.params).get(), view)
  const offset = (page - 1) * pageSize
  const early = ledger.rowsSqlFromEnd === null ? null : readTotals()
  const fromEnd = early !== null && mod.ledgerPageFromEnd(early.total, offset, pageSize)
  const rows = run(fromEnd ? ledger.rowsSqlFromEnd : ledger.rowsSql, { ...ledger.params, limit: pageSize, offset, ...(fromEnd ? { total: early.total } : {}) })
  const totals = early ?? readTotals()
  return { items: mod.attachBeforeQty(rows || []), total: totals.total, page, pageSize, totalPages: Math.max(1, Math.ceil(totals.total / pageSize)), view, summary: totals.summary }
}
const cursorBody = (mod, options, filters, page, pageSize, cursor) => keyset.readStockLedgerKeyset(asyncDb, mod.buildStockLedgerQuery(filters, options), { page, pageSize, cursor, totals: false, view: viewOf(filters) })
const OFF = {}
const ON = { filterSets: true }

// Digests of every statement the builder made for these filters at the base commit 4e0ff6952 (before the switch), computed from that commit's source: OFF must stay equal to them.
// Since then only two questions have changed, "is this row stock out" (movementIsOutSql) and "what did it do to the shelf" (movementShelfQuantitySql, then the signed quantity); both are put back in their words
// of that commit before the digest is taken, so nothing else may differ.
const GOLDEN = [
  [{}, '4243fbf50f2c5269'], [{ search: 'a' }, '02322f8e3a7e1def'], [{ search: 'Cream', view: 'in' }, 'c520763c950e7fbb'], [{ search: '៨៨០២០០០០០០០៣៥', view: 'out', branchId: 1 }, '10060a9ed353f609'],
  [{ supplierId: 71 }, '3d5a16d22228bc11'], [{ supplierId: 71, view: 'in', branchId: 1, startDate: '2026-10-02', endDate: '2026-10-06' }, '9c0a2e7b8c376837'],
  [{ search: 'Fs ', supplierId: 72, view: 'out', startTime: '09:00', endTime: '18:00' }, '6446e8eebaf8664f'], [{ branchId: 2, view: 'out' }, '05690237774fccbb'], [{ productId: 9201 }, 'edd3b4a8feecacd4'],
  [{ movementId: 5, search: 'x' }, '5e2c009933c8e408'],
]
const OUT_AT_BASE = "('remove', 'sale', 'supplier_return', 'return_reversal', 'transfer_out', 'row_move_out', 'move_out', 'write_off', 'damage_out', 'replacement_out', 'out')"
const offDigest = (mod, filters) => {
  const q = mod.buildStockLedgerQuery(filters)
  const plan = mod.planStockLedgerKeyset(q, { d: '2026-10-05', i: '2026-10-05 08:15:05.000', id: 77 })
  const nullPlan = mod.planStockLedgerKeyset(q, { d: null, i: null, id: 5 })
  let text = JSON.stringify([q.whereSql, q.baseWhereSql, q.countSql, q.rowsSql, q.rowsSqlFromEnd, q.summarySql, q.leanSummarySql, q.rowsSqlWith('', 'offset', true), plan.rowsSql, plan.tailSql, nullPlan.rowsSql, q.params])
  for (const alias of ['m', 'mt', 'mn']) {
    text = text.replaceAll(JSON.stringify(mod.movementShelfQuantitySql(alias)).slice(1, -1), () => mod.movementSignedQuantitySql(alias))
    const isOut = mod.movementIsOutSql(alias)
    text = text.replaceAll(`NOT ${isOut}`, `${alias}.movement_type NOT IN ${OUT_AT_BASE}`).replaceAll(isOut, `${alias}.movement_type IN ${OUT_AT_BASE}`)
  }
  return require('node:crypto').createHash('sha256').update(text).digest('hex').slice(0, 16)
}
const offDrifts = (mod) => GOLDEN.filter(([filters, digest]) => offDigest(mod, filters) !== digest).length

async function compare(modOn, filters, label) {
  const diffs = []
  let compared = 0
  const same = (a, b, what) => { compared += 1; if (JSON.stringify(a) !== JSON.stringify(b)) diffs.push(`${label}: ${what}`) }
  const total = offsetBody(kernel, OFF, filters, 1, 25).total
  for (const pageSize of [1, 3, 7, 25]) {
    if (pageSize === 1 && total > 60) continue
    const pages = Math.max(1, Math.ceil(total / pageSize)) + 1
    for (let page = 1; page <= pages; page += 1) same(offsetBody(modOn, ON, filters, page, pageSize), offsetBody(kernel, OFF, filters, page, pageSize), `offset page ${page} of size ${pageSize}`)
    let cursorOff = null
    let cursorOn = null
    for (let page = 1; page <= pages; page += 1) {
      const a = await cursorBody(modOn, ON, filters, page, pageSize, cursorOn)
      const b = await cursorBody(kernel, OFF, filters, page, pageSize, cursorOff)
      same(a, b, `cursor page ${page} of size ${pageSize}`)
      if (!a.next_cursor || !b.next_cursor) break
      cursorOn = kernel.decodeStockLedgerCursor(a.next_cursor)
      cursorOff = kernel.decodeStockLedgerCursor(b.next_cursor)
    }
  }
  const refOn = modOn.buildStockLedgerQuery(filters, ON)
  const refOff = kernel.buildStockLedgerQuery(filters, OFF)
  same(db.prepare(refOn.countSql).bind(refOn.params).get(), db.prepare(refOff.countSql).bind(refOff.params).get(), 'the reference COUNT')
  same(db.prepare(refOn.summarySql).bind(refOn.params).get(), db.prepare(refOff.summarySql).bind(refOff.params).get(), 'the reference summary')
  return { diffs, compared }
}

const SEARCHES = {
  'name': 'Cream', 'name, two products': 'Fs ', 'barcode': '8802000000035', 'barcode part': '000005', 'barcode of an inactive product': '0000059', 'letters barcode': 'abc-lot',
  'snapshot name no longer on the product': 'Old Name', 'new name that no movement carries': 'New Name', 'deleted product name': 'Gone', 'khmer name': 'ក្រែម',
  'khmer digits read as the barcode': '៨៨០២០០០០០០០៣៥', 'percent typed literally': '100%', 'underscore typed literally': 'Under_S', 'a lone percent': '%', 'one letter': 'a', 'matches nothing': 'zzzz-nothing', 'two letters of a barcode': 'bc', 'text in a sku only, nothing': 'SHELF-77', 'a double quote in a barcode': 'Q"9', 'a NUL inside, nothing': '880\u0000200',
}
const SUPPLIER_IDS = { 'wide supplier': 71, 'id and name-only lots': 72, 'same name, other id': 74, 'one lot': 73, 'no lots': 75, 'unknown supplier': 999 }
const MATRIX = {}
MATRIX['everything (control: no filter)'] = {}
for (const [name, search] of Object.entries(SEARCHES)) MATRIX[`search ${name}`] = { search }
for (const [name, supplierId] of Object.entries(SUPPLIER_IDS)) MATRIX[`supplier ${name}`] = { supplierId }
MATRIX['search name + wide supplier'] = { search: 'Fs ', supplierId: 71 }
MATRIX['search barcode + id and name-only lots'] = { search: '88020000000', supplierId: 72 }
MATRIX['search matching nothing + wide supplier'] = { search: 'zzzz-nothing', supplierId: 71 }
MATRIX['wide supplier + branch 1'] = { supplierId: 71, branchId: 1 }
MATRIX['wide supplier + dates'] = { supplierId: 71, startDate: '2026-10-02', endDate: '2026-10-06' }
MATRIX['wide supplier + clock window'] = { supplierId: 71, startTime: '09:00', endTime: '18:00' }
MATRIX['search + branch 2 + dates'] = { search: 'Fs ', branchId: 2, startDate: '2026-10-01', endDate: '2026-10-07' }
MATRIX['search barcode + product'] = { search: '8802', productId: 9201 }
// The lists take a choice of branches since release 45 (branchIds).
MATRIX['wide supplier + chosen branch 2'] = { supplierId: 71, branchIds: [2] }
MATRIX['wide supplier + chosen branches 1 and 2 + dates'] = { supplierId: 71, branchIds: [1, 2], startDate: '2026-10-02', endDate: '2026-10-06' }
MATRIX['search + chosen branch 1'] = { search: 'Fs ', branchIds: [1] }
MATRIX['search + supplier + chosen branches 1 and 2'] = { search: '8802', supplierId: 72, branchIds: [1, 2] }
MATRIX['id and name-only lots + product'] = { supplierId: 72, productId: 9201 }
MATRIX['one movement by id + search'] = { search: 'Fs ', movementId: 5 }
const withViews = []
for (const [name, filters] of Object.entries(MATRIX)) for (const view of ['all', 'in', 'out']) withViews.push([`${name}, view ${view}`, { ...filters, view }])

const totalOf = (filters, options = OFF) => offsetBody(kernel, options, filters, 1, 25).total

async function main() {
  await check('fixture: both stored forms, lots of every attribution kind, movements with no lot and a gone lot, a deleted and an inactive product, NULL dates', async () => {
    const q = (sql) => db.prepare(sql).get().n
    assert.ok(TOTAL > 200, `ledger holds ${TOTAL} rows`)
    assert.ok(q("SELECT COUNT(*) AS n FROM inventory_movements WHERE created_at LIKE '%T%'") > 30)
    assert.ok(q("SELECT COUNT(*) AS n FROM inventory_movements WHERE created_at LIKE '% %'") > 30)
    assert.ok(q('SELECT COUNT(*) AS n FROM inventory_movements WHERE created_at IS NULL') >= 5)
    assert.ok(q('SELECT COUNT(*) AS n FROM inventory_movements WHERE batch_id IS NULL') > 20, 'movements with no lot')
    assert.equal(q(`SELECT COUNT(*) AS n FROM inventory_movements WHERE batch_id = ${GONE_LOT}`), 1, 'a movement whose lot row is gone')
    assert.ok(q('SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id = 9299') > 5, 'a deleted product still has movements')
    assert.ok(q('SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id = 9205') > 5, 'an inactive product has movements')
    assert.ok(q('SELECT COUNT(*) AS n FROM inventory_movements WHERE batch_id = 603') >= 2, 'movements on the lot with no received date')
    assert.ok(q('SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id = 9201 AND batch_id IN (601, 606)') >= 2, 'one product under two suppliers lots')
  })

  await check('fixture separates the sets: every filter below selects something, a strict subset where it should, and the wide and name-only suppliers differ', async () => {
    const all = totalOf({})
    const empty = /nothing|no lots|unknown|new name|lone percent|control/
    for (const [name, filters] of Object.entries(MATRIX)) if (!empty.test(name)) assert.ok(totalOf(filters) > 0, `${name} selects rows`)
    for (const filters of [{ supplierId: 71 }, { supplierId: 72 }, { supplierId: 74 }]) assert.ok(totalOf(filters) > 3 && totalOf(filters) < all)
    assert.equal(totalOf({ supplierId: 75 }), 0, 'a supplier with no lot')
    assert.equal(totalOf({ supplierId: 999 }), 0)
    assert.equal(totalOf({ search: 'zzzz-nothing' }), 0)
    assert.ok(totalOf({ supplierId: 72 }) > totalOf({ supplierId: 74 }) && totalOf({ supplierId: 74 }) > 0, 'two suppliers sharing a name share the name-only lots; only 72 owns id lots')
    assert.ok(totalOf({ supplierId: 71 }) !== totalOf({ supplierId: 72 }))
    assert.ok(totalOf({ search: '0000059' }) > 0, 'an inactive product is found by its barcode')
    assert.ok(totalOf({ search: 'Gone' }) > 0, 'a deleted product is found by the name its movements carry')
    assert.ok(totalOf({ search: 'Old Name' }) > 0 && totalOf({ search: 'New Name' }) === 0, 'the name on the movement matches, the product current name does not')
    assert.ok(totalOf({ search: '៨៨០២០០០០០០០៣៥' }) > 0, 'Khmer digits find the ASCII barcode')
    assert.ok(totalOf({ search: '100%' }) > 0 && totalOf({ search: '%' }) < all + 1, 'literal percent')
    const lotRows = (id) => db.prepare('SELECT COUNT(*) AS n FROM inventory_movements WHERE batch_id = ?').bind(id).get().n
    assert.ok(lotRows(603) > 0 && lotRows(612) > 0)
  })

  for (const [label, filters] of withViews) {
    await check(`ON equals OFF, every page and the cursor walk, sizes 1, 3, 7, 25: ${label}`, async () => {
      const result = await compare(kernel, filters, label)
      assert.deepEqual(result.diffs, [], `${result.diffs.length} of ${result.compared} responses differ`)
    })
  }

  await check('OFF is the statement set of the base commit, byte for byte (digests of every statement for ten filters, taken from the base source)', async () => {
    assert.equal(offDrifts(kernel), 0)
  })

  await check('OFF has no CTE and keeps the joins where a filter names p. or b.', async () => {
    for (const filters of [{ search: 'a' }, { supplierId: 71 }, { search: 'a', supplierId: 71, view: 'in' }, {}]) {
      const q = kernel.buildStockLedgerQuery(filters)
      const explicit = kernel.buildStockLedgerQuery(filters, { filterSets: false })
      for (const key of ['whereSql', 'baseWhereSql', 'countSql', 'rowsSql', 'summarySql', 'leanSummarySql']) assert.equal(q[key], explicit[key], key)
      assert.doesNotMatch(q.rowsSql, /ledger_codes|ledger_lots|MATERIALIZED/)
      assert.doesNotMatch(q.leanSummarySql, /ledger_codes|ledger_lots|MATERIALIZED/)
    }
    const searched = kernel.buildStockLedgerQuery({ search: 'a' })
    assert.match(searched.leanSummarySql, /LEFT JOIN products p/, 'OFF: a search still joins the product to every movement')
    assert.equal(kernel.buildStockLedgerQuery({ supplierId: 3 }).rowsSqlFromEnd, null)
  })

  await check('ON reads the movements alone: no join in the summary, none in the page walk or its window, joins only for the page rows; unfiltered requests are untouched', async () => {
    for (const filters of [{ search: 'a' }, { supplierId: 71 }, { search: '8802', supplierId: 72, view: 'out', branchId: 1 }]) {
      const q = kernel.buildStockLedgerQuery(filters, ON)
      assert.doesNotMatch(q.leanSummarySql, /JOIN/, 'summary')
      assert.equal((q.rowsSql.match(/LEFT JOIN/g) || []).length, 2, 'only the final page rows join their product and lot')
      assert.match(q.rowsSql, /WITH ledger_(codes|lots) AS MATERIALIZED/)
      assert.doesNotMatch(q.whereSql, /(?<![\w.])[pb]\.\w/)
      const plan = kernel.planStockLedgerKeyset(q, { d: '2026-10-05', i: '2026-10-05 08:15:05.000', id: 77 })
      assert.equal((plan.rowsSql.match(/LEFT JOIN/g) || []).length, 2, 'the cursor page too')
      if (filters.view === 'out') assert.notEqual(q.rowsSqlFromEnd, null, 'a filtered In or Out page can be counted from the oldest end')
    }
    for (const filters of [{}, { branchId: 1 }, { view: 'in' }, { startDate: '2026-10-02', endDate: '2026-10-05' }]) {
      const on = kernel.buildStockLedgerQuery(filters, ON)
      const off = kernel.buildStockLedgerQuery(filters, OFF)
      for (const key of ['whereSql', 'countSql', 'rowsSql', 'summarySql', 'leanSummarySql']) assert.equal(on[key], off[key], `${key}: no filter, no change`)
    }
  })

  await check('every typed value stays a bound parameter: nothing typed is in the SQL text', async () => {
    const hostile = "x') OR 1=1; DROP TABLE inventory_movements; --"
    const q = kernel.buildStockLedgerQuery({ search: hostile, supplierId: 71 }, ON)
    for (const sql of [q.countSql, q.rowsSql, q.summarySql, q.leanSummarySql]) assert.doesNotMatch(sql, /DROP TABLE|OR 1=1/)
    assert.deepEqual(Object.keys(q.params).sort(), ['search', 'searchCodes', 'supplierId'])
    assert.equal(totalOf({ search: hostile }, ON), 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get().n, TOTAL)
  })

  await check('plans: the lot set is read through the supplier indexes and the movements by the lot index; the barcode set is a scan of products once per statement for one or two letters, and comes from the code index from three on', async () => {
    const plan = (sql, params) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(params).all().map((row) => row.detail).join('\n')
    const supplier = kernel.buildStockLedgerQuery({ supplierId: 71 }, ON)
    const text = plan(supplier.leanSummarySql, supplier.params)
    assert.match(text, /idx_product_batches_supplier_received/)
    assert.match(text, /idx_product_batches_supplier_name_key/)
    assert.match(text, /idx_inventory_movements_batch/, `the movements are found by lot:\n${text}`)
    assert.doesNotMatch(text, /SCAN m(\s|$)/, 'and not by a scan of every movement')
    const search = kernel.buildStockLedgerQuery({ search: 'a' }, ON)
    const searchPlan = plan(search.leanSummarySql, search.params)
    assert.equal((searchPlan.match(/MATERIALIZE ledger_codes/g) || []).length, 1, searchPlan)
    assert.doesNotMatch(searchPlan, /SEARCH (p|products)\b.*(?:PRIMARY KEY|rowid)/, 'no per-movement product lookup')
    for (const typed of ['880', '៨៨០', 'a "b" c', '100%']) {
      const coded = kernel.buildStockLedgerQuery({ search: typed }, ON)
      const codedPlan = plan(coded.leanSummarySql, coded.params)
      assert.match(codedPlan, /SCAN products_fts_code VIRTUAL TABLE INDEX \d+:M/, codedPlan)
      assert.doesNotMatch(codedPlan, /(SCAN|SEARCH) products(\s|$)/, `${typed}: neither a pass over every product nor a lookup of each hit`)
    }
    const pageParams = { limit: 25, offset: 0 }
    const supplierPage = plan(supplier.rowsSql, { ...supplier.params, ...pageParams })
    assert.equal((supplierPage.match(/MATERIALIZE ledger_lots/g) || []).length, 1, 'the lot set is built once for the page statement')
    assert.equal((supplierPage.match(/SEARCH m USING INDEX idx_inventory_movements_batch/g) || []).length, 1, `only the ordered page walk reads the supplier's movements by lot; the page window and its skip count seek by date:\n${supplierPage}`)
    assert.equal((plan(search.rowsSql, { ...search.params, ...pageParams }).match(/MATERIALIZE ledger_codes/g) || []).length, 1, 'the barcode set is built once for the page statement')
  })

  const routeText = fs.readFileSync(path.join(root, 'src', 'routes', 'products.ts'), 'utf8').replace(/\r\n/g, '\n')
  const routeHandsSwitchToBuilder = (route) => {
    assert.match(route, /const filterSets = await readSwitch\(c\.env, 'ledger_filter_sets'\)/)
    assert.match(route, /movementId: Number\(query\.movementId\) \|\| 0,\n  \}, \{ filterSets \}\)/)
  }
  await check('the route reads the switch and hands it to the builder; the switch is a known one', async () => {
    routeHandsSwitchToBuilder(routeText)
    assert.match(sourceOf('readSwitches.ts'), /KNOWN_READ_SWITCHES = \[[^\]]*'ledger_filter_sets'/)
  })

  const MUTANTS = {
    'the id set takes active products only': (t) => t.replace("(${barcodeMatches.join(' OR ')}))`)", "rowid IN (SELECT id FROM products WHERE is_active = 1) AND (${barcodeMatches.join(' OR ')}))`)"),
    'the code index alone answers (a hit in the sku counts too)': (t) => t.replace("MATCH @searchCodes AND ' : 'id FROM products WHERE '}(${barcodeMatches.join(' OR ')})", "MATCH @searchCodes' : `id FROM products WHERE (${barcodeMatches.join(' OR ')})`}"),
    'the code index is asked for the typed digits only, not the ASCII ones': (t) => t.replace('codes.map((text)', '[search].map((text)'),
    'the code index is asked for two letters, which it cannot answer': (t) => t.replace('[...text].length >= 3', '[...text].length >= 2'),
    'the supplier set misses a lot with no received date': (t) => t.replace('WHERE supplier_id = @supplierId\n', 'WHERE supplier_id = @supplierId AND received_at IS NOT NULL\n'),
    'the supplier set misses the lots attributed by name only': (t) => t.replace('AND lower(trim(supplier_name)) = (SELECT lower(trim(name)) FROM suppliers WHERE id = @supplierId))`)', 'AND lower(trim(supplier_name)) = (SELECT lower(trim(name)) FROM suppliers WHERE id = @supplierId) AND 0)`)'),
    'a movement with no lot is kept under the supplier filter': (t) => t.replace('base.push(LOT_MEMBER)', "base.push('(m.batch_id IN (SELECT id FROM ledger_lots) OR m.batch_id IS NULL)')"),
    'a movement whose lot row is gone is kept under the supplier filter': (t) => t.replace('base.push(LOT_MEMBER)', "base.push('(m.batch_id IN (SELECT id FROM ledger_lots) OR m.batch_id NOT IN (SELECT id FROM product_batches))')"),
    'the page window walks every movement of the supplier lots (no unary plus)': (t) => t.replace('clause === LOT_MEMBER ? `+${LOT_MEMBER}` : clause', 'clause'),
    'a movement of a deleted product is dropped by the search': (t) => t.replace("OR m.product_id IN (SELECT id FROM ledger_codes))`)", "OR m.product_id IN (SELECT id FROM ledger_codes)) AND m.product_id IN (SELECT id FROM products)`)"),
    'the summary is computed from the newest page of movements, not the whole filtered set': (t) => t.replace("COUNT(*) AS total${joined ? LEDGER_FROM : MOVEMENT_ONLY_FROM}\n    ${baseWhereSql}", "COUNT(*) AS total${joined ? LEDGER_FROM : MOVEMENT_ONLY_FROM}\n    ${baseWhereSql ? baseWhereSql + ' AND' : 'WHERE'} m.id IN (SELECT id FROM inventory_movements ORDER BY id DESC LIMIT 25)"),
    'the product set is capped': (t) => t.replace("(${barcodeMatches.join(' OR ')}))`)", "(${barcodeMatches.join(' OR ')}) ORDER BY id LIMIT 3)`)"),
    'the lot set is capped': (t) => t.replace('ledger_lots AS MATERIALIZED (\n      SELECT id FROM product_batches', 'ledger_lots AS MATERIALIZED (SELECT id FROM (\n      SELECT id FROM product_batches').replace('WHERE id = @supplierId))`)', 'WHERE id = @supplierId)) ORDER BY id LIMIT 2)`)'),
    'the switch is ignored by the builder (the id sets are built with it OFF)': (t) => t.replaceAll('if (options.filterSets) {', 'if (true) {'),
    'the joins are kept in the walk (the lean form is lost)': (t) => t.replace('const from = bare ? MOVEMENT_ONLY_FROM : LEDGER_FROM', 'const from = LEDGER_FROM').replace('${lean ? MOVEMENT_ONLY_FROM : from}', '${from}'),
  }
  for (const [name, mutate] of Object.entries(MUTANTS)) {
    await check(`mutant turns the comparison red: ${name}`, async () => {
      let mutated
      try { mutated = load('stockLedgerQuery.ts', mutate) } catch (error) { assert.fail(`the mutant did not build: ${String(error.message).slice(0, 300)}`) }
      const shapeRed = (mod) => {
        const q = mod.buildStockLedgerQuery({ search: 'a' }, ON)
        const s = mod.buildStockLedgerQuery({ supplierId: 71 }, ON)
        const lotWalks = db.prepare(`EXPLAIN QUERY PLAN ${s.rowsSql}`).bind({ ...s.params, limit: 25, offset: 0 }).all().filter((row) => /SEARCH m USING INDEX idx_inventory_movements_batch/.test(row.detail)).length
        return /JOIN/.test(q.leanSummarySql) || (q.rowsSql.match(/LEFT JOIN/g) || []).length !== 2 || lotWalks !== 1 || offDrifts(mod) > 0
      }
      assert.equal(shapeRed(kernel), false, 'control: the real statements pass the shape check')
      let red = shapeRed(mutated)
      for (const [label, filters] of withViews) {
        if (red) break
        try { red = (await compare(mutated, filters, label)).diffs.length > 0 } catch { red = true }
      }
      assert.ok(red, 'no request in the matrix and no shape check tells the mutant from the real statement')
    })
  }
  await check('mutant: the switch ignored by the route turns the route check red', async () => {
    const ignored = routeText.replace('\n  }, { filterSets })', '\n  })')
    assert.notEqual(ignored, routeText, 'the mutation must change the route text')
    assert.doesNotThrow(() => routeHandsSwitchToBuilder(routeText), 'control: the real route passes the route check')
    assert.throws(() => routeHandsSwitchToBuilder(ignored), assert.AssertionError, 'the route check must go red on the edited route')
  })

  console.log(`\n${passed} stock ledger filter-set checks passed (${TOTAL} movements, ${withViews.length} filter x view combinations)`)
}

main().catch((error) => { console.error(error && error.stack || error); process.exitCode = 1 })
