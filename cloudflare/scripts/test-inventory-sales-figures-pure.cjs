// Inventory sales figures are computed only when the request asks (owner decision A104).
// GET /api/inventory/products/search and /bootstrap: ?salesFigures=1 (the literal 1) puts the eleven sales-figure keys on each row; anything else reads no sales ledger and the rows carry none of them.
// The default body must equal the figures body with exactly those keys removed, in both states of the switch inventory_seek, for a user with and without product_cost_view.
// Mutants planted and killed: the ledger runs when the parameter is absent, the parameter accepted as true or 0, zeros sent when not asked, a cost figure reaching a user without product_cost_view.
// Env hooks for the one-off old-against-new proof only: F29_ROOT (another cloudflare tree), F29_DUMP (write every body to that file and stop).
//
// Run: node scripts/test-inventory-sales-figures-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = process.env.F29_ROOT || path.join(__dirname, '..')
const { createInvApp } = require(path.join(root, 'scripts/harness/inv-app.cjs'))

let checks = 0
function check(label, cond) { assert.ok(cond, `FAIL: ${label}`); checks++; console.log(`  ok  ${label}`) }

const SALES_KEYS = ['qty_sold', 'revenue_usd', 'revenue_khr', 'cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd',
  'store_discount_usd', 'store_discount_khr', 'membership_discount_usd', 'membership_discount_khr']
const COST_KEYS = ['cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd']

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

const SHAPES = ['', 'branchId=1', 'branchId=2', 'startDate=2026-09-05&endDate=2026-09-05', 'branchId=1&startDate=2026-09-05&endDate=2026-09-05', 'page=2&pageSize=2', 'pageSize=1',
  'query=serum', 'stockState=low', 'brand=Alpha', 'metadata=0', 'metadataOnly=1']
const STATS_SHAPES = ['', 'branchId=1', 'branchId=2', 'startDate=2026-09-05&endDate=2026-09-05', 'branchId=1&startDate=2026-09-05&endDate=2026-09-05']
const rowsOf = (route, json) => (route === 'bootstrap' ? [...json.products.items, ...json.items] : json.items)
const without = (json, route) => {
  const copy = JSON.parse(JSON.stringify(json))
  if (route === 'bootstrap') { copy.products.items = []; copy.items = []; copy.branches = [] } else copy.items = []
  return copy
}
const strip = (row) => { const copy = { ...row }; for (const key of SALES_KEYS) delete copy[key]; return copy }
const withParam = (shape, param) => `${shape}${shape ? '&' : ''}${param}`

async function get(app, route, shape) {
  app.clearCaches()
  const response = await app.get(`/api/inventory/${route}${shape ? `?${shape}` : ''}`)
  assert.equal(response.status, 200, `${route}?${shape}`)
  return response.json
}

async function compareAll(app) {
  const bad = []
  for (const route of ['products/search', 'bootstrap']) {
    const shortRoute = route === 'bootstrap' ? 'bootstrap' : 'search'
    for (const shape of SHAPES) {
      const figures = await get(app, route, withParam(shape, 'salesFigures=1'))
      const plain = await get(app, route, shape)
      const figureRows = rowsOf(shortRoute, figures)
      const plainRows = rowsOf(shortRoute, plain)
      const ok = JSON.stringify(without(figures, shortRoute)) === JSON.stringify(without(plain, shortRoute))
        && figureRows.length === plainRows.length
        && figureRows.every((row, index) => JSON.stringify(strip(row)) === JSON.stringify(plainRows[index]))
        && plainRows.every((row) => SALES_KEYS.every((key) => !Object.hasOwn(row, key)))
      if (!ok) bad.push(`${route}?${shape}`)
      for (const odd of ['salesFigures=0', 'salesFigures=true', 'salesFigures=', 'salesFigures=01', 'salesFigures=1x', 'salesFigures=yes']) {
        const oddRows = rowsOf(shortRoute, await get(app, route, withParam(shape, odd)))
        if (oddRows.some((row) => SALES_KEYS.some((key) => Object.hasOwn(row, key)))) bad.push(`${route}?${shape}&${odd}`)
      }
    }
  }
  return bad
}

async function dumpAll(apps) {
  const out = {}
  for (const [name, app] of Object.entries(apps)) {
    for (const user of ['admin', 'reader']) {
      app.setUser(user === 'admin' ? app.users.admin : reader(app))
      for (const route of ['products/search', 'bootstrap']) {
        for (const shape of SHAPES) {
          for (const param of ['salesFigures=1', '']) out[`${name}|${user}|${route}|${withParam(shape, param)}`] = await get(app, route, withParam(shape, param))
        }
      }
      for (const shape of STATS_SHAPES) out[`${name}|${user}|stats|${shape}`] = await get(app, 'stats', shape)
      app.setUser(app.users.admin)
    }
  }
  return out
}

;(async () => {
  const offApp = makeApp()
  const onApp = makeApp({}, true)
  if (process.env.F29_DUMP) {
    fs.writeFileSync(process.env.F29_DUMP, JSON.stringify(await dumpAll({ off: offApp, on: onApp })))
    return
  }

  for (const [name, app] of [['switch OFF', offApp], ['switch ON', onApp]]) {
    const bad = await compareAll(app)
    if (bad.length) console.log(bad.slice(0, 8))
    check(`${name}, admin: the default body is the figures body minus exactly the eleven keys, and no other value of salesFigures turns them on (${SHAPES.length} shapes x search and bootstrap)`, bad.length === 0)
    app.setUser(reader(app))
    const readerBad = await compareAll(app)
    check(`${name}, no product_cost_view: the same holds`, readerBad.length === 0)
    app.setUser(app.users.admin)
  }

  const admin = (await get(onApp, 'products/search', 'salesFigures=1&pageSize=50')).items
  const byId = (id) => admin.find((row) => row.id === id)
  const pick = (row) => Object.fromEntries(SALES_KEYS.map((key) => [key, row[key]]))
  check('control: figures equal the hand-computed ledger (the cancelled sale is left out, the out-of-range one is not: no date filter)', JSON.stringify(pick(byId(1))) === JSON.stringify({
    qty_sold: 7, revenue_usd: 70, revenue_khr: 280000, cogs_usd: 21, cogs_khr: 84000, cogs_unknown_lines: 0, profit_usd: 49,
    store_discount_usd: 0, store_discount_khr: 0, membership_discount_usd: 0, membership_discount_khr: 0 }))
  check('control: a store discount and a membership discount are apportioned to their line', byId(2).store_discount_usd === 2 && byId(2).store_discount_khr === 8000 && byId(2).revenue_usd === 10
    && byId(3).membership_discount_usd === 1.5 && byId(3).membership_discount_khr === 6000 && byId(3).revenue_usd === 8.5)
  check('control: a sold line without a recorded cost is counted as unknown', byId(4).cogs_unknown_lines === 1)

  const readerRows = (async () => { onApp.setUser(reader(onApp)); const rows = (await get(onApp, 'products/search', 'salesFigures=1&pageSize=50')).items; onApp.setUser(onApp.users.admin); return rows })()
  const sample = (await readerRows)[0]
  check('no product_cost_view: cost-type figures are removed, the others stay', COST_KEYS.every((key) => !Object.hasOwn(sample, key))
    && ['qty_sold', 'revenue_usd', 'revenue_khr', 'store_discount_usd', 'membership_discount_khr'].every((key) => Object.hasOwn(sample, key)))

  for (const [name, app] of [['OFF', offApp], ['ON', onApp]]) {
    app.clearCaches()
    let mark = app.mark()
    await app.get('/api/inventory/products/search?page=1&pageSize=20')
    check(`${name}: the default list reads no sales ledger`, !app.since(mark).some((sql) => /ledger AS \(/.test(sql)))
    app.clearCaches()
    mark = app.mark()
    await app.get('/api/inventory/bootstrap?page=1&pageSize=20')
    check(`${name}: the default bootstrap reads no sales ledger`, !app.since(mark).some((sql) => /ledger AS \(/.test(sql)))
    app.clearCaches()
    mark = app.mark()
    await app.get('/api/inventory/products/search?page=1&pageSize=20&salesFigures=1')
    check(`${name}: salesFigures=1 reads the ledger once`, app.since(mark).filter((sql) => /ledger AS \(/.test(sql)).length === 1)
  }

  const STATS_KEYS = ['total_products', 'in_stock', 'healthy', 'low_stock', 'out_of_stock', 'stock_quantity', 'stock_value_usd', 'stock_value_khr',
    'stock_value_unknown_products', 'stock_value_unknown_quantity', 'product_count', 'low_stock_count', 'out_of_stock_count']
  const SCREEN_KEYS = ['total_products', 'in_stock', 'low_stock', 'out_of_stock', 'healthy', 'stock_value_usd']
  const statsShapeKeys = async (app) => {
    const bad = []
    for (const shape of STATS_SHAPES) {
      const item = (await get(app, 'stats', shape)).item
      if (JSON.stringify(Object.keys(item).sort()) !== JSON.stringify([...STATS_KEYS].sort())) bad.push(`stats?${shape}`)
      if (!SCREEN_KEYS.every((key) => Object.hasOwn(item, key))) bad.push(`stats?${shape} screen`)
    }
    return bad
  }
  for (const [name, app] of [['OFF', offApp], ['ON', onApp]]) {
    check(`${name}: stats carries exactly the thirteen stock fields and no sales field (${STATS_SHAPES.length} shapes)`, (await statsShapeKeys(app)).length === 0)
    const item = (await get(app, 'stats', '')).item
    check(`${name}: stats counts are the hand-counted ones`, item.total_products === 4 && item.in_stock === 3 && item.out_of_stock === 1)
    app.clearCaches()
    const mark = app.mark()
    await app.get('/api/inventory/stats')
    check(`${name}: stats reads no sales table`, !app.since(mark).some((sql) => /sale_items|sales_ledger|ledger AS \(/.test(sql)))
  }
  const statsMutant = makeApp({ 'routes/inventory.ts': [['      in_stock: familyStats.in_stock,\n', '']] }, true)
  check('mutant killed: the stats response loses a field the screen renders', (await statsShapeKeys(statsMutant)).length > 0)

  const MUTANTS = [
    ['the ledger runs and the keys are sent when the parameter is absent', { 'routes/inventory.ts': [['query.salesFigures === SALES_FIGURES_ON)', 'true)']] }],
    ['the parameter is accepted as true or 0', { 'routes/inventory.ts': [['query.salesFigures === SALES_FIGURES_ON)', "['1', 'true', '0'].includes(String(query.salesFigures)))"]] }],
    ['zeros are sent when the figures are not asked', { 'routes/inventory.ts': [['if (!withSalesFigures) continue', 'if (!withSalesFigures) { Object.assign(item, { qty_sold: 0, revenue_usd: 0 }); continue }']] }],
  ]
  for (const [label, edits] of MUTANTS) check(`mutant killed: ${label}`, (await compareAll(makeApp(edits, true))).length > 0)
  const maskMutant = makeApp({ 'lib/acquisitionCostAccess.ts': [['export function isAcquisitionCostKey(key: string): boolean {', "export function isAcquisitionCostKey(key: string): boolean {\n  if (key === 'cogs_usd') return false"]] }, true)
  maskMutant.setUser(reader(maskMutant))
  const leaked = (await get(maskMutant, 'products/search', 'salesFigures=1&pageSize=50')).items
  check('mutant killed: a cost figure reaching a user without product_cost_view', leaked.some((row) => Object.hasOwn(row, 'cogs_usd')))

  console.log(`\n${checks} checks passed`)
})().catch((e) => { console.error(e); process.exit(1) })
