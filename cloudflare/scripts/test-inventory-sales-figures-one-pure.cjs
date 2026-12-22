// GET /api/inventory/products/:id/sales-figures: one product's sales figures for the details window of a list read without them.
// For every product and every branch / date window the list is asked, the eleven figures must equal that product's row of the list read with ?salesFigures=1 (the same ledger read), in both states of inventory_seek.
// A user without product_cost_view gets no cost-type figure; a missing id is 404, a malformed id or window is 400.
// Mutants planted and killed: another product's figures, the branch and date window dropped, a figure key dropped, a cost figure reaching a user without product_cost_view, a missing product answered as success.
//
// Run: node scripts/test-inventory-sales-figures-one-pure.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const { createInvApp } = require(path.join(__dirname, '..', 'scripts/harness/inv-app.cjs'))

let checks = 0
function check(label, cond) { assert.ok(cond, `FAIL: ${label}`); checks++; console.log(`  ok  ${label}`) }

const SALES_KEYS = ['qty_sold', 'revenue_usd', 'revenue_khr', 'cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd',
  'store_discount_usd', 'store_discount_khr', 'membership_discount_usd', 'membership_discount_khr']
const COST_KEYS = ['cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd']
const IDS = [1, 2, 3, 4]
const WINDOWS = ['', 'branchId=1', 'branchId=2', 'startDate=2026-09-05&endDate=2026-09-05', 'branchId=1&startDate=2026-09-05&endDate=2026-09-05', 'startDate=2026-09-01', 'endDate=2026-08-31']

function seed(raw, seedStockFixture) {
  seedStockFixture(raw.db, () => {
    const product = (id, name, stock, cost) => {
      raw.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,created_at,updated_at)
        VALUES(?,?,?,?,'Alpha','Face',?,3,10,40000,?,?,1,'2026-09-01 08:00:00','2026-09-01 08:00:00')`).run([id, name, `SKU${id}`, `99900${id}`, stock, cost, cost == null ? null : cost * 4000])
      if (stock > 0) raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)').run([id, 1 + (id % 2), stock])
    }
    product(1, 'Serum Gold', 9, 3)
    product(2, 'Serum Rose', 2, 4)
    product(3, 'Toner Mist', 9, 5)
    product(4, 'Balm Plain', 0, null)
    const sale = (id, branch, status, at, subtotal, discount, membership) => raw.prepare(`INSERT INTO sales(id,receipt_number,branch_id,sale_status,created_at,subtotal_usd,subtotal_khr,discount_usd,discount_khr,membership_discount_usd,membership_discount_khr)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run([id, `R${id}`, branch, status, at, subtotal, subtotal * 4000, discount, discount * 4000, membership, membership * 4000])
    const line = (id, saleId, productId, branch, qty, total, cost) => raw.prepare(`INSERT INTO sale_items(id,sale_id,product_id,branch_id,quantity,total_usd,total_khr,cost_price_usd,cost_price_khr)
      VALUES(?,?,?,?,?,?,?,?,?)`).run([id, saleId, productId, branch, qty, total, total * 4000, cost, cost == null ? null : cost * 4000])
    sale(1, 1, 'completed', '2026-09-05 03:00:00', 20, 0, 0); line(1, 1, 1, 1, 2, 20, 3)
    sale(2, 1, 'completed', '2026-09-05 04:00:00', 12, 2, 0); line(2, 2, 2, 1, 1, 12, 4)
    sale(3, 2, 'completed', '2026-09-05 05:00:00', 10, 0, 1.5); line(3, 3, 3, 2, 1, 10, 5)
    sale(4, 1, 'cancelled', '2026-09-05 06:00:00', 40, 0, 0); line(4, 4, 1, 1, 4, 40, 3)
    sale(5, 1, 'completed', '2026-08-01 06:00:00', 50, 0, 0); line(5, 5, 1, 1, 5, 50, 3)
    sale(6, 1, 'completed', '2026-09-05 07:00:00', 7, 0, 0); line(6, 6, 4, 1, 1, 7, null)
  })
}

const makeApp = (sourceEdits = {}, on = false) => {
  const app = createInvApp({ mount: { '/api/inventory': 'routes/inventory.ts' }, seed, sourceEdits })
  if (on) app.setSwitch('inventory_seek', 'on')
  return app
}
const reader = (app) => ({ ...app.users.admin, role_code: 'employee', permissions: '{"inventory":true}', role_permissions: '{"inventory":true}' })

async function read(app, url) {
  app.clearCaches()
  try { return await app.get(url) } catch (error) { return { status: 500, json: { error: String(error && error.message) } } }
}
const pick = (row) => Object.fromEntries(SALES_KEYS.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]))
const withWindow = (shape) => (shape ? `&${shape}` : '')

async function mismatches(app) {
  const bad = []
  for (const shape of WINDOWS) {
    const list = await read(app, `/api/inventory/products/search?page=1&pageSize=50&salesFigures=1${withWindow(shape)}`)
    for (const id of IDS) {
      const listed = list.json.items.find((row) => row.id === id)
      const one = await read(app, `/api/inventory/products/${id}/sales-figures${shape ? `?${shape}` : ''}`)
      if (!listed) continue
      const { id: answeredId, ...figures } = one.json
      if (one.status !== 200 || answeredId !== id || JSON.stringify(figures) !== JSON.stringify(pick(listed))) bad.push(`${id}?${shape}`)
    }
  }
  return bad
}

;(async () => {
  const offApp = makeApp()
  const onApp = makeApp({}, true)
  for (const [name, app] of [['switch OFF', offApp], ['switch ON', onApp]]) {
    const bad = await mismatches(app)
    if (bad.length) console.log(bad.slice(0, 8))
    check(`${name}: each product's eleven figures equal its row of the figures list (${IDS.length} products x ${WINDOWS.length} branch and date windows)`, bad.length === 0)
  }

  const whole = (await read(onApp, '/api/inventory/products/1/sales-figures')).json
  check('control: product 1 over all time is the hand-computed ledger (the cancelled sale is left out)', JSON.stringify(whole) === JSON.stringify({ id: 1, qty_sold: 7, revenue_usd: 70, revenue_khr: 280000, cogs_usd: 21, cogs_khr: 84000, cogs_unknown_lines: 0, profit_usd: 49,
    store_discount_usd: 0, store_discount_khr: 0, membership_discount_usd: 0, membership_discount_khr: 0 }))
  check('control: the date window and the branch change the answer', (await read(onApp, '/api/inventory/products/1/sales-figures?startDate=2026-09-05&endDate=2026-09-05')).json.qty_sold === 2
    && (await read(onApp, '/api/inventory/products/1/sales-figures?branchId=2')).json.qty_sold === 0)
  check('control: a sold line without a recorded cost is counted as unknown', (await read(onApp, '/api/inventory/products/4/sales-figures')).json.cogs_unknown_lines === 1)

  onApp.setUser(reader(onApp))
  const noCost = (await read(onApp, '/api/inventory/products/1/sales-figures')).json
  onApp.setUser(onApp.users.admin)
  check('no product_cost_view: cost-type figures are removed, the others stay', COST_KEYS.every((key) => !Object.hasOwn(noCost, key))
    && ['qty_sold', 'revenue_usd', 'revenue_khr', 'store_discount_usd', 'membership_discount_khr'].every((key) => Object.hasOwn(noCost, key)))

  const missing = await read(onApp, '/api/inventory/products/999/sales-figures')
  check('a product that does not exist is 404 with no figures', missing.status === 404 && SALES_KEYS.every((key) => !Object.hasOwn(missing.json, key)))
  for (const bad of ['abc', '0', '-1', '1.5']) check(`a malformed id (${bad}) is 400`, (await read(onApp, `/api/inventory/products/${bad}/sales-figures`)).status === 400)
  check('a window that ends before it starts is 400', (await read(onApp, '/api/inventory/products/1/sales-figures?createdFrom=2026-09-06T00:00:00.000Z&createdTo=2026-09-05T00:00:00.000Z')).status === 400)

  onApp.clearCaches()
  const mark = onApp.mark()
  await onApp.get('/api/inventory/products/1/sales-figures')
  check('one read of the sales ledger and no list read', onApp.since(mark).filter((sql) => /ledger AS \(/.test(sql)).length === 1 && !onApp.since(mark).some((sql) => /paginate|matched AS/.test(sql)))

  const MUTANTS = [
    ['another product answers', { 'routes/inventory.ts': [['const row: Record<string, unknown> = { id }', 'const row: Record<string, unknown> = { id: 1 }']] }],
    ['the branch and date window are dropped', { 'routes/inventory.ts': [['await attachInventoryProductMetrics(db, [row], query, true)', 'await attachInventoryProductMetrics(db, [row], {}, true)']] }],
    ['a figure key is dropped', { 'routes/inventory.ts': [["'membership_discount_usd', 'membership_discount_khr'] as const", "'membership_discount_usd'] as const"]] }],
    ['the figures are not asked of the ledger', { 'routes/inventory.ts': [['await attachInventoryProductMetrics(db, [row], query, true)', 'await attachInventoryProductMetrics(db, [row], query, false)']] }],
  ]
  for (const [label, edits] of MUTANTS) check(`mutant killed: ${label}`, (await mismatches(makeApp(edits, true))).length > 0)

  const noCheck = makeApp({ 'routes/inventory.ts': [["if (!await db.prepare('SELECT id FROM products WHERE id = @id').get({ id })) return c.json({ error: 'Product not found' }, 404)", '']] }, true)
  check('mutant killed: a missing product is not answered 404', (await read(noCheck, '/api/inventory/products/999/sales-figures')).status !== 404)

  const maskMutant = makeApp({ 'lib/acquisitionCostAccess.ts': [['export function isAcquisitionCostKey(key: string): boolean {', "export function isAcquisitionCostKey(key: string): boolean {\n  if (key === 'cogs_usd') return false"]] }, true)
  maskMutant.setUser(reader(maskMutant))
  check('mutant killed: a cost figure reaching a user without product_cost_view', Object.hasOwn((await read(maskMutant, '/api/inventory/products/1/sales-figures')).json, 'cogs_usd'))

  console.log(`\n${checks} checks passed`)
})().catch((e) => { console.error(e); process.exit(1) })
