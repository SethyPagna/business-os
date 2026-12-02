'use strict'
// GET /api/products/zero-quantity-candidates reads only the products whose stock_quantity cache is 0 and asks "any non-zero lot" once, from the partial index
// idx_branch_batch_stock_nonzero (migration 0330), instead of per product from the whole of branch_batch_stock. It must list exactly the products, columns and
// order the old statement listed: the old statement (HAVING NOT productHasStockSql()) is written out here and run on the same fixture.
// The fixture separates a wrong fold: stock only in a non-zero lot, only in a zero lot, a damaged lot, stock in another branch, a cache
// that says stock, an inactive product, a group parent, a lot with no variant, a branch row at zero and a product that never had a row anywhere.
// Run (from cloudflare/): node scripts/test-zero-quantity-candidates-pure.cjs
// Mutation hooks: ZERO_QTY_SOURCE points at another copy of routes/products.ts.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const root = path.join(__dirname, '..')
const source = fs.readFileSync(process.env.ZERO_QTY_SOURCE || path.join(root, 'src', 'routes', 'products.ts'), 'utf8')
const guardJs = ts.transpileModule(fs.readFileSync(path.join(root, 'src', 'lib', 'productStockGuard.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const guard = { exports: {} }
new Function('module', 'exports', 'require', guardJs)(guard, guard.exports, require)
const productHasStockSql = guard.exports.productHasStockSql

const constant = /const ZERO_QUANTITY_NO_STOCK_HAVING_SQL = `([^`]*)`/.exec(source)
assert.ok(constant, 'the Worker defines ZERO_QUANTITY_NO_STOCK_HAVING_SQL as one plain template')
const route = /\/\/ Cache vs\. live-sum agreement[\s\S]*?\.prepare\(`(\s*SELECT\s+p\.id, p\.name, p\.barcode, p\.sku, p\.created_at,[\s\S]*?)`\)\s*\.all<\{/.exec(source)
assert.ok(route, 'the route statement is found')
const NEW_SQL = route[1].replace('${ZERO_QUANTITY_NO_STOCK_HAVING_SQL}', constant[1])
assert.ok(!NEW_SQL.includes('${'), 'no other template part is left in the route statement')

const OLD_SQL = `
      SELECT
        p.id, p.name, p.barcode, p.sku, p.created_at,
        p.stock_quantity AS cachedQuantity,
        COALESCE(SUM(bs.quantity), 0) AS liveQuantity,
        COUNT(bs.id) AS branchStockRowCount,
        (SELECT MAX(created_at) FROM inventory_movements im WHERE im.product_id = p.id) AS lastMovementAt
      FROM products p
      LEFT JOIN branch_stock bs ON bs.product_id = p.id
      WHERE p.is_active = 1 AND COALESCE(p.is_group, 0) = 0
      GROUP BY p.id
      HAVING NOT ${productHasStockSql()}
    `

const db = openDb(loadAll())
let batchId = 0
const lot = (product, branch, quantity, variant = product) => {
  batchId += 1
  db.prepare('INSERT INTO product_batches (id,variant_product_id,batch_key,lot_code,received_at,is_active) VALUES (?,?,?,?,?,1)').run([batchId, variant, `k${batchId}`, `L${batchId}`, '2026-09-01'])
  db.prepare('INSERT INTO branch_batch_stock (batch_id,branch_id,quantity) VALUES (?,?,?)').run([batchId, branch, quantity])
}
const product = (id, over = {}) => {
  const p = { name: `P${id}`, active: 1, group: 0, cache: 0, ...over }
  db.prepare('INSERT INTO products (id,name,barcode,sku,unit,is_active,is_group,stock_quantity,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run([id, p.name, `100${id}`, `S${id}`, 'pcs', p.active, p.group, p.cache, '2026-01-01 00:00:00'])
}
seedStockFixture(db, () => {
  db.exec(`INSERT INTO branches (id,name,is_active) VALUES (1,'Shop',1), (2,'Warehouse',1)`)
  for (let id = 1; id <= 16; id += 1) product(id)
  product(17, { active: 0 }); product(18, { group: 1 }); product(19, { cache: 3 }); product(20, { cache: 3 })
  lot(1, 1, 5)                        // 1 stock only in a non-zero lot
  lot(2, 1, 0)                        // 2 only in a zero lot: a candidate
  db.prepare('INSERT INTO branch_stock (product_id,branch_id,quantity) VALUES (3,1,0)').run() // 3 a branch row at zero: a candidate with one row
  db.prepare('INSERT INTO branch_stock (product_id,branch_id,quantity) VALUES (4,2,7)').run() // 4 stock in the other branch
  db.prepare("INSERT INTO damaged_stock_lots (product_id,product_name,branch_id,quantity,quantity_remaining,condition_tag,source) VALUES (5,'P5',1,2,2,'damaged','remove')").run() // 5 a damaged lot
  db.prepare("INSERT INTO damaged_stock_lots (product_id,product_name,branch_id,quantity,quantity_remaining,condition_tag,source) VALUES (6,'P6',1,2,0,'damaged','remove')").run() // 6 a spent damaged lot: a candidate
  lot(7, 2, 4)                        // 7 a non-zero lot in the other branch
  lot(8, 1, 0); lot(8, 2, 0)          // 8 two zero lots: a candidate
  lot(9, 1, 0); lot(9, 2, 6)          // 9 one zero and one non-zero lot
  lot(11, 1, 0, 11)                   // 11 zero lot: a candidate
  db.prepare('INSERT INTO branch_stock (product_id,branch_id,quantity) VALUES (12,1,0), (12,2,0)').run() // 12 two zero rows: a candidate with two
  db.prepare('INSERT INTO branch_stock (product_id,branch_id,quantity) VALUES (13,1,2)').run(); db.prepare('UPDATE branch_stock SET quantity = 0 WHERE product_id = 13').run() // 13 emptied: a candidate
  lot(18, 1, 5); lot(19, 1, 5)       // a group and a cached product with lots stay out through their own tests (an inactive product cannot hold stock)
  for (const [id, at] of [[2, '2026-02-01 10:00:00'], [3, '2026-03-01 10:00:00'], [3, '2026-04-01 10:00:00'], [12, '2026-05-01 10:00:00'], [14, '2026-06-01 10:00:00']]) {
    db.prepare("INSERT INTO inventory_movements (product_id,product_name,branch_id,branch_name,movement_type,quantity,created_at) VALUES (?, 'x', 1, 'Shop', 'add', 1, ?)").run([id, at])
  }
})
// a negative lot quantity cannot exist: branch_batch_stock carries CHECK (quantity >= 0) (migration 0058), so `<> 0` and `> 0` agree on stored rows

const run = (sql) => db.prepare(sql).all().map((r) => ({ ...r }))
const ids = (rows) => rows.map((r) => r.id).sort((a, b) => a - b)
let passed = 0
const check = (name, fn) => { fn(); passed += 1; console.log(`PASS ${name}`) }

check('the fixture holds the cases that make a wrong fold differ', () => {
  const old = ids(run(OLD_SQL))
  for (const stocked of [1, 4, 5, 7, 9, 17, 18, 19, 20]) assert.equal(old.includes(stocked), false, `product ${stocked} has stock or is out of scope`)
  for (const listed of [2, 3, 6, 8, 10, 11, 12, 13, 14, 16]) assert.equal(old.includes(listed), true, `product ${listed} is a candidate`)
  assert.throws(() => seedStockFixture(db, () => db.prepare('UPDATE branch_batch_stock SET quantity = -1 WHERE batch_id = 1').run()), /CHECK/)
})

check('the new statement lists the same products with the same columns as the old statement', () => {
  assert.deepEqual(run(NEW_SQL).sort((a, b) => a.id - b.id), run(OLD_SQL).sort((a, b) => a.id - b.id))
})

check('a non-zero lot, a damaged lot, a row in the other branch, a cache above zero, an inactive and a group product each keep a product out; zero rows and a spent lot do not', () => {
  const got = ids(run(NEW_SQL))
  for (const out of [1, 4, 5, 7, 9, 17, 18, 19, 20]) assert.equal(got.includes(out), false, `product ${out} is not a candidate`)
  for (const inn of [2, 3, 6, 8, 11, 12, 13]) assert.equal(got.includes(inn), true, `product ${inn} is a candidate`)
  const byId = new Map(run(NEW_SQL).map((r) => [r.id, r]))
  assert.equal(byId.get(12).branchStockRowCount, 2)
  assert.equal(byId.get(14).branchStockRowCount, 0, 'never stocked')
  assert.equal(byId.get(3).lastMovementAt, '2026-04-01 10:00:00')
  assert.equal(byId.get(16).lastMovementAt, null)
})

check('the lot question is answered from the partial index: the plan names it and has no scan of branch_batch_stock', () => {
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${NEW_SQL}`).all().map((r) => r.detail).join(' | ')
  assert.match(plan, /SCAN bbs USING (COVERING )?INDEX idx_branch_batch_stock_nonzero/, plan)
  assert.doesNotMatch(plan, /USING (COVERING )?INDEX idx_branch_batch_stock_branch_qty/, plan)
})

check('the Worker states the lot test once, through the index, and the migration index is the partial one this statement needs', () => {
  assert.equal(source.split('INDEXED BY idx_branch_batch_stock_nonzero').length - 1, 1)
  const entry = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_branch_batch_stock_nonzero'").get()
  assert.match(entry.sql, /branch_batch_stock \(batch_id\) WHERE quantity <> 0/)
})

check('mutants: dropping the branch, lot or damaged-lot test of the HAVING fragment, or a lot test that never matches, changes the list (each source has a product only it keeps out)', () => {
  const want = run(OLD_SQL).sort((a, b) => a.id - b.id)
  const fragment = constant[1]
  const clauses = fragment.split(/\r?\n {2}AND /)
  assert.equal(clauses.length, 3, 'the fragment is the branch, lot and damaged-lot tests')
  const run3 = (having) => run(route[1].replace('${ZERO_QUANTITY_NO_STOCK_HAVING_SQL}', having)).sort((a, b) => a.id - b.id)
  assert.deepEqual(run3(fragment), want, 'control: the unmutated fragment equals productHasStockSql')
  const kept = (drop) => clauses.filter((_, i) => i !== drop).join('\n AND ')
  const mutants = {
    'branch units not tested (stock in the other branch counts as none)': { drop: 0, victims: [4] },
    'dated lot not tested (a non-zero lot counts as none)': { drop: 1, victims: [1, 7, 9] },
    'damaged lot not tested (a held-aside lot counts as none)': { drop: 2, victims: [5] },
  }
  for (const [label, { drop, victims }] of Object.entries(mutants)) {
    const got = run3(kept(drop))
    assert.notDeepEqual(got, want, `${label}: the list must differ`)
    for (const id of victims) assert.equal(got.some((r) => r.id === id), true, `${label}: product ${id} wrongly listed`)
  }
  const neverMatchingLotTest = fragment.replace('WHERE bbs.quantity <> 0', 'WHERE bbs.quantity <> 0 AND bbs.batch_id < 0')
  assert.notEqual(neverMatchingLotTest, fragment, 'the lot test text is found')
  assert.notDeepEqual(run3(neverMatchingLotTest), want, 'a lot test that never matches lists products with stock')
})

console.log(`${passed} zero-quantity candidate checks passed`)
