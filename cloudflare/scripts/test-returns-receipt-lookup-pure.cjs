const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')
// GET /api/returns/receipt-lookup -- the server side of the new-return
// receipt typeahead, driven through the REAL Hono route against a real
// in-memory SQLite database with the real migration chain applied.
//
// What this pins:
//   - a partial bare `YYYYMMDD-HHMMSS` number matches (the typeahead's whole
//     point: you type four digits, you get candidates)
//   - a digits-only query matches across the format's separators, so
//     "202609031430" finds "20260903-143000"
//   - the legacy `NNNNNN@YYYY-MM-DD` numbers still in production history match
//   - sales.legacy_receipt_number is used WHEN IT EXISTS and the query still
//     answers (200, no "no such column") when it does not -- the receipt
//     lane's migration 0107 adds it, and this route ships before that lands
//   - cancelled sales never appear (a cancelled sale cannot be returned)
//   - the row cap holds at 20
//
// Run (from cloudflare/): node scripts/test-returns-receipt-lookup-pure.cjs

const fs = require('fs')
const path = require('path')
// Bundled (esbuild) so a kernel's own imports resolve without a hand-written map.
function bundledKernel(rel) {
  const out = require('esbuild').buildSync({ entryPoints: [path.join(__dirname, '..', 'src', rel)], bundle: true, write: false,
    format: 'cjs', platform: 'node', target: 'es2022', external: ['cloudflare:*'], logLevel: 'silent' })
  const m = { exports: {} }
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(m, m.exports, require)
  return m.exports
}
const ts = require('typescript')
const assert = require('assert')
const Module = require('module')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const rawDb = openDb(loadAll())
const db = {
  prepare(sql) {
    const stmt = rawDb.prepare(sql)
    const statementApi = {
      get: (params) => stmt.get(params),
      all: (params) => stmt.all(params) ?? [],
      run: (params) => {
        const r = stmt.run(params)
        return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) }
      },
    }
    statementApi.getOnce = statementApi.get
    statementApi.allOnce = statementApi.all
    return statementApi
  },
  async batch(items) {
    const results = await rawDb.batch(items)
    return results.map(r => ({ changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) }))
  },
  async transaction(fn) { return fn(this) },
}
db.batchOnce = items => db.batch(items)
const fakeEnv = { DB: db }

function loadReal(relPath, requireOverrides = {}) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const source = fs.readFileSync(sourcePath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  })
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === './loyaltyEligibility' || request === '../lib/loyaltyEligibility') return loadReal('lib/loyaltyEligibility.ts')
    if (request in requireOverrides) return requireOverrides[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  const moduleObj = { exports: {} }
  try {
    new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
      moduleObj.exports, withProductStockGuard(require), moduleObj, sourcePath, path.dirname(sourcePath),
    )
  } finally {
    Module._load = originalLoad
  }
  return moduleObj.exports
}

const batchCode = loadReal('lib/batchCode.ts')
const sqlBinding = loadReal('lib/sqlBinding.ts')
const moneyPrecision = loadReal('lib/moneyPrecision.ts')
const saleMoneyPrecision = loadReal('lib/saleMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const windowRules = loadReal('lib/businessDateWindow.ts')
const promotionRules = loadReal('lib/promotionRules.ts', { './moneyPrecision': moneyPrecision, './businessDateWindow': windowRules })
const saleItemPricing = loadReal('lib/saleItemPricing.ts', {
  './businessDateWindow': windowRules,
  './moneyPrecision': moneyPrecision,
  './promotionRules': promotionRules,
})
const refundMoneyPrecision = loadReal('lib/refundMoneyPrecision.ts', {
  './moneyPrecision': moneyPrecision,
  './saleMoneyPrecision': saleMoneyPrecision,
})
const customerReturnEntitlement = loadReal('lib/customerReturnEntitlement.ts', {
  './moneyPrecision': moneyPrecision,
  './refundMoneyPrecision': refundMoneyPrecision,
  './saleItemPricing': saleItemPricing,
  './saleMoneyPrecision': saleMoneyPrecision,
})
const productMergeLineage = loadReal('lib/productMergeLineage.ts')
const productBatches = loadReal('lib/productBatches.ts', { './receivingBranch': loadReal('lib/receivingBranch.ts'), './db': { getDb: () => db }, './batchCode': batchCode, './businessDateWindow': loadReal('lib/businessDateWindow.ts'), './sqlBinding': sqlBinding, './moneyPrecision': moneyPrecision })
const permissions = loadReal('lib/permissions.ts')
const acquisitionCostAccess = loadReal('lib/acquisitionCostAccess.ts', { './permissions': permissions })
const branchRolesKernel = loadReal('lib/branchRoles.ts')

const FAKE_USER = { id: 1, username: 'tester', name: 'Test User', permissions: JSON.stringify({ returns: true }) }

// N13: the shared actor / branch kernels these routes now import.
const actorSnapshotKernel = loadReal('lib/actorSnapshot.ts')
const saleCreationSnapshotKernel = loadReal('lib/saleCreationSnapshot.ts', {
  './actorSnapshot': actorSnapshotKernel,
  './saleMoneyPrecision': saleMoneyPrecision,
})
const returnExchangeIntentKernel = loadReal('lib/returnExchangeIntent.ts')
const returnCreateActionKernel = loadReal('lib/returnCreateAction.ts', {
  './returnExchangeIntent': returnExchangeIntentKernel,
  './saleRecordEvents': { assertSaleRecordBatchBounds: () => {} },
  './moneyPrecision': moneyPrecision,
  './customerReturnEntitlement': customerReturnEntitlement,
})
// 6.0.958: the quote-plan lib the route now imports, REAL over the same kernels; the exchange itself has its own native test.
const customerReturnQuotePlanKernel = loadReal('lib/customerReturnQuotePlan.ts', {
  './customerReturnEntitlement': customerReturnEntitlement, './productMergeLineage': productMergeLineage, './returnRefundSplit': bundledKernel('lib/returnRefundSplit.ts'),
  './saleRecordEvents': { sha256Hex: async () => '' }, './saleMoneyPrecision': saleMoneyPrecision,
})
const returnsRoute = loadReal('routes/returns.ts', {
  ...require('./harness/phone_real_modules.cjs').routePhoneDeps(),
  '../lib/customerReturnQuotePlan': customerReturnQuotePlanKernel,
  '../lib/returnExchangeIntent': returnExchangeIntentKernel,
  '../lib/shiftCurrentProbe': { branchCashShiftColumnsSql: () => 'NULL AS cash_shift, NULL AS cash_shift_all', pickCashShiftProbe: () => null, cashShiftRefusal: () => null, noShiftOpen: () => false, replacementCashTaken: () => ({ usd: 0, khr: 0 }) },
  '../lib/returnExchangeQuote': { priceAndQuoteExchange: async () => { throw new Error('the exchange is covered by test-return-exchange-native.cjs') } },
  '../lib/returnExchangeCreate': { createExchangeReturnV1: async () => { throw new Error('the exchange is covered by test-return-exchange-native.cjs') } },
  '../lib/planTier': loadReal('lib/planTier.ts'),
  // d1-stale 6.0.1629: returns.ts imports the shared bump list; load the real one so a writer that drops a namespace still fails here.
  '../lib/returnCacheVersions': loadReal('lib/returnCacheVersions.ts'),
  '../lib/acquisitionCostAccess': acquisitionCostAccess,
  '../lib/returnCostAccess': loadReal('lib/returnCostAccess.ts'),
  '../lib/branchRoles': branchRolesKernel,
  '../lib/branchEffect': loadReal('lib/branchEffect.ts', { './branchRoles': branchRolesKernel, './sqlBinding': loadReal('lib/sqlBinding.ts') }),
  '../lib/branchRoleGuards': loadReal('lib/branchRoleGuards.ts', { './branchRoles': branchRolesKernel }),
  '../lib/actorSnapshot': actorSnapshotKernel,
  '../lib/saleCreationSnapshot': saleCreationSnapshotKernel,
  '../lib/returnCreateAction': returnCreateActionKernel,
  // 6.0.925's failure text (it imports nothing): the route's two fixed-text 500s, a failed supplier return and a failed return edit, answer through it.
  '../lib/failureText': loadReal('lib/failureText.ts'),
  // Security follow-up B: the replacement-price floor and the supplier-return receipt the route now imports, REAL over the same kernels.
  '../lib/discountLimit': loadReal('lib/discountLimit.ts'),
  '../lib/returnReplacementPrice': loadReal('lib/returnReplacementPrice.ts', {
    './permissions': permissions, './moneyPrecision': moneyPrecision, './promotionRules': promotionRules,
    './saleItemPricing': saleItemPricing, './sqlBinding': sqlBinding, './discountLimit': loadReal('lib/discountLimit.ts'),
  }),
  '../lib/supplierReturnReceipt': loadReal('lib/supplierReturnReceipt.ts', { './saleRecordEvents': { sha256Hex: async () => '' } }),
  // routes/returns.ts counts imported returned units through saleTransitions (N1 / finding C).
  '../lib/saleTransitions': loadReal('lib/saleTransitions.ts', { './salesStatus': loadReal('lib/salesStatus.ts'), './productBatches': productBatches }),
  // The records reader (GET /:id/records); this file exercises the write paths.
  '../lib/returnRecords': { loadReturnRecords: async () => null },
  '../lib/returnExportWindow': { returnExportWindow: () => { throw new Error('export window is not part of this test') } },
  // Migration 0260: the route splits a refund into the debt it lowers and the cash it pays,
  // and its report sums drawer cash with the shift kernel's own SQL.
  '../lib/returnRefundSplit': bundledKernel('lib/returnRefundSplit.ts'),
  '../lib/shiftReconciliation': bundledKernel('lib/shiftReconciliation.ts'),
  '../lib/salesAnalytics': bundledKernel('lib/salesAnalytics.ts'),
  // N21: the display-address kernel routes/returns.ts snapshots through, REAL
  // (it has no imports of its own; a stub would leave it undefined).
  '../lib/contactOptions': loadReal('lib/contactOptions.ts'),
  '../lib/anonymousCustomer': loadReal('lib/anonymousCustomer.ts'),
  '../lib/db': { getDb: () => db },
  // The ordinary maintenance guard is REAL: its statement rides in the same
  // batch as the write and must be the actual SQL, not a stand-in.
  '../lib/businessMaintenanceGuard': loadReal('lib/businessMaintenanceGuard.ts'),
  '../lib/businessDateWindow': loadReal('lib/businessDateWindow.ts'),
  '../lib/sqlBinding': sqlBinding,
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', FAKE_USER); return next() } },
  '../lib/audit': { audit: async () => {} },
  '../lib/telegram': { sendReturnTelegramEvent: async () => false, sendTelegramEvent: async () => false, formatSaleTelegramLines: () => [], formatSaleStatusTelegramLines: () => [] },
  '../lib/stockCrossingAlert': { recordStockCrossings: async () => ({ crossings: 0, claimed: 0, sent: 0 }) },
  '../lib/permissions': permissions,
  '../lib/conflictControl': {
    assertUpdatedAtMatch: () => {},
    getExpectedUpdatedAt: () => undefined,
    writeConflictResponse: (err) => ({ body: { error: String(err) }, status: 409 }),
    WriteConflictError: class WriteConflictError extends Error {},
  },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {} },
  '../lib/returnBulkAction': { applyReturnBulkAction: async () => ({}), notifyReturnBulkAction: async () => {}, readReplacementOutstanding: async () => [], ReturnBulkError: class ReturnBulkError extends Error {} },
  '../lib/returnLegacyConvert': { RETURN_LEGACY_CONVERT_KIND: 'return.legacy_convert', canConvertLegacyReturns: () => false, notifyLegacyReturnConversion: async () => {}, planLegacyReturnConversion: async () => { throw new Error('covered by test-return-legacy-convert-native.cjs') }, applyLegacyReturnConversion: async () => { throw new Error('covered by test-return-legacy-convert-native.cjs') }, ReturnLegacyConvertError: class ReturnLegacyConvertError extends Error {} },
  '../lib/saleBulkStatus': { bulkAssertion: () => ({ sql: 'SELECT 1', params: {} }), saleRevisionGuard: () => ({ sql: 'SELECT 1', params: {} }) },
  '../lib/saleRecordEvents': { assertSaleRecordBatchBounds: () => {}, buildSaleRecordEventsInsert: () => ({ sql: 'SELECT 1', params: {} }), SaleRecordEventError: class SaleRecordEventError extends Error {}, sha256Hex: async () => '' },
  '../lib/searchMatch': { buildLikeAliasClause: () => '1=1', tokenizeSearchTermGroups: () => [], normalizeSearchText: (value) => String(value || '') },
  '../lib/productBatches': productBatches,
  '../lib/saleMoneyPrecision': saleMoneyPrecision,
  '../lib/customerReturnEntitlement': customerReturnEntitlement,
  '../lib/productMergeLineage': productMergeLineage,
  '../lib/returnsStock': loadReal('lib/returnsStock.ts', { './db': { getDb: () => db }, './productBatches': productBatches, './sqlBinding': sqlBinding, './stockCondition': loadReal('lib/stockCondition.ts') }),
  // P4-3: routes/returns.ts now reads TAGGED_DISPOSAL_MOVEMENT_TYPE directly
  // (its postcondition movement-count check), so the route itself needs the
  // real module too, not just returnsStock.ts's copy above.
  '../lib/stockCondition': loadReal('lib/stockCondition.ts'),
  '../lib/receiptNumber': { uniqueBusinessDateTimeNumber: async (prefix) => `${prefix ? `${prefix}-` : ''}20260830-120000` },
  // Real money kernel -- the replacement sale derives its totals through the
  // same function routes/sales.ts uses, so it must be the real one here too.
  '../lib/saleTotals': loadReal('lib/saleTotals.ts', {
    './moneyPrecision': moneyPrecision,
    './saleMoneyPrecision': saleMoneyPrecision,
  }),
})

const app = returnsRoute.default
const fakeExecutionCtx = { waitUntil: (p) => { p?.catch?.(() => {}) }, passThroughOnException: () => {} }

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

async function lookup(query, extra = '') {
  const res = await app.request(`/receipt-lookup?query=${encodeURIComponent(query)}${extra}`, { method: 'GET' }, fakeEnv, fakeExecutionCtx)
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

function seed() {
  rawDb.exec('DELETE FROM sale_items; DELETE FROM sales; DELETE FROM branches;')
  rawDb.prepare("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Shop', 1, 1)").run()
  const rows = [
    { id: 1, receipt: '20260903-143000', customer: 'Dara', total: 12.5, status: 'completed', created: '2026-09-03 14:30:00' },
    { id: 2, receipt: '20260903-091500', customer: 'Sophea', total: 4.25, status: 'completed', created: '2026-09-03 09:15:00' },
    { id: 3, receipt: '000123@2026-08-30', customer: 'Legacy Walk-in', total: 9, status: 'completed', created: '2026-08-30 10:00:00' },
    { id: 4, receipt: '20260902-101010', customer: 'Cancelled Sale', total: 7, status: 'cancelled', created: '2026-09-02 10:10:10' },
  ]
  for (const row of rows) {
    rawDb.prepare(`
      INSERT INTO sales (id, receipt_number, customer_name, branch_id, branch_name, total_usd, total_khr, sale_status, created_at)
      VALUES (@id, @receipt, @customer, 1, 'Shop', @total, 0, @status, @created)
    `).run(row)
  }
}

function receiptsOf(json) {
  return (Array.isArray(json) ? json : []).map((row) => row.receipt_number)
}

async function main() {
  await check('a partial bare receipt number lists every matching candidate, newest first', async () => {
    seed()
    const { status, json } = await lookup('20260903')
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.deepStrictEqual(receiptsOf(json), ['20260903-143000', '20260903-091500'])
    assert.strictEqual(json[0].customer_name, 'Dara', 'the row carries the customer for the typeahead line')
    assert.strictEqual(Number(json[0].total_usd), 12.5, 'the row carries the total for the typeahead line')
    assert.ok(json[0].created_at, 'the row carries the date for the typeahead line')
  })

  await check('a mid-string fragment spanning the separator still matches', async () => {
    seed()
    const { json } = await lookup('0903-1430')
    assert.deepStrictEqual(receiptsOf(json), ['20260903-143000'])
  })

  await check('a digits-only query matches across the format separators', async () => {
    seed()
    const { json } = await lookup('202609031430')
    assert.deepStrictEqual(receiptsOf(json), ['20260903-143000'], 'digits-only "202609031430" must find "20260903-143000"')
  })

  await check('a legacy NNNNNN@YYYY-MM-DD number in production history is findable', async () => {
    seed()
    const byNumber = await lookup('000123')
    assert.ok(receiptsOf(byNumber.json).includes('000123@2026-08-30'), 'legacy receipt should match on its number part')
    const byDate = await lookup('123@2026-08')
    assert.deepStrictEqual(receiptsOf(byDate.json), ['000123@2026-08-30'], 'legacy receipt should match on the whole string too')
  })

  await check('a cancelled sale never appears as a returnable receipt', async () => {
    seed()
    const { json } = await lookup('20260902')
    assert.deepStrictEqual(receiptsOf(json), [], 'a cancelled sale cannot be returned, so it is not offered')
  })

  await check('a query shorter than two characters returns nothing rather than the whole table', async () => {
    seed()
    const { status, json } = await lookup('2')
    assert.strictEqual(status, 200)
    assert.deepStrictEqual(json, [])
  })

  await check('the row cap holds at 20 even when more receipts match', async () => {
    seed()
    for (let i = 0; i < 30; i += 1) {
      const stamp = String(i).padStart(2, '0')
      rawDb.prepare(`
        INSERT INTO sales (receipt_number, customer_name, branch_id, branch_name, total_usd, total_khr, sale_status, created_at)
        VALUES (@receipt, 'Bulk', 1, 'Shop', 1, 0, 'completed', @created)
      `).run({ receipt: `20260901-1200${stamp}`, created: `2026-09-01 12:00:${stamp}` })
    }
    const { json } = await lookup('20260901')
    assert.strictEqual(json.length, 20, 'the typeahead must never stream more than 20 rows')
    const capped = await lookup('20260901', '&limit=100')
    assert.strictEqual(capped.json.length, 20, 'an oversized ?limit is clamped, not honored')
  })

  // The receipt lane's migration 0107 adds sales.legacy_receipt_number, and
  // since that lane merged into this branch the REAL chain now has the
  // column -- so the pre-0107 shape has to be constructed, not assumed. It
  // still has to be covered: the route probes for the column rather than
  // assuming it precisely because a database restored from a pre-0107 backup
  // will not have it, and "no such column" must not become a 500.
  // (This assertion read `columns.includes(...) === false` against the base
  // chain, which was true only while 0107 was outside this branch. The merge
  // that brought 0107 in silently invalidated the premise, not the route.)
  await check('the lookup answers on a pre-0107 database (no legacy_receipt_number column)', async () => {
    seed()
    const baseColumns = rawDb.prepare('PRAGMA table_info("sales")').all().map((row) => row.name)
    if (baseColumns.includes('legacy_receipt_number')) {
      // 0107 and 0182 both index the column (0182's is an expression index
      // over it, P11-11), and SQLite refuses to drop a column any index
      // still references. Drop both indexes first, restore both below.
      rawDb.exec('DROP INDEX IF EXISTS idx_sales_legacy_receipt_number')
      rawDb.exec('DROP INDEX IF EXISTS idx_sales_legacy_receipt_base')
      rawDb.exec('ALTER TABLE sales DROP COLUMN legacy_receipt_number')
    }
    const columns = rawDb.prepare('PRAGMA table_info("sales")').all().map((row) => row.name)
    assert.ok(!columns.includes('legacy_receipt_number'), 'the pre-0107 shape must really be missing the column')
    // Driven through the query builder rather than the route: the route
    // caches a `true` probe for the life of the isolate on the explicit
    // reasoning that "columns are not dropped here" -- correct in production,
    // and it means the earlier cases in this file have already cached true,
    // so a route call here would test the stale cache rather than the SQL.
    // What must hold is that the pre-0107 shape produces a statement that
    // RUNS on a table without the column and still reports the field.
    const built = returnsRoute.buildReceiptLookupQuery({ query: '20260903', limit: 20, hasLegacyColumn: false })
    assert.ok(built, 'a real query still builds without the legacy column')
    const rows = rawDb.prepare(built.sql).all(built.params)
    assert.strictEqual(rows.length, 2, 'a pre-0107 database must answer, not fail on "no such column"')
    assert.strictEqual(rows[0].legacy_receipt_number, null, 'the field is still present in the payload, as NULL')
  })

  await check('once legacy_receipt_number exists it is matched and returned', async () => {
    seed()
    const cols = rawDb.prepare('PRAGMA table_info("sales")').all().map((row) => row.name)
    if (!cols.includes('legacy_receipt_number')) {
      rawDb.exec('ALTER TABLE sales ADD COLUMN legacy_receipt_number TEXT')
      rawDb.exec('CREATE INDEX IF NOT EXISTS idx_sales_legacy_receipt_number ON sales(legacy_receipt_number)')
    }
    // Bound, not inlined: the @name translator in lib/db.ts (and this
    // harness) rewrites @word anywhere in the SQL text, literals included.
    rawDb.prepare('UPDATE sales SET legacy_receipt_number = @legacy WHERE id = 1').run({ legacy: '004488@2026-09-03' })
    // The route caches a negative probe for a minute; call the exported
    // builder directly so this assertion tests the SQL, not the cache clock.
    const built = returnsRoute.buildReceiptLookupQuery({ query: '004488', limit: 20, hasLegacyColumn: true })
    assert.ok(built, 'a three-character query builds a real statement')
    const rows = rawDb.prepare(built.sql).all(built.params)
    assert.deepStrictEqual(rows.map((row) => row.receipt_number), ['20260903-143000'], 'the sale is found through its legacy number')
    assert.strictEqual(rows[0].legacy_receipt_number, '004488@2026-09-03', 'the legacy number rides along for display')

    const digitsOnly = returnsRoute.buildReceiptLookupQuery({ query: '00448820260903', limit: 20, hasLegacyColumn: true })
    const digitRows = rawDb.prepare(digitsOnly.sql).all(digitsOnly.params)
    assert.deepStrictEqual(digitRows.map((row) => row.receipt_number), ['20260903-143000'], 'digits-only also folds the legacy separators')

    // And the same query built for a table WITHOUT the column must never
    // name it -- that is what keeps the pre-0107 path alive.
    const legacyFree = returnsRoute.buildReceiptLookupQuery({ query: '004488', limit: 20, hasLegacyColumn: false })
    assert.ok(!legacyFree.sql.includes('s.legacy_receipt_number'), 'the pre-0107 statement must not reference the column at all')
  })

  console.log(`\n${passed} checks passed`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
