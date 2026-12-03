const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')
const { openDb } = require('./harness/d1compat.cjs')

const cloudflareRoot = path.join(__dirname, '..')
const srcRoot = path.join(cloudflareRoot, 'src')

function loadTs(relativePath, exactStubs = {}) {
  const filePath = path.join(srcRoot, relativePath)
  const output = ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filePath,
  }).outputText
  const fallback = new Proxy({}, { get: (_target, property) => property === 'default' ? {} : () => undefined })
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(exactStubs, request)) return exactStubs[request]
    if (request.startsWith('.')) return fallback
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    const loaded = { exports: {} }
    new Function('exports', 'require', 'module', '__filename', '__dirname', output)(
      loaded.exports, require, loaded, filePath, path.dirname(filePath),
    )
    return loaded.exports
  } finally {
    Module._load = originalLoad
  }
}

const localDateAtOrAfter = (column) => `date(${column}, '+7 hours') >= @startDate AND ${column} >= date(@startDate, '-1 day')`
const localDateAtOrBefore = (column) => `date(${column}, '+7 hours') <= @endDate AND ${column} < date(@endDate, '+1 day')`
// The sales-minus-returns arithmetic lives in lib/productSalesLedger.ts now
// (audit sibling:F14 -- it was four hand-copied joins in routes/inventory.ts,
// all four off the salesAnalytics scoping rules in the same four ways). It is
// loaded for real here, with the real kernel behind it, so this test measures
// the shipped SQL rather than a transcription of it.
const productSalesLedger = loadTs('lib/productSalesLedger.ts', {
  './salesAnalytics': loadTs('lib/salesAnalytics.ts', {
    './removalLosses': loadTs('lib/removalLosses.ts'), './businessDateWindow': { localDateAtOrAfter, localDateAtOrBefore },
  }),
})
const inventory = loadTs('routes/inventory.ts', {
  hono: { Hono },
  '../lib/businessDateWindow': { localDateAtOrAfter, localDateAtOrBefore },
  '../lib/productSalesLedger': productSalesLedger,
  '../lib/continuousReadWindow': fs.existsSync(path.join(srcRoot, 'lib/continuousReadWindow.ts')) ? loadTs('lib/continuousReadWindow.ts') : {},
  '../index': {},
})
const familyPagination = loadTs('lib/familyPagination.ts')
const permissions = loadTs('lib/permissions.ts')
const { attachInventoryProductMetrics } = inventory

assert.equal(typeof attachInventoryProductMetrics, 'function')

function dbAdapter(d1, trace = []) {
  return {
    prepare(sql) {
      const statement = d1.prepare(sql)
      return {
        get(params) { trace.push({ kind: 'get', sql, params }); return statement.get(params || {}) },
        all(params) { trace.push({ kind: 'all', sql, params }); return statement.all(params || {}) },
        run(params) { trace.push({ kind: 'run', sql, params }); return statement.run(params || {}) },
      }
    },
    batch(statements) { return d1.batch(statements) },
  }
}

function setupDatabase() {
  const d1 = openDb([])
  d1.exec(`
    CREATE TABLE products (
      id INTEGER PRIMARY KEY, name TEXT, name_key TEXT, parent_id INTEGER,
      is_active INTEGER DEFAULT 1, created_at TEXT,
      stock_quantity REAL, purchase_price_usd REAL, cost_price_usd REAL,
      purchase_price_khr REAL, cost_price_khr REAL
    );
    CREATE TABLE branch_stock (product_id INTEGER, branch_id INTEGER, quantity REAL);
    CREATE TABLE sales (
      id INTEGER PRIMARY KEY, branch_id INTEGER, sale_status TEXT, created_at TEXT,
      subtotal_usd REAL, subtotal_khr REAL, discount_usd REAL, discount_khr REAL,
      membership_discount_usd REAL, membership_discount_khr REAL
    );
    CREATE TABLE sale_items (
      id INTEGER PRIMARY KEY, sale_id INTEGER, product_id INTEGER, branch_id INTEGER,
      quantity REAL, total_usd REAL, total_khr REAL, cost_price_usd REAL, cost_price_khr REAL
    );
    CREATE INDEX idx_sale_items_product_branch_sale_pg ON sale_items (product_id, branch_id, sale_id);
    CREATE TABLE returns (
      id INTEGER PRIMARY KEY, sale_id INTEGER, branch_id INTEGER, status TEXT,
      return_scope TEXT, created_at TEXT
    );
    CREATE TABLE return_items (
      id INTEGER PRIMARY KEY, return_id INTEGER, product_id INTEGER, branch_id INTEGER,
      quantity REAL, total_usd REAL, total_khr REAL, cost_price_usd REAL, cost_price_khr REAL,
      return_to_stock INTEGER, stock_action TEXT
    );
    INSERT INTO products VALUES
      (1,'Serum','serum',NULL,1,'2026-01-01',14,2,3,8000,12000),
      (2,'Serum','serum',NULL,1,'2026-01-01',7,4,4,16000,16000),
      (3,'Toner','toner',NULL,1,'2026-01-01',6,5,5,20000,20000);
    INSERT INTO branch_stock VALUES (1,1,5),(1,2,9),(2,1,3),(2,2,4),(3,1,6);
    INSERT INTO sales VALUES
      (1,1,'completed','2026-09-04T18:30:00.000Z',20,80000,0,0,0,0),
      (2,1,'awaiting_payment','2026-09-05 03:00:00',50,200000,0,0,0,0),
      (3,2,'completed','2026-09-05 04:00:00',10,40000,0,0,0,0),
      (4,1,'cancelled','2026-09-05 05:00:00',40,160000,0,0,0,0),
      (5,1,'completed','2026-09-05 06:00:00',12,48000,2,8000,0,0),
      (6,1,'completed','2026-08-20 06:00:00',100,400000,0,0,0,0),
      (7,2,'completed','2026-09-05 05:30:00',12,48000,0,0,0,0);
    INSERT INTO sale_items VALUES
      (1,1,1,1,2,20,80000,3,12000),
      (2,2,1,1,5,50,200000,3,12000),
      (3,3,1,2,1,10,40000,3,12000),
      (4,4,1,1,4,40,160000,3,12000),
      (5,5,2,1,1,12,48000,4,16000),
      (6,6,1,1,10,100,400000,3,12000),
      (7,7,2,2,1,12,48000,4,16000);
    -- Every return names the SALE it reverses (audit sibling:F14): a refund is
    -- recognised in that sale's bucket and inherits its branch, so return 2
    -- lands on branch B's sale 7 rather than being kept out of branch A by a
    -- separate filter on the returns desk.
    INSERT INTO returns VALUES
      (1,2,1,'completed','customer','2026-09-05 07:00:00'),
      (2,7,2,'completed','customer','2026-09-05 07:00:00'),
      (3,2,1,'cancelled','customer','2026-09-05 07:00:00'),
      (4,2,1,'completed','supplier','2026-09-05 07:00:00');
    INSERT INTO return_items VALUES
      (1,1,1,1,1,10,40000,3,12000,1,'restock'),
      (2,2,2,2,1,12,48000,4,16000,1,'restock'),
      (3,3,1,1,1,10,40000,3,12000,1,'restock'),
      (4,4,1,1,1,10,40000,3,12000,1,'restock');
  `)
  return d1
}

async function main() {
  const d1 = setupDatabase()
  const trace = []
  const db = dbAdapter(d1, trace)

  const firstPage = await familyPagination.paginateProductFamilies({
    db,
    selectColumns: 'p.id, p.name',
    joinSql: '',
    whereSql: 'WHERE p.is_active = 1',
    params: {},
    page: 1,
    pageSize: 1,
    familyOrderSql: 'family_name ASC',
    intraFamilyOrderSql: 'id ASC',
  })
  assert.deepEqual(firstPage.items.map((row) => row.id), [1, 2], 'one family slot returns every merged-family row')
  assert.equal(firstPage.total, 2)

  trace.length = 0
  await attachInventoryProductMetrics(db, firstPage.items, {
    branchId: '1',
    startDate: '2026-09-05',
    endDate: '2026-09-05',
  }, true)
  const noDiscount = { store_discount_usd: 0, store_discount_khr: 0, membership_discount_usd: 0, membership_discount_khr: 0 }
  assert.deepEqual(firstPage.items[0], {
    id: 1, name: 'Serum', display_quantity: 5,
    stock_value_usd: 10, stock_value_khr: 40000,
    qty_sold: 6, revenue_usd: 60, revenue_khr: 240000,
    cogs_usd: 18, cogs_khr: 72000, profit_usd: 42, stock_value_unknown: false, cogs_unknown_lines: 0,
    ...noDiscount,
  }, 'Branch A recognizes awaiting-payment revenue and cost, subtracts customer returns, and excludes cancelled/other-branch rows')
  assert.deepEqual(firstPage.items[1], {
    id: 2, name: 'Serum', display_quantity: 3,
    stock_value_usd: 12, stock_value_khr: 48000,
    qty_sold: 1, revenue_usd: 10, revenue_khr: 40000,
    cogs_usd: 4, cogs_khr: 16000, profit_usd: 6, stock_value_unknown: false, cogs_unknown_lines: 0,
    ...noDiscount, store_discount_usd: 2, store_discount_khr: 8000,
  }, 'store discount is allocated from the sale snapshot and Branch B return does not leak into Branch A')

  const firstPageTrace = trace.slice()
  // The sales figures are computed only when asked (owner decision A104): the default page reads no ledger and carries none of the eleven keys.
  const SALES_KEYS = ['qty_sold', 'revenue_usd', 'revenue_khr', 'cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd',
    'store_discount_usd', 'store_discount_khr', 'membership_discount_usd', 'membership_discount_khr']
  const withFigures = [{ id: 1, name: 'Serum' }, { id: 2, name: 'Serum' }]
  const withoutFigures = [{ id: 1, name: 'Serum' }, { id: 2, name: 'Serum' }]
  const q = { branchId: '1', startDate: '2026-09-05', endDate: '2026-09-05' }
  await attachInventoryProductMetrics(db, withFigures, q, true)
  trace.length = 0
  await attachInventoryProductMetrics(db, withoutFigures, q)
  const defaultQueries = trace.filter((entry) => entry.kind === 'all')
  assert.equal(defaultQueries.length, 1)
  assert.doesNotMatch(defaultQueries[0].sql, /sale_items|returns|ledger/, 'the default page reads no sales ledger')
  assert.deepEqual(Object.keys(defaultQueries[0].params).sort(), ['branchId', 'productIdsJson'], 'no date parameter is bound when the ledger is not read')
  for (const [index, row] of withoutFigures.entries()) {
    for (const key of SALES_KEYS) assert.equal(Object.hasOwn(row, key), false, `default row has no ${key}`)
    const stripped = { ...withFigures[index] }
    for (const key of SALES_KEYS) delete stripped[key]
    assert.deepEqual(row, stripped, 'the default row is the figures row without exactly the sales keys')
  }
  assert.deepEqual(SALES_KEYS.filter((key) => Object.hasOwn(withFigures[0], key)), SALES_KEYS, 'every documented key is on a figures row')
  for (const falsy of [false, undefined]) {
    const row = [{ id: 1 }]
    await attachInventoryProductMetrics(db, row, q, falsy)
    assert.equal(Object.hasOwn(row[0], 'revenue_usd'), false)
  }
  const routeSource = fs.readFileSync(path.join(srcRoot, 'routes/inventory.ts'), 'utf8')
  assert.match(routeSource, /const SALES_FIGURES_ON = '1'/)
  assert.match(routeSource, /attachInventoryProductMetrics\(db, items, query, query\.salesFigures === SALES_FIGURES_ON\)/,
    'only the literal 1 turns the figures on, and it is compared in code, never put into SQL')
  assert.doesNotMatch(routeSource, /@salesFigures|\$\{[^}]*salesFigures[^}]*\}/)

  const metricQueries = firstPageTrace.filter((entry) => entry.kind === 'all')
  assert.equal(metricQueries.length, 1, 'the whole returned page is enriched by one aggregate query, not N+1')
  assert.deepEqual(JSON.parse(metricQueries[0].params.productIdsJson), [1, 2])
  assert.match(metricQueries[0].sql, /requested_ids ids CROSS JOIN sale_items si INDEXED BY idx_sale_items_product_branch_sale_pg ON si\.product_id = ids\.product_id/)
  assert.match(metricQueries[0].sql, /JOIN products p ON p\.id = ids\.product_id/)
  assert.match(metricQueries[0].sql, /si\.branch_id = @branchId/)
  assert.match(metricQueries[0].sql, /date\(s\.created_at, '\+7 hours'\)/)
  assert.match(metricQueries[0].sql, /sale_status, ''\), 'completed'\) <> 'cancelled'/)
  assert.doesNotMatch(metricQueries[0].sql, /NOT IN \('awaiting_payment', 'cancelled'\)/)

  const timed = [{ id: 1 }]
  await attachInventoryProductMetrics(db, timed, {
    branchId: '1', startDate: '2026-09-05', endDate: '2026-09-05',
    createdFrom: '2026-09-05T02:00:00Z', createdTo: '2026-09-05 04:00:00',
  }, true)
  assert.equal(timed[0].qty_sold, 4, 'continuous hours include the sale and its later refund on the sale basis, excluding early-morning sales')
  assert.equal(timed[0].revenue_usd, 40)
  assert.equal(timed[0].cogs_usd, 12)
  assert.equal(timed[0].display_quantity, 5, 'shelf quantity stays current')
  for (const bounds of [
    { createdFrom: '2026-09-05 04:00:00' },
    { createdFrom: '2026-09-05 04:00:00', createdTo: '2026-09-05 03:00:00' },
    { createdFrom: '2026-02-30 04:00:00', createdTo: '2026-03-01 03:00:00' },
  ]) await assert.rejects(() => attachInventoryProductMetrics(db, [{ id: 1 }], bounds), RangeError)

  const inventorySource = fs.readFileSync(path.join(srcRoot, 'routes/inventory.ts'), 'utf8')
  assert.doesNotMatch(inventorySource, /NOT IN \('awaiting_payment', 'cancelled'\)/,
    'inventory row and sibling summary calculations must not exclude awaiting-payment sales')
  assert.equal((inventorySource.match(/buildProductSalesLedgerSql\(/g) || []).length, 1,
    'the page metrics are the only sales ledger of the Inventory routes (GET /stats carries none), which is where the canonical recognition predicate lives')

  const summaryStart = inventorySource.indexOf("app.get('/summary'")
  const summarySource = inventorySource.slice(summaryStart, inventorySource.indexOf("app.get('/stats'"))
  assert.ok(summaryStart > 0 && summarySource.length > 500, 'the summary handler was found')
  assert.doesNotMatch(summarySource, /buildProductSalesLedgerSql|\bfin\b/,
    'GET /summary is the Supplier Return picker (stock, branch_stock and cost fields): it carries no all-time sales ledger')
  assert.match(summarySource, /display_quantity/, 'the picker still reads display_quantity')
  assert.match(summarySource, /branch_stock_json/, 'the picker still gets branch_stock')

  const secondPage = await familyPagination.paginateProductFamilies({
    db, selectColumns: 'p.id, p.name', joinSql: '', whereSql: 'WHERE p.is_active = 1', params: {},
    page: 2, pageSize: 1, familyOrderSql: 'family_name ASC', intraFamilyOrderSql: 'id ASC',
  })
  assert.deepEqual(secondPage.items.map((row) => row.id), [3], 'family pagination remains intact on page two')
  await attachInventoryProductMetrics(db, secondPage.items, { branchId: '2' })
  assert.equal(secondPage.items[0].display_quantity, 0, 'Branch B stock does not inherit Branch A quantity')

  const branchB = [{ id: 1, name: 'Serum' }]
  await attachInventoryProductMetrics(db, branchB, {
    branchId: '2', startDate: '2026-09-05', endDate: '2026-09-05',
  }, true)
  assert.deepEqual(branchB[0], {
    id: 1, name: 'Serum', display_quantity: 9,
    stock_value_usd: 18, stock_value_khr: 72000,
    qty_sold: 1, revenue_usd: 10, revenue_khr: 40000,
    cogs_usd: 3, cogs_khr: 12000, profit_usd: 7, stock_value_unknown: false, cogs_unknown_lines: 0,
    ...noDiscount,
  }, 'Branch B receives only its own stock, sale, and return scope')

  // S5: a product whose cost is unknown holds units it cannot value. Its stock value is NULL (not 0) and flagged, so a
  // total can leave it out and count it; a recorded $0 cost is a known 0, and a positive purchase price still overrides.
  d1.exec('UPDATE products SET cost_price_usd = NULL, cost_price_khr = NULL, purchase_price_usd = 0, purchase_price_khr = 0 WHERE id = 3')
  const unknownCost = [{ id: 3, name: 'Toner' }]
  await attachInventoryProductMetrics(db, unknownCost, { branchId: '1' })
  assert.deepEqual([unknownCost[0].display_quantity, unknownCost[0].stock_value_usd, unknownCost[0].stock_value_khr, unknownCost[0].stock_value_unknown], [6, null, null, true],
    'six units at an unknown cost: not valued at 0, flagged unknown')
  d1.exec('UPDATE products SET cost_price_usd = 0, cost_price_khr = 0, purchase_price_usd = 0, purchase_price_khr = 0 WHERE id = 3')
  const recordedZero = [{ id: 3, name: 'Toner' }]
  await attachInventoryProductMetrics(db, recordedZero, { branchId: '1' })
  assert.deepEqual([recordedZero[0].stock_value_usd, recordedZero[0].stock_value_khr, recordedZero[0].stock_value_unknown], [0, 0, false], 'a recorded $0 cost is a known 0')
  d1.exec('UPDATE products SET cost_price_usd = NULL, purchase_price_usd = 7 WHERE id = 3')
  const overridden = [{ id: 3, name: 'Toner' }]
  await attachInventoryProductMetrics(db, overridden, { branchId: '1' })
  assert.deepEqual([overridden[0].stock_value_usd, overridden[0].stock_value_unknown], [42, false], 'a positive purchase price values the stock even when the catalog cost is NULL')

  const empty = []
  const beforeEmptyQueries = trace.length
  await attachInventoryProductMetrics(db, empty, { branchId: '1' })
  assert.equal(trace.length, beforeEmptyQueries, 'an empty page performs no aggregate query')

  const unchangedOnFailure = [{ id: 1, name: 'Serum' }]
  await assert.rejects(
    attachInventoryProductMetrics({
      prepare() { return { all: async () => { throw new Error('metrics unavailable') } } },
    }, unchangedOnFailure, {}),
    /metrics unavailable/,
  )
  assert.deepEqual(unchangedOnFailure, [{ id: 1, name: 'Serum' }], 'query failure is surfaced, never replaced with invented zero metrics')

  let protectedCalls = 0
  const app = new Hono()
  app.use('*', async (c, next) => { c.set('user', c.env.user); await next() })
  app.use('*', async (c, next) => {
    if (permissions.getPermissionTier(c.get('user'), 'inventory') === 'none') return c.json({ error: 'forbidden' }, 403)
    return next()
  })
  app.get('/products/search', async (c) => { protectedCalls++; return c.json({ items: firstPage.items }) })
  const denied = await app.request('/products/search', {}, { user: { role_permissions: '{"products":true}' } })
  assert.equal(denied.status, 403)
  assert.equal(protectedCalls, 0, 'permission denial happens before the product query')
  const reviewViewer = await app.request('/products/search', {}, { user: { role_permissions: '{"inventory":"review"}' } })
  assert.equal(reviewViewer.status, 200, 'review-tier Inventory access retains read permission')
  assert.equal(protectedCalls, 1)

  console.log('inventory product metrics SQLite/Hono tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
