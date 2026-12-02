// GET /api/inventory/summary (the Supplier Return picker): the route answers the pre-6.0.3198 rows (the statement of 32cbe34c0, frozen here) with the nine all-time sales money
// columns stripped, for the store-wide read and for ?branchId=1, over a fixture with sales, a return, two branches, inactive products (one holding stock) and a product with no cost.
// Mutants planted and killed: the unknown-cost flag of the store-wide read, the branch quantity default of the branch read.
//
// Run: node scripts/test-inventory-summary-route-pure.cjs
const assert = require('node:assert/strict')
const { createInvApp } = require('./harness/inv-app.cjs')

let checks = 0
function check(label, cond) { assert.ok(cond, `FAIL: ${label}`); checks++; console.log(`  ok  ${label}`) }

const REMOVED = ['qty_sold', 'store_discount_usd', 'store_discount_khr', 'membership_discount_usd', 'membership_discount_khr', 'revenue_usd', 'revenue_khr', 'cogs_usd', 'cogs_khr']

function seed(raw, seedStockFixture) {
  seedStockFixture(raw.db, () => {
    // legacy rows: an inactive product that still holds stock (the guards forbid creating one today)
    for (const name of ['product_insert_stock_0242', 'branch_stock_insert_active_0242']) raw.db.exec(`DROP TRIGGER IF EXISTS ${name}`)
    const product = (id, name, { stock = 5, active = 1, cost = 4, purchase = null } = {}) => raw.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,purchase_price_usd,purchase_price_khr,is_active,created_at,updated_at)
      VALUES(?,?,?,?,'Alpha','Face',?,3,9.5,38000,?,?,?,?,?,'2026-09-05 08:00:00','2026-09-05 08:00:00')`).run([id, name, `SKU${id}`, `88500000${id}`, stock, cost, cost == null ? null : cost * 4000, purchase, purchase == null ? null : purchase * 4000, active])
    product(100, 'Aloe Gel')
    product(101, 'aloe gel', { stock: 2, purchase: 3 })
    product(102, 'Berry Balm', { stock: 0 })
    product(103, 'Cocoa Butter', { stock: 7, cost: null })
    product(104, 'Dew Mist', { stock: 3, active: 0 })
    product(105, 'Eye Pencil', { stock: 0, active: 0 })
    product(106, 'Face Wash', { stock: 9 })
    const stock = (id, branch, quantity) => raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)').run([id, branch, quantity])
    stock(100, 1, 3); stock(100, 2, 2); stock(101, 1, 2); stock(103, 2, 7); stock(104, 1, 3); stock(106, 1, 4); stock(106, 2, 5)
    raw.prepare(`INSERT INTO sales(id,branch_id,sale_status,created_at,subtotal_usd,subtotal_khr,total_usd,total_khr) VALUES(900,1,'completed','2026-09-06 03:00:00',19,76000,19,76000)`).run()
    raw.prepare(`INSERT INTO sale_items(sale_id,product_id,branch_id,quantity,applied_price_usd,applied_price_khr,total_usd,total_khr,cost_price_usd,cost_price_khr) VALUES(900,100,1,2,9.5,38000,19,76000,4,16000)`).run()
    raw.prepare(`INSERT INTO sales(id,branch_id,sale_status,created_at,subtotal_usd,subtotal_khr,total_usd,total_khr) VALUES(901,2,'completed','2026-09-07 03:00:00',9.5,38000,9.5,38000)`).run()
    raw.prepare(`INSERT INTO sale_items(sale_id,product_id,branch_id,quantity,applied_price_usd,applied_price_khr,total_usd,total_khr,cost_price_usd,cost_price_khr) VALUES(901,106,2,1,9.5,38000,9.5,38000,4,16000)`).run()
    raw.prepare(`INSERT INTO returns(id,sale_id,branch_id,status,return_scope,created_at) VALUES(950,900,1,'completed','customer','2026-09-08 03:00:00')`).run()
    raw.prepare(`INSERT INTO return_items(return_id,product_id,branch_id,quantity,total_usd,total_khr,cost_price_usd,cost_price_khr,return_to_stock,stock_action) VALUES(950,100,1,1,9.5,38000,4,16000,1,'restock')`).run()
  })
}

const MOUNT = { '/api/inventory': 'routes/inventory.ts' }
const app = createInvApp({ mount: MOUNT, seed })

// The two statements as 32cbe34c0 ran them (the sales ledger join kept, so the columns the route no longer returns are still computed here and then stripped).
const stockUnitCostSql = (currency) => `CASE WHEN p.purchase_price_${currency} > 0 THEN p.purchase_price_${currency} ELSE p.cost_price_${currency} END`
const stockValueSql = (currency, quantity) => `CASE WHEN ${stockUnitCostSql(currency)} IS NULL AND ${quantity} <> 0 THEN NULL ELSE ${quantity} * COALESCE(${stockUnitCostSql(currency)}, 0) END`
const stockValueUnknownSql = (quantity) => `CASE WHEN ${stockUnitCostSql('usd')} IS NULL AND ${quantity} > 0 THEN 1 ELSE 0 END`
const FIN = ['qty_sold', 'store_discount_usd', 'store_discount_khr', 'membership_discount_usd', 'membership_discount_khr', 'revenue_usd', 'revenue_khr', 'cogs_usd', 'cogs_khr']
  .map((column) => `COALESCE(fin.${column}, 0) AS ${column}`).join(',\n        ')
const BSJ = `LEFT JOIN (
        SELECT bs2.product_id,
               json_group_array(json_object('branch_id', bs2.branch_id, 'branch_name', b2.name, 'quantity', bs2.quantity, 'branch_role', b2.role, 'branch_active', b2.is_active)) AS branch_stock_json
        FROM branch_stock bs2
        JOIN branches b2 ON b2.id = bs2.branch_id
        GROUP BY bs2.product_id
      ) bsj ON bsj.product_id = p.id`
function oldRows(branchId) {
  const { buildProductSalesLedgerSql } = app.load('lib/productSalesLedger.ts')
  const { productHasStockSql } = app.load('lib/productStockGuard.ts')
  const sql = branchId
    ? `SELECT p.*, COALESCE(bs.quantity, 0) AS display_quantity,
        ${stockValueSql('usd', 'COALESCE(bs.quantity, 0)')} AS stock_value_usd, ${stockValueSql('khr', 'COALESCE(bs.quantity, 0)')} AS stock_value_khr,
        ${stockValueUnknownSql('COALESCE(bs.quantity, 0)')} AS stock_value_unknown,
        ${FIN},
        COALESCE(bsj.branch_stock_json, '[]') AS branch_stock_json
      FROM products p
      LEFT JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = @branchId
      ${BSJ}
      LEFT JOIN (${buildProductSalesLedgerSql({ branchScoped: true })}) fin ON fin.product_id = p.id
      WHERE (p.is_active = 1 OR ${productHasStockSql('p')})
      ORDER BY lower(p.name) ASC`
    : `SELECT p.*, p.stock_quantity AS display_quantity,
      ${stockValueSql('usd', 'COALESCE(p.stock_quantity, 0)')} AS stock_value_usd, ${stockValueSql('khr', 'COALESCE(p.stock_quantity, 0)')} AS stock_value_khr,
      ${stockValueUnknownSql('COALESCE(p.stock_quantity, 0)')} AS stock_value_unknown,
      ${FIN},
      COALESCE(bsj.branch_stock_json, '[]') AS branch_stock_json
    FROM products p
    ${BSJ}
    LEFT JOIN (${buildProductSalesLedgerSql()}) fin ON fin.product_id = p.id
    WHERE (p.is_active = 1 OR ${productHasStockSql('p')})
    ORDER BY lower(p.name) ASC`
  const rows = app.raw.prepare(sql).all(branchId ? { branchId } : {})
  return rows.map((row) => {
    const { cost_review_key, branch_stock_json, ...product } = row
    const stripped = Object.fromEntries(Object.entries(product).filter(([key]) => !REMOVED.includes(key)))
    return { row, shaped: { ...stripped, cost_needs_review: Boolean(cost_review_key), branch_stock: JSON.parse(String(branch_stock_json || '[]')) } }
  })
}

async function compare(candidate, url, branchId) {
  const expected = oldRows(branchId)
  const got = await candidate.get(url)
  return { expected, got }
}

;(async () => {
  for (const [url, branchId] of [['/api/inventory/summary', 0], ['/api/inventory/summary?branchId=1', 1], ['/api/inventory/summary?branchId=2', 2]]) {
    const { expected, got } = await compare(app, url, branchId)
    check(`${url}: status 200 and one row per population product`, got.status === 200 && got.json.length === expected.length && expected.length === 6)
    check(`${url}: no row carries a removed sales money field`, got.json.every((row) => REMOVED.every((key) => !Object.hasOwn(row, key))))
    check(`${url}: every row has exactly the key set of the old row minus the nine`, got.json.every((row, index) => JSON.stringify(Object.keys(row).sort()) === JSON.stringify(Object.keys(expected[index].shaped).sort())))
    check(`${url}: the rows deep-equal the old statement's rows with the nine columns stripped`, (() => { try { assert.deepEqual(got.json, JSON.parse(JSON.stringify(expected.map((entry) => entry.shaped)))); return true } catch { return false } })())
    check(`${url}: control: the old statement did compute sales money for the sold product`, expected.some((entry) => Number(entry.row.revenue_usd) > 0 && Number(entry.row.qty_sold) > 0))
  }
  const store = (await app.get('/api/inventory/summary')).json
  check('control: an inactive product holding stock is listed, an inactive one without stock is not', store.some((row) => row.id === 104) && !store.some((row) => row.id === 105))
  check('control: the product without a cost is flagged unknown', store.find((row) => row.id === 103).stock_value_unknown === 1)

  const MUTANTS = [
    ['the unknown-cost flag of the store-wide read', '/api/inventory/summary', 0, "${stockValueUnknownSql('COALESCE(p.stock_quantity, 0)')} AS stock_value_unknown", '0 AS stock_value_unknown'],
    ['the branch quantity default of the branch read', '/api/inventory/summary?branchId=1', 1, "COALESCE(bs.quantity, 0) AS display_quantity", 'COALESCE(bs.quantity, 1) AS display_quantity'],
  ]
  for (const [label, url, branchId, from, to] of MUTANTS) {
    const mutant = createInvApp({ mount: MOUNT, seed, sourceEdits: { 'routes/inventory.ts': [[from, to]] } })
    const got = await mutant.get(url)
    const expected = oldRows(branchId)
    let equal
    try { assert.deepEqual(got.json, JSON.parse(JSON.stringify(expected.map((entry) => entry.shaped)))); equal = true } catch { equal = false }
    check(`mutant killed: ${label}`, !equal)
  }
  console.log(`\n${checks} checks passed`)
})().catch((e) => { console.error(e); process.exit(1) })
