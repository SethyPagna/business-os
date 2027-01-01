const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')
// Regression test for the batch-aware restock fix in routes/returns.ts
// (POST / and PATCH /:id): a customer return whose item has a resolvable
// sale_item_id must restock into the EXACT product_batches lot that
// sale_item was sold from, not just bump the generic branch_stock
// aggregate -- and editing that return must reverse the same batch, not
// guess. Same approach as test-pending-actions-pure.cjs: transpile the
// REAL route file and lib/productBatches.ts, run them against a real
// in-memory SQLite database with the real migrations applied, and call
// the actual Hono app.request() the same way the real Worker would.
// Everything with no bearing on this fix (auth/audit/broadcast/cache/
// search/conflict-control) is stubbed to a permissive no-op; the batch
// resolution and restock/reverse logic under test is real.
//
// Run (from cloudflare/): node scripts/test-returns-batch-restock-pure.cjs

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
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

function seedRows(raw,seed) {
  return raw.prepare("SELECT value FROM system_flags WHERE key='stock_schema_epoch'").get() ? seedStockFixture(raw,seed) : seed()
}
let rawDb = openDb(loadAll())
// 6.0.905 (owner, 20 Oct 2026): a return is the tag beside the payment state (sales.return_state) and never a
// sale_status word; the word it used to write is read off the tag, and the column may hold no return word.
function returnWord(id) {
  const row = rawDb.prepare('SELECT sale_status,return_state FROM sales WHERE id=?').get([id])
  assert.ok(!['partial_return', 'returned'].includes(row.sale_status), `sale ${id} carries a retired word: ${row.sale_status}`)
  return row.return_state === 'full' ? 'returned' : row.return_state === 'partial' ? 'partial_return' : row.sale_status
}
assert.throws(()=>rawDb.prepare("INSERT INTO products(name) VALUES('unadmitted guard control')").run(),/stock_transaction_required/)
function deactivatePre0154LegacyLot(batchId) {
  const deactivate = () => seedRows(rawDb,()=>rawDb.prepare('UPDATE product_batches SET is_active=0 WHERE id=?').run([batchId]))
  assert.throws(deactivate, /Cannot deactivate a received lot/, 'current schema rejects positive-lot deactivation')
  // Legacy-corruption fixture only: preserve route refusal/race coverage even
  // though 0154 now prevents another writer from creating this state.
  const guard = rawDb.prepare("SELECT sql FROM sqlite_master WHERE name='positive_lot_reject_inactive_update_0154'").get().sql
  rawDb.exec('DROP TRIGGER positive_lot_reject_inactive_update_0154')
  try { deactivate() } finally { rawDb.exec(guard) }
}
let beforeBatchHook = null
let beforeOrdinaryWrite = null
let corruptNextReturnReceipt = false
let corruptNextReturnCreateReceipt = false
let corruptNextSaleRecordEvent = false
let failReturnCreatePostcommitRead = false
let failNextReturnCreateReceiptRead = false
let beforeLineageCoherenceHook = null
// Flatten node:sqlite's run() result the same way lib/db.ts's real
// D1Compat.run() does (see test-pending-actions-pure.cjs's own comment for
// why this matters) -- productBatches.ts and returns.ts both rely on
// `result.lastInsertRowid`/`result.changes` at the top level, not nested
// under `.meta`.
const db = {
  prepare(sql) {
    const stmt = rawDb.prepare(sql)
    const statementApi = {
      get: (params) => {
        if (failNextReturnCreateReceiptRead && /(?:FROM|JOIN) return_create_receipts/i.test(sql)) {
          failNextReturnCreateReceiptRead = false
          throw new Error('simulated postcommit receipt read failure')
        }
        if (beforeLineageCoherenceHook && /^SELECT CASE WHEN[\s\S]*undo_snapshots/i.test(sql.trim())) {
          const hook = beforeLineageCoherenceHook
          beforeLineageCoherenceHook = null
          hook()
        }
        return stmt.get(params)
      },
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
    if (beforeOrdinaryWrite && items.some((item) => item.sql.includes('ordinary_business_maintenance_guard'))) {
      const hook = beforeOrdinaryWrite
      beforeOrdinaryWrite = null
      await hook()
    }
    if (beforeBatchHook && items.some((item) => /INSERT INTO return_(?:mutation|create)_receipts/i.test(item.sql)
      || (/INSERT INTO returns/i.test(item.sql) && /supplier_return/.test(item.sql)))) {
      const hook = beforeBatchHook
      beforeBatchHook = null
      await hook()
    }
    if (corruptNextSaleRecordEvent) {
      const event = items.find((item) => /INSERT INTO sale_record_events/i.test(item.sql))
      if (event) {
        corruptNextSaleRecordEvent = false
        event.params.events = JSON.stringify([{ ...JSON.parse(event.params.events)[0], changes_json: '[]' }])
      }
    }
    if (corruptNextReturnReceipt) {
      const receipt = items.find((item) => /INSERT INTO return_mutation_receipts/i.test(item.sql))
      if (receipt) {
        corruptNextReturnReceipt = false
        receipt.params.responseJson = '{"id":"invalid","updated_at":1}'
      }
    }
    if (corruptNextReturnCreateReceipt) {
      const receipt = items.find((item) => /INSERT INTO return_create_receipts/i.test(item.sql))
      if (receipt) {
        corruptNextReturnCreateReceipt = false
        receipt.params.requestDigest = 'G'.repeat(64)
      }
    }
    const results = await rawDb.batch(items)
    if (failReturnCreatePostcommitRead && items.some((item) => /INSERT INTO return_create_receipts/i.test(item.sql))) {
      failReturnCreatePostcommitRead = false
      failNextReturnCreateReceiptRead = true
      throw new Error('simulated lost committed return batch response')
    }
    return results.map((r) => ({ ...r, changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) }))
  },
  async transaction(fn) { return fn(this) },
}
db.batchOnce = items => db.batch(items)
const fakeEnv = { DB: db }

function transpile(relPath) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const source = fs.readFileSync(sourcePath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  })
  return { sourcePath, outputText }
}

function loadReal(relPath, requireOverrides = {}) {
  const { sourcePath, outputText } = transpile(relPath)
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === './stockTransaction' || request === '../lib/stockTransaction') return stockTransaction
    if (request in requireOverrides) return requireOverrides[request]
    if (request.endsWith('/loyaltyEligibility')) return loadReal('lib/loyaltyEligibility.ts')
    return originalLoad.call(this, request, parent, isMain)
  }
  const moduleObj = { exports: {} }
  new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
    moduleObj.exports, withProductStockGuard(require), moduleObj, sourcePath, path.dirname(sourcePath),
  )
  Module._load = originalLoad
  return moduleObj.exports
}

// batchCode.ts is pure (no D1/Env dependency) -- productBatches.ts's
// receiveBatchStock now derives lot_code/batch_key through it, so it needs
// to be the real transpiled module here too, not left to fall through to
// node's own require() (which can't resolve a bare .ts file).
const stockTransaction = loadReal('lib/stockTransaction.ts')
const batchCode = loadReal('lib/batchCode.ts')

// Real, pure -- no stubbing needed.
const productBatches = loadReal('lib/productBatches.ts', { './receivingBranch': loadReal('lib/receivingBranch.ts'), './db': { getDb: () => db }, './batchCode': batchCode, './businessDateWindow': loadReal('lib/businessDateWindow.ts'), './sqlBinding': loadReal('lib/sqlBinding.ts'), './moneyPrecision': loadReal('lib/moneyPrecision.ts') })
// Fixture helper: drain a lot through the strict plan inside the stock transaction.
async function drainLot(database, input) {
  await stockTransaction.executeStockTransaction(database, productBatches.planRemoveStockFromBatch(input).statements, 'retry')
}
const permissions = loadReal('lib/permissions.ts')
const acquisitionCostAccess = loadReal('lib/acquisitionCostAccess.ts', { './permissions': permissions })
// P4-3: real, pure -- used by the new damaged-return-disposition tests below
// to confirm a "remove entirely" write_off is actually counted as a loss
// through the SAME kernel the stats surfaces use, not a parallel check.
const removalLosses = loadReal('lib/removalLosses.ts')

const FAKE_USER = { id: 1, username: 'tester', name: 'Test User', role_code: 'admin', permissions: JSON.stringify({ returns: true, product_cost_edit: true, product_cost_view: true }) }
// Swapped for one request at a time by reqAs() so a permission-shaped probe
// runs through the REAL lib/permissions tier resolution, not a stub of it.
let activeUser = FAKE_USER
let auditCalls = []

// N13: the shared actor / branch kernels these routes now import.
const actorSnapshotKernel = loadReal('lib/actorSnapshot.ts')
const branchRolesKernel = loadReal('lib/branchRoles.ts')
const anonymousCustomerKernel = loadReal('lib/anonymousCustomer.ts')
const moneyPrecisionKernel = loadReal('lib/moneyPrecision.ts')
const businessDateWindowKernel = loadReal('lib/businessDateWindow.ts')
const promotionRulesKernel = loadReal('lib/promotionRules.ts', { './moneyPrecision': moneyPrecisionKernel, './businessDateWindow': businessDateWindowKernel })
const saleItemPricingKernel = loadReal('lib/saleItemPricing.ts', {
  './businessDateWindow': businessDateWindowKernel,
  './moneyPrecision': moneyPrecisionKernel, './promotionRules': promotionRulesKernel,
})
const productMergeLineageKernel = loadReal('lib/productMergeLineage.ts')
const saleMoneyPrecisionKernel = loadReal('lib/saleMoneyPrecision.ts', { './moneyPrecision': moneyPrecisionKernel })
const saleCreationSnapshotKernel = loadReal('lib/saleCreationSnapshot.ts', {
  './actorSnapshot': actorSnapshotKernel, './saleMoneyPrecision': saleMoneyPrecisionKernel,
})
const refundMoneyPrecisionKernel = loadReal('lib/refundMoneyPrecision.ts', {
  './moneyPrecision': moneyPrecisionKernel, './saleMoneyPrecision': saleMoneyPrecisionKernel,
})
const customerReturnEntitlementKernel = loadReal('lib/customerReturnEntitlement.ts', {
  './moneyPrecision': moneyPrecisionKernel, './refundMoneyPrecision': refundMoneyPrecisionKernel,
  './saleItemPricing': saleItemPricingKernel, './saleMoneyPrecision': saleMoneyPrecisionKernel,
})
const saleRecordsContract = {
  SALE_RECORD_KINDS: ['sale_created', 'status_changed', 'item_added', 'item_removed', 'item_quantity_changed', 'items_replaced', 'driver_changed', 'delivery_fee_changed', 'delivery_cost_changed', 'delivery_added', 'customer_changed', 'membership_changed', 'payment_changed', 'payment_settled', 'cancelled', 'legacy_sale_change'],
  SALE_RECORD_FIELDS: ['receipt_number', 'sale_status', 'items', 'total_usd', 'payment', 'delivery', 'customer', 'membership', 'item', 'quantity', 'removed_items', 'added_items', 'delivery_fee_usd', 'actual_delivery_cost_usd', 'is_delivery', 'driver', 'payment_method', 'payment_details', 'amount_paid_usd', 'amount_paid_khr', 'change_usd', 'change_khr', 'cancel_reason', 'cancel_note'],
}
const saleRecordEventsKernel = loadReal('lib/saleRecordEvents.ts', { './saleRecords': saleRecordsContract })
const returnExchangeIntentKernel = loadReal('lib/returnExchangeIntent.ts')
const returnCreateActionKernel = loadReal('lib/returnCreateAction.ts', {
  './returnExchangeIntent': returnExchangeIntentKernel,
  './saleRecordEvents': saleRecordEventsKernel, './moneyPrecision': moneyPrecisionKernel,
  './customerReturnEntitlement': customerReturnEntitlementKernel,
})
const saleBulkStatusKernel = {
  bulkAssertion: (predicate, params = {}) => ({ sql: `INSERT INTO sale_bulk_guards(guard_value) SELECT CASE WHEN (${predicate}) THEN 1 ELSE 0 END`, params }),
  saleRevisionGuard: (id, revision) => ({
    sql: `INSERT INTO sale_bulk_guards(guard_value) SELECT CASE WHEN (
      NOT EXISTS(SELECT 1 FROM system_flags WHERE key='maintenance')
      AND EXISTS(SELECT 1 FROM sales WHERE id=@id)
      AND COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@id),0)=@revision
    ) THEN 1 ELSE 0 END`,
    params: { id, revision },
  }),
}
// 6.0.958: the quote-plan lib the route now imports, REAL over the same kernels; the exchange itself has its own native test.
const customerReturnQuotePlanKernel = loadReal('lib/customerReturnQuotePlan.ts', {
  './customerReturnEntitlement': customerReturnEntitlementKernel, './productMergeLineage': productMergeLineageKernel, './returnRefundSplit': bundledKernel('lib/returnRefundSplit.ts'),
  './saleRecordEvents': saleRecordEventsKernel, './saleMoneyPrecision': saleMoneyPrecisionKernel,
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
  '../lib/branchRoleGuards': loadReal('lib/branchRoleGuards.ts', { './branchRoles': branchRolesKernel }),
  '../lib/branchRoles': branchRolesKernel,
  '../lib/branchEffect': loadReal('lib/branchEffect.ts', { './branchRoles': branchRolesKernel, './sqlBinding': loadReal('lib/sqlBinding.ts') }),
  '../lib/actorSnapshot': actorSnapshotKernel,
  '../lib/saleCreationSnapshot': saleCreationSnapshotKernel,
  // N21: the display-address kernel, REAL. A stub resolves every address to
  // undefined and would make the assertion below agree with itself.
  '../lib/contactOptions': loadReal('lib/contactOptions.ts'),
  '../lib/anonymousCustomer': anonymousCustomerKernel,
  '../lib/db': { getDb: () => db },
  '../lib/businessMaintenanceGuard': loadReal('lib/businessMaintenanceGuard.ts'),
  // routes/returns.ts buckets return dates in UTC+7 through the pure
  // businessDateWindow helpers; provide the real module so its date SQL resolves.
  '../lib/businessDateWindow': loadReal('lib/businessDateWindow.ts'),
  // Real, pure -- its chunking is what keeps these reads inside D1's
  // 100-bound-parameter limit, so a stub would test the stub.
  '../lib/sqlBinding': loadReal('lib/sqlBinding.ts'),
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', activeUser); return next() } },
  '../lib/audit': { changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }), isSecretShapedAuditKey: () => false, audit: async (...args) => { auditCalls.push(args) } },
  '../lib/telegram': { sendReturnTelegramEvent: async () => false, sendTelegramEvent: async () => false, formatSaleTelegramLines: () => [], formatSaleStatusTelegramLines: () => [] },
  '../lib/stockCrossingAlert': { recordStockCrossings: async () => ({ crossings: 0, claimed: 0, sent: 0 }) },
  '../lib/permissions': permissions,
  '../lib/conflictControl': loadReal('lib/conflictControl.ts'),
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {}, bumpVersions: async () => {} },
  '../lib/returnBulkAction': { applyReturnBulkAction: async () => ({}), applyReturnBulkActionOutcome: async () => ({ receipt: {}, wrote: false }), notifyReturnBulkAction: async () => {}, readReplacementOutstanding: async () => [], ReturnBulkError: class ReturnBulkError extends Error {} },
  '../lib/returnLegacyConvert': { RETURN_LEGACY_CONVERT_KIND: 'return.legacy_convert', canConvertLegacyReturns: () => false, notifyLegacyReturnConversion: async () => {}, planLegacyReturnConversion: async () => { throw new Error('covered by test-return-legacy-convert-native.cjs') }, applyLegacyReturnConversion: async () => { throw new Error('covered by test-return-legacy-convert-native.cjs') }, ReturnLegacyConvertError: class ReturnLegacyConvertError extends Error {} },
  '../lib/saleBulkStatus': saleBulkStatusKernel,
  '../lib/saleRecordEvents': saleRecordEventsKernel,
  '../lib/returnCreateAction': returnCreateActionKernel,
  // 6.0.925's failure text (it imports nothing): the route's two fixed-text 500s, a failed supplier return and a failed return edit, answer through it.
  '../lib/failureText': loadReal('lib/failureText.ts'),
  // Security follow-up B: the replacement-price floor and the supplier-return receipt the route now imports, REAL over the same kernels.
  '../lib/discountLimit': loadReal('lib/discountLimit.ts'),
  '../lib/returnReplacementPrice': loadReal('lib/returnReplacementPrice.ts', {
    './permissions': permissions, './moneyPrecision': moneyPrecisionKernel, './promotionRules': promotionRulesKernel,
    './saleItemPricing': saleItemPricingKernel, './sqlBinding': loadReal('lib/sqlBinding.ts'), './discountLimit': loadReal('lib/discountLimit.ts'),
  }),
  '../lib/supplierReturnReceipt': loadReal('lib/supplierReturnReceipt.ts', { './saleRecordEvents': saleRecordEventsKernel }),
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
  '../lib/customerReturnEntitlement': customerReturnEntitlementKernel,
  '../lib/productMergeLineage': productMergeLineageKernel,
  '../lib/saleMoneyPrecision': saleMoneyPrecisionKernel,
  '../lib/searchMatch': { buildLikeAliasClause: () => '1=1', tokenizeSearchTermGroups: () => [], normalizeSearchText: (value) => String(value || '') },
  '../lib/productBatches': productBatches,
  // K2 (Part 410): real, pure -- the three-way stock_action + Replace
  // kernel the route now imports (test-returns-replace-damaged-pure.cjs
  // covers it in isolation; here it runs under the real route).
  '../lib/returnsStock': loadReal('lib/returnsStock.ts', { './db': { getDb: () => db }, './productBatches': productBatches, './sqlBinding': loadReal('lib/sqlBinding.ts'), './stockCondition': loadReal('lib/stockCondition.ts') }),
  // P4-3: routes/returns.ts now reads TAGGED_DISPOSAL_MOVEMENT_TYPE directly
  // (its postcondition movement-count check), so the route itself needs the
  // real module too, not just returnsStock.ts's copy above.
  '../lib/stockCondition': loadReal('lib/stockCondition.ts'),
  // Part 519 (session 0b) gave the route a datetime return-number generator;
  // the real one reads the DB for same-second collisions -- a deterministic
  // stub keeps this suite's return numbers stable.
  // J7: the real generator reads its candidates with ONE call (readTaken(candidates) -> the taken ones); this stub keeps the fixed clock and the two-digit suffix ladder.
  '../lib/receiptNumber': { uniqueBusinessDateTimeNumber: async (prefix, readTaken) => {
    const base = `${prefix ? `${prefix}-` : ''}20260830-120000`
    const ladder = [base, ...Array.from({ length: 99 }, (_, index) => `${base}-${String(index + 1).padStart(2, '0')}`)]
    // The frozen stock-bridge fixture route (fixtures/stock-bridge-*/returns.ts.txt) still probes ONE candidate at a time: its callback is a boolean `exists(candidate)`.
    let taken = null
    try { const got = await readTaken(ladder); taken = typeof got === 'boolean' ? null : new Set(got) } catch { taken = null }
    if (taken === null) {
      for (const candidate of ladder) if (!await readTaken(candidate)) return candidate
      throw new Error('test receipt space exhausted')
    }
    const free = ladder.find((candidate) => !taken.has(candidate))
    if (!free) throw new Error('test receipt space exhausted')
    return free
  } },
  // Real money kernel -- the replacement sale derives its totals through the
  // same function routes/sales.ts uses, so it must be the real one here too.
  '../lib/saleTotals': loadReal('lib/saleTotals.ts', {
    './moneyPrecision': moneyPrecisionKernel, './saleMoneyPrecision': saleMoneyPrecisionKernel,
  }),
})

const app = returnsRoute.default

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

function seed() {
  seedRows(rawDb,()=>rawDb.prepare("UPDATE settings SET value='false' WHERE key='loyalty_points_enabled'").run())
  auditCalls = []
  seedRows(rawDb,()=>rawDb.exec(`INSERT INTO system_flags(key,value) VALUES('sale_record_events_reset_guard','{"mode":"reset","token":"return-test-seed"}')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value;
    DELETE FROM sale_record_events; DELETE FROM return_mutation_receipts; DELETE FROM return_create_receipts; DELETE FROM return_create_guards;
    DELETE FROM system_flags WHERE key='sale_record_events_reset_guard';
    DELETE FROM return_bulk_guards; DELETE FROM sale_bulk_guards;
    DELETE FROM branch_batch_stock; DELETE FROM product_batches; DELETE FROM branch_stock; DELETE FROM damaged_stock_lots; UPDATE products SET stock_quantity=0; DELETE FROM products; DELETE FROM branches; DELETE FROM sale_items; DELETE FROM sale_item_batch_allocations; DELETE FROM sales; DELETE FROM customers; DELETE FROM returns; DELETE FROM return_items; DELETE FROM return_item_batch_allocations; DELETE FROM inventory_movements; DELETE FROM damaged_stock_lots; DELETE FROM return_replacement_items;`))
  seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branches (id, name, is_active, is_default) VALUES (1, \'Shop\', 1, 1)').run())
  seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branches (id, name, is_active, is_default) VALUES (2, \'Warehouse\', 1, 0)').run())
  seedRows(rawDb,()=>rawDb.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (1, 'Widget', 1, 0)").run())
  seedRows(rawDb,()=>rawDb.prepare("INSERT INTO products (id, name, is_active, stock_quantity, selling_price_usd) VALUES (2, 'Different Serum', 1, 0, 10)").run())
  seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sales (id, branch_id) VALUES (1, 1)").run())
}

/** A return recorded without a sale, as only older versions could: made on sale line `line`, then taken off the sale. */
async function oldReturnWithoutSale(line, reason, quantity) {
  seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, branch_id) VALUES (?, 1, 1, ?, 1)').run([line, quantity]))
  const created = await req('POST', '/', { sale_id: 1, reason, branch_id: 1, items: [{ sale_item_id: line, product_id: 1, quantity, return_to_stock: true, branch_id: 1 }] })
  assert.strictEqual(created.status, 200, JSON.stringify(created.json))
  seedRows(rawDb,()=>{
    rawDb.prepare('UPDATE return_items SET sale_item_id=NULL WHERE return_id=?').run([created.json.id])
    rawDb.prepare('UPDATE return_item_batch_allocations SET sale_item_id=NULL WHERE return_item_id IN (SELECT id FROM return_items WHERE return_id=?)').run([created.json.id])
    rawDb.prepare('UPDATE returns SET sale_id=NULL WHERE id=?').run([created.json.id])
  })
  return created
}

function seedReplacementStock() {
  seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (2, 1, 10)').run())
  seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity = 10 WHERE id = 2').run())
  seedRows(rawDb,()=>rawDb.prepare("INSERT INTO product_batches (variant_product_id, batch_key, lot_code, received_at, is_active, batch_number) VALUES (2, 'replacement-lot', 'REPL-LOT', '2026-08-01', 1, 1)").run())
  const batchId = Number(rawDb.prepare('SELECT id FROM product_batches WHERE variant_product_id = 2').get().id)
  seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (?, 1, 5)').run([batchId]))
  return batchId
}

// routes/returns.ts fires several c.executionCtx.waitUntil(...) calls after
// each write (broadcast/cache-bump side effects, unrelated to the batch
// logic under test) -- Hono's Context throws "This context has no
// ExecutionContext" if none is supplied, since app.request()'s real Worker
// caller always provides one. A minimal fake that runs the callback
// immediately (no real background-task deferral needed in a synchronous
// test) is enough; passThroughOnException is provided for the same reason
// even though nothing here calls it.
const fakeExecutionCtx = { waitUntil: (p) => { p?.catch?.(() => {}) }, passThroughOnException: () => {} }

// A return belongs to a sale. A case that does not care which one gets its items sold on sale 1, at the price and in the number it returns; the same request again names the same lines.
const soldFor = new Map()
function onSaleOne(body) {
  if ('sale_id' in body || !Array.isArray(body.items)) return body
  const known = soldFor.get(body.client_request_id)
  if (known && rawDb.prepare('SELECT 1 FROM sale_items WHERE id=?').get([known[0]])) return { ...body, sale_id: 1, items: body.items.map((item, index) => ({ sale_item_id: known[index], ...item })) }
  const lines = body.items.map((item) => {
    let id
    seedRows(rawDb,()=>{ id = Number(rawDb.prepare(`INSERT INTO sale_items(sale_id,product_id,product_name,quantity,branch_id,applied_price_usd,applied_price_khr,cost_price_usd,cost_price_khr) VALUES(1,?,?,?,?,?,?,?,?)`)
      .run([item.product_id, item.product_name ?? null, item.quantity, item.branch_id ?? null, item.applied_price_usd ?? null, item.applied_price_khr ?? null, item.cost_price_usd ?? null, item.cost_price_khr ?? null]).lastInsertRowid) })
    return id
  })
  soldFor.set(body.client_request_id, lines)
  return { ...body, sale_id: 1, items: body.items.map((item, index) => ({ sale_item_id: lines[index], ...item })) }
}

async function req(method, url, body) {
  let requestBody = body
  if (method === 'POST' && url === '/' && body && typeof body === 'object') {
    requestBody = onSaleOne({ client_request_id: body.client_request_id || `return-create-${crypto.randomUUID()}`, ...body })
  }
  if (method === 'PATCH' && /^\/\d+$/.test(url) && body && typeof body === 'object') {
    const returnId = Number(url.slice(1))
    const current = rawDb.prepare('SELECT updated_at FROM returns WHERE id=@id').get({ id: returnId })
    requestBody = {
      client_request_id: body.client_request_id || `return-edit-${crypto.randomUUID()}`,
      expected_updated_at: Object.prototype.hasOwnProperty.call(body, 'expected_updated_at') ? body.expected_updated_at : current?.updated_at,
      ...body,
    }
  }
  return reqExact(method, url, requestBody)
}

async function reqExact(method, url, body) {
  const res = await app.request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body != null ? JSON.stringify(body) : undefined,
  }, fakeEnv, fakeExecutionCtx)
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

async function reqAs(user, method, url, body) {
  activeUser = user
  try {
    return await req(method, url, body)
  } finally {
    activeUser = FAKE_USER
  }
}

async function main() {
  await check('v1 customer return writes exact net entitlement, snapshots and stock under one stale-graph guard', async () => {
    seed()
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 2, lotCode: 'V1-LOT' })
    await drainLot(db, { batchId: batch.batchId, productId: 1, branchId: 1, quantity: 1 })
    const pricingPool = { version: 1, pool_key: 'return-v1-pool', evaluation_time: '2026-09-13T00:00:00.000Z',
      exchange_rate: 4000, rules: [], lines: [{ line_key: 'return-v1-line', source: 'selling',
        product: { id: 1, selling_price_usd: 10, selling_price_khr: 40000, wholesale_price_usd: null,
          discount_enabled: false, discount_amount_usd: 0, discount_amount_khr: 0, discount_percent: 0 },
        selling_price_input_usd: null, manual: { type: 'none', value: 0 } }] }
    const allocation = { version: 1, lines: [{ line_key: 'return-v1-line', amount: 10 }],
      discount_usd: 1, membership_discount_usd: 0, tax_usd: 0.5 }
    const pricing = saleItemPricingKernel.materializeCapturedPricingRow({ id: 1, product_id: 1 }, pricingPool,
      { 'return-v1-line': 1 }, 'return-v1-line', allocation)
    seedRows(rawDb,()=>rawDb.prepare(`UPDATE sales SET receipt_number='V1-SALE',exchange_rate=4000,subtotal_usd=10,discount_usd=1,
      membership_discount_usd=0,tax_usd=.5,calculated_total_usd=9.5,rounding_adjustment_usd=0,total_usd=9.5,
      money_precision_version=1,sale_status='completed',status_before_return=NULL WHERE id=1`).run())
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,branch_id,batch_id,cost_price_usd,cost_price_khr,
      total_usd,total_khr,base_price_usd,base_price_khr,applied_price_usd,applied_price_khr,
      product_discount_usd,product_discount_khr,manual_discount_usd,manual_discount_khr,
      manual_discount_type,manual_discount_value,price_mode,pricing_snapshot_json)
      VALUES(@id,1,@product_id,'Widget',@quantity,1,@batch_id,NULL,NULL,@total_usd,@total_khr,@base_price_usd,@base_price_khr,
        @applied_price_usd,@applied_price_khr,@product_discount_usd,@product_discount_khr,@manual_discount_usd,@manual_discount_khr,
        @manual_discount_type,@manual_discount_value,@price_mode,@pricing_snapshot_json)`).run({ ...pricing, batch_id: batch.batchId }))
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO sale_item_batch_allocations(sale_item_id,batch_id,branch_id,quantity,released_quantity)
      VALUES(1,?,1,1,0)`).run([batch.batchId]))

    const capability = await req('GET', '/capabilities')
    assert.strictEqual(capability.status, 200)
    assert.deepStrictEqual(capability.json, { customer_return_create_version: 1, customer_return_edit_version: 0 })
    const quoteResponse = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 1 }] })
    assert.strictEqual(quoteResponse.status, 200, JSON.stringify(quoteResponse.json))
    assert.strictEqual(quoteResponse.json.customer_return_create_version, 1)
    const { customer_return_create_version: _create, customer_return_edit_version: _edit, ...expectedQuote } = quoteResponse.json
    assert.strictEqual(expectedQuote.calculated_refund_usd, 9.5)
    assert.strictEqual(expectedQuote.total_refund_usd, 9.5)
    const body = { client_request_id: 'v1-customer-return', money_precision_version: 1, sale_id: 1,
      reason: 'Exact net entitlement', expected_quote: expectedQuote,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'restock', branch_id: 1,
        cost_price_usd: 999, cost_price_khr: 3996000 }] }
    assert.deepStrictEqual(returnCreateActionKernel.canonicalReturnCreateIntent(body).expected_quote, expectedQuote)

    beforeBatchHook = async () => seedRows(rawDb,()=>rawDb.prepare('UPDATE sales SET tax_usd=.6 WHERE id=1').run())
    const stale = await req('POST', '/', body)
    assert.strictEqual(stale.status, 409, JSON.stringify(stale.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)
    seedRows(rawDb,()=>rawDb.prepare('UPDATE sales SET tax_usd=.5 WHERE id=1').run())

    const refreshedQuoteResponse = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 1 }] })
    const { customer_return_create_version: _freshCreate, customer_return_edit_version: _freshEdit,
      ...refreshedExpectedQuote } = refreshedQuoteResponse.json
    const refreshedBody = { ...body, expected_quote: refreshedExpectedQuote }
    beforeBatchHook = async () => seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO returns(id,sale_id,status,return_scope,total_refund_usd)
      VALUES(99,1,'completed','customer',0)`).run())
    const priorGraphStale = await req('POST', '/', refreshedBody)
    assert.strictEqual(priorGraphStale.status, 409, JSON.stringify(priorGraphStale.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns WHERE id<>99').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity, 1)
    seedRows(rawDb,()=>rawDb.prepare('DELETE FROM returns WHERE id=99').run())

    const postConflictQuoteResponse = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 1 }] })
    assert.strictEqual(postConflictQuoteResponse.status, 200, JSON.stringify(postConflictQuoteResponse.json))
    const { customer_return_create_version: _postConflictCreate, customer_return_edit_version: _postConflictEdit,
      ...postConflictExpectedQuote } = postConflictQuoteResponse.json
    const postConflictBody = { ...body, expected_quote: postConflictExpectedQuote }

    const deniedUser = { id: 4, username: 'no-read', name: 'No Read',
      permissions: JSON.stringify({ returns: true, 'returns:view': false }) }
    const denied = await reqAs(deniedUser, 'POST', '/', { ...postConflictBody, client_request_id: 'v1-no-read' })
    assert.strictEqual(denied.status, 403, JSON.stringify(denied.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)

    failReturnCreatePostcommitRead = true
    const unknown = await req('POST', '/', postConflictBody)
    assert.strictEqual(unknown.status, 503, JSON.stringify(unknown.json))
    assert.strictEqual(unknown.json.code, 'unknown_outcome')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 1, 'unknown response retains committed receipt')
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([batch.batchId]).quantity, 2)
    const created = await req('POST', '/', postConflictBody)
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))
    const header = rawDb.prepare(`SELECT money_precision_version,calculated_refund_usd,rounding_adjustment_usd,
      total_refund_usd,total_refund_khr FROM returns WHERE id=?`).get([created.json.id])
    assert.deepStrictEqual({ ...header }, { money_precision_version: 1, calculated_refund_usd: 9.5,
      rounding_adjustment_usd: 0, total_refund_usd: 9.5, total_refund_khr: 38000 })
    const item = rawDb.prepare(`SELECT sale_item_id,quantity,applied_price_usd,cost_price_usd,cost_price_khr,total_usd,total_khr,refund_snapshot_json
      FROM return_items WHERE return_id=?`).get([created.json.id])
    assert.strictEqual(item.total_usd, 9.5)
    assert.strictEqual(item.total_khr, 38000)
    assert.strictEqual(item.cost_price_usd, null, 'unknown captured sale cost stays unknown')
    assert.strictEqual(item.cost_price_khr, null, 'posted cost cannot fill a missing captured sale cost')
    assert.strictEqual(customerReturnEntitlementKernel.parseCustomerReturnRefundSnapshot(item.refund_snapshot_json).net_entitlement_usd, 9.5)
    const movement = rawDb.prepare(`SELECT unit_cost_usd,unit_cost_khr FROM inventory_movements
      WHERE reference_id=? AND movement_type='return'`).get([created.json.id])
    assert.deepStrictEqual({ ...movement }, { unit_cost_usd: null, unit_cost_khr: null })
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([batch.batchId]).quantity, 2)
    const retried = await req('POST', '/', postConflictBody)
    assert.deepStrictEqual(retried.json, created.json)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([batch.batchId]).quantity, 2)
    const spoofedCostRetry = await req('POST', '/', { ...postConflictBody,
      items: postConflictBody.items.map(row => ({ ...row, cost_price_usd: 777, cost_price_khr: 3108000 })) })
    assert.deepStrictEqual(spoofedCostRetry.json, created.json, 'unhashed posted costs cannot alter authoritative persisted costs')
    const changedExpected = { ...refreshedExpectedQuote, calculated_refund_usd: 9.4, total_refund_usd: 9.4,
      total_refund_khr: 37600, items: refreshedExpectedQuote.items.map(row => ({ ...row, total_usd: 9.4, total_khr: 37600,
        applied_price_usd: 9.4, applied_price_khr: 37600 })) }
    const reused = await req('POST', '/', { ...postConflictBody, expected_quote: changedExpected })
    assert.strictEqual(reused.status, 409)
    assert.strictEqual(reused.json.code, 'idempotency_conflict')
    const edit = await req('PATCH', `/${created.json.id}`, { reason: 'blocked v1 edit' })
    assert.strictEqual(edit.status, 409)
    assert.strictEqual(edit.json.code, 'customer_return_edit_v1_not_supported')
  })

  await check('v1 create keeps fractional sale capacity exact after a prior partial return', async () => {
    seed()
    const pricingPool = { version: 1, pool_key: 'fractional-return-pool', evaluation_time: '2026-09-13T00:00:00.000Z',
      exchange_rate: 4000, rules: [], lines: [{ line_key: 'fractional-return-line', source: 'selling',
        product: { id: 1, selling_price_usd: 10, selling_price_khr: 40000, wholesale_price_usd: null,
          discount_enabled: false, discount_amount_usd: 0, discount_amount_khr: 0, discount_percent: 0 },
        selling_price_input_usd: null, manual: { type: 'none', value: 0 } }] }
    const allocation = { version: 1, lines: [{ line_key: 'fractional-return-line', amount: 3 }],
      discount_usd: 0, membership_discount_usd: 0, tax_usd: 0 }
    const pricing = saleItemPricingKernel.materializeCapturedPricingRow({ id: 1, product_id: 1 }, pricingPool,
      { 'fractional-return-line': 0.3 }, 'fractional-return-line', allocation)
    seedRows(rawDb,()=>rawDb.prepare(`UPDATE sales SET receipt_number='FRACTIONAL-SALE',exchange_rate=4000,subtotal_usd=3,
      discount_usd=0,membership_discount_usd=0,tax_usd=0,calculated_total_usd=3,rounding_adjustment_usd=0,
      total_usd=3,money_precision_version=1,sale_status='completed',status_before_return=NULL WHERE id=1`).run())
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,branch_id,
      total_usd,total_khr,base_price_usd,base_price_khr,applied_price_usd,applied_price_khr,
      product_discount_usd,product_discount_khr,manual_discount_usd,manual_discount_khr,
      manual_discount_type,manual_discount_value,price_mode,pricing_snapshot_json)
      VALUES(@id,1,@product_id,'Widget',@quantity,1,@total_usd,@total_khr,@base_price_usd,@base_price_khr,
        @applied_price_usd,@applied_price_khr,@product_discount_usd,@product_discount_khr,@manual_discount_usd,@manual_discount_khr,
        @manual_discount_type,@manual_discount_value,@price_mode,@pricing_snapshot_json)`).run(pricing))
    const priorQuote = await returnsRoute.customerReturnQuoteFromDb(db, 1, [{ sale_item_id: 1, quantity: 0.1 }])
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO returns(id,sale_id,status,return_scope,money_precision_version,calculated_refund_usd,
      rounding_adjustment_usd,total_refund_usd,total_refund_khr) VALUES(98,1,'completed','customer',1,@calculated,@rounding,@usd,@khr)`).run({
      calculated: priorQuote.calculated_refund_usd, rounding: priorQuote.rounding_adjustment_usd,
      usd: priorQuote.total_refund_usd, khr: priorQuote.total_refund_khr,
    }))
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO return_items(return_id,sale_item_id,product_id,product_name,quantity,total_usd,total_khr,
      applied_price_usd,applied_price_khr,stock_action,refund_snapshot_json)
      VALUES(98,1,1,'Widget',.1,@usd,@khr,@appliedUsd,@appliedKhr,'none',@snapshot)`).run({
      usd: priorQuote.items[0].total_usd, khr: priorQuote.items[0].total_khr,
      appliedUsd: priorQuote.items[0].applied_price_usd, appliedKhr: priorQuote.items[0].applied_price_khr,
      snapshot: priorQuote.items[0].refund_snapshot_json,
    }))
    const quote = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 0.2 }] })
    assert.strictEqual(quote.status, 200, JSON.stringify(quote.json))
    const { customer_return_create_version: _create, customer_return_edit_version: _edit, ...expectedQuote } = quote.json
    const created = await req('POST', '/', { client_request_id: 'v1-fractional-create', money_precision_version: 1,
      sale_id: 1, reason: 'Fractional remainder', expected_quote: expectedQuote,
      items: [{ sale_item_id: 1, quantity: 0.2, stock_action: 'none', branch_id: 1 }] })
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))
    assert.strictEqual(returnWord(1), 'returned')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns WHERE sale_id=1').get().n, 2)
  })

  await check('v1 return quote and create accept only guarded sale-item merge lineage across undo, redo and races', async () => {
    seed()
    const pricingPool = { version: 1, pool_key: 'merged-return-pool', evaluation_time: '2026-09-13T00:00:00.000Z',
      exchange_rate: 4000, rules: [], lines: [{ line_key: 'merged-return-line', source: 'selling',
        product: { id: 1, selling_price_usd: 10, selling_price_khr: 40000, wholesale_price_usd: null,
          discount_enabled: false, discount_amount_usd: 0, discount_amount_khr: 0, discount_percent: 0 },
        selling_price_input_usd: null, manual: { type: 'none', value: 0 } }] }
    const allocation = { version: 1, lines: [{ line_key: 'merged-return-line', amount: 10 }],
      discount_usd: 0, membership_discount_usd: 0, tax_usd: 0 }
    const pricing = saleItemPricingKernel.materializeCapturedPricingRow({ id: 1, product_id: 1 }, pricingPool,
      { 'merged-return-line': 1 }, 'merged-return-line', allocation)
    seedRows(rawDb,()=>rawDb.prepare(`UPDATE sales SET receipt_number='MERGED-V1-SALE',exchange_rate=4000,subtotal_usd=10,
      discount_usd=0,membership_discount_usd=0,tax_usd=0,calculated_total_usd=10,rounding_adjustment_usd=0,
      total_usd=10,money_precision_version=1,sale_status='completed',status_before_return=NULL WHERE id=1`).run())
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,branch_id,
      total_usd,total_khr,base_price_usd,base_price_khr,applied_price_usd,applied_price_khr,
      product_discount_usd,product_discount_khr,product_discount_type,product_discount_label,
      manual_discount_usd,manual_discount_khr,manual_discount_type,manual_discount_value,price_mode,pricing_snapshot_json)
      VALUES(@id,1,2,'Different Serum',@quantity,1,@total_usd,@total_khr,@base_price_usd,@base_price_khr,
        @applied_price_usd,@applied_price_khr,@product_discount_usd,@product_discount_khr,@product_discount_type,@product_discount_label,
        @manual_discount_usd,@manual_discount_khr,@manual_discount_type,@manual_discount_value,@price_mode,@pricing_snapshot_json)`).run(pricing))

    const unproven = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 1 }] })
    assert.strictEqual(unproven.status, 409, JSON.stringify(unproven.json))
    assert.strictEqual(unproven.json.code, 'product_merge_lineage_conflict')
    const evidence = rawDb.prepare(`INSERT INTO undo_snapshots(kind,status,payload_json)
      VALUES('product.merge','applied',@payload) RETURNING id`).get({
      payload: JSON.stringify({ dupId: 1, keeperId: 2, reparentedSaleItemIds: [1] }),
    })
    beforeLineageCoherenceHook = () => seedRows(rawDb,()=>rawDb.prepare("UPDATE undo_snapshots SET status='reversed' WHERE id=?").run([evidence.id]))
    const racedQuote = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 1 }] })
    assert.strictEqual(racedQuote.status, 409, JSON.stringify(racedQuote.json))
    assert.strictEqual(racedQuote.json.code, 'product_merge_lineage_conflict')
    seedRows(rawDb,()=>rawDb.prepare("UPDATE undo_snapshots SET status='applied' WHERE id=?").run([evidence.id]))
    const quotedMerged = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 1 }] })
    assert.strictEqual(quotedMerged.status, 200, JSON.stringify(quotedMerged.json))

    seedRows(rawDb,()=>rawDb.prepare("UPDATE undo_snapshots SET status='reversed' WHERE id=?").run([evidence.id]))
    seedRows(rawDb,()=>rawDb.prepare('UPDATE sale_items SET product_id=1 WHERE id=1').run())
    const quotedAfterUndo = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 1 }] })
    assert.strictEqual(quotedAfterUndo.status, 200, JSON.stringify(quotedAfterUndo.json))
    seedRows(rawDb,()=>rawDb.prepare("UPDATE undo_snapshots SET status='applied' WHERE id=?").run([evidence.id]))
    seedRows(rawDb,()=>rawDb.prepare('UPDATE sale_items SET product_id=2 WHERE id=1').run())
    const quotedAfterRedo = await req('POST', '/quote', { sale_id: 1, items: [{ sale_item_id: 1, quantity: 1 }] })
    assert.strictEqual(quotedAfterRedo.status, 200, JSON.stringify(quotedAfterRedo.json))
    const { customer_return_create_version: _create, customer_return_edit_version: _edit, ...expectedQuote } = quotedAfterRedo.json
    const body = { client_request_id: 'v1-merged-create', money_precision_version: 1, sale_id: 1,
      reason: 'Merged product identity', expected_quote: expectedQuote,
      items: [{ sale_item_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }] }

    beforeBatchHook = async () => seedRows(rawDb,()=>rawDb.prepare("UPDATE undo_snapshots SET status='reversed' WHERE id=?").run([evidence.id]))
    const raced = await req('POST', '/', body)
    assert.strictEqual(raced.status, 409, JSON.stringify(raced.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)
    seedRows(rawDb,()=>rawDb.prepare("UPDATE undo_snapshots SET status='applied' WHERE id=?").run([evidence.id]))
    const created = await req('POST', '/', body)
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))
    const item = rawDb.prepare('SELECT product_id,refund_snapshot_json FROM return_items WHERE return_id=?').get([created.json.id])
    assert.strictEqual(item.product_id, 2, 'the live keeper remains the return stock/report identity')
    assert.strictEqual(JSON.parse(item.refund_snapshot_json).source_pricing_snapshot_digest,
      await saleRecordEventsKernel.sha256Hex(pricing.pricing_snapshot_json), 'immutable captured pricing identity stays unchanged')
  })

  await check('legacy-sale event lots use the return business date and failed lot writes roll back create/edit/retry', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items(id,sale_id,product_id,quantity,batch_id) VALUES(1,1,1,5,NULL)').run())
    const body = { client_request_id: 'legacy-return-provenance', sale_id: 1, branch_id: 1, reason: 'Legacy',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 3, stock_action: 'restock' }] }
    rawDb.exec("CREATE TRIGGER fail_test_return_lot BEFORE INSERT ON product_batches BEGIN SELECT RAISE(ABORT,'test lot storage failure'); END")
    const failed = await req('POST', '/', body)
    assert.ok([409, 500].includes(failed.status), JSON.stringify(failed.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM branch_stock').get().n, 0)
    rawDb.exec('DROP TRIGGER fail_test_return_lot')
    const created = await req('POST', '/', body)
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))
    const lot = rawDb.prepare('SELECT pb.id,pb.received_at FROM product_batches pb JOIN return_items ri ON ri.batch_id=pb.id WHERE ri.return_id=?').get([created.json.id])
    const retried = await req('POST', '/', body)
    assert.deepStrictEqual(retried.json, created.json)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=?').get([lot.id]).quantity, 3)
    // A historical return edited today retains its own UTC+7 receipt day.
    seedRows(rawDb,()=>rawDb.prepare("UPDATE returns SET created_at='2026-01-01T18:30:00Z' WHERE id=?").run([created.json.id]))
    rawDb.exec("CREATE TRIGGER fail_test_return_lot BEFORE INSERT ON product_batches BEGIN SELECT RAISE(ABORT,'test lot storage failure'); END")
    const editBody = { client_request_id: 'legacy-return-edit', reason: 'One returned',
      expected_updated_at: rawDb.prepare('SELECT updated_at FROM returns WHERE id=?').get([created.json.id]).updated_at,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'restock', branch_id: 1 }] }
    const editFailed = await req('PATCH', `/${created.json.id}`, editBody)
    assert.ok([409, 500].includes(editFailed.status), JSON.stringify(editFailed.json))
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=?').get([lot.id]).quantity, 3)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM return_items WHERE return_id=?').get([created.json.id]).quantity, 3)
    rawDb.exec('DROP TRIGGER fail_test_return_lot')
    const edited = await req('PATCH', `/${created.json.id}`, editBody)
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.json))
    const editedLot = rawDb.prepare('SELECT pb.received_at FROM product_batches pb JOIN return_items ri ON ri.batch_id=pb.id WHERE ri.return_id=?').get([created.json.id])
    assert.strictEqual(editedLot.received_at, '2026-01-02')
    const editRetry = await req('PATCH', `/${created.json.id}`, editBody)
    assert.deepStrictEqual(editRetry.json, edited.json)
    assert.strictEqual(rawDb.prepare('SELECT SUM(quantity) n FROM branch_batch_stock').get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity, 1)
  })
  await check('return with a batch-tracked sale_item restocks into that exact batch, not just the aggregate', async () => {
    seed()
    // A prior sale drew 5 units from a specific batch (as sales.ts's own
    // lot picker would have recorded on sale_items.batch_id).
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, lotCode: 'LOT-A' })
    await drainLot(db, { batchId: batch.batchId, productId: 1, branchId: 1, quantity: 5 })
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, batch_id) VALUES (1, 1, 1, 5, @batchId)').run({ batchId: batch.batchId }))

    const beforeBatchQty = rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity
    assert.strictEqual(beforeBatchQty, 5, 'sanity: batch should have 5 left after the sale')

    const { status, json } = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 3, return_to_stock: true, applied_price_usd: 10 }],
      reason: 'Customer changed mind',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))

    const afterBatchQty = rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity
    assert.strictEqual(afterBatchQty, 8, 'the 3 returned units should have gone back into the SAME batch (5 + 3), not just the aggregate')

    const aggregateQty = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    assert.strictEqual(aggregateQty, 8, 'branch_stock aggregate should also reflect the restock')

    const storedBatchId = rawDb.prepare('SELECT batch_id FROM return_items WHERE return_id = @returnId').get({ returnId: json.id }).batch_id
    assert.strictEqual(storedBatchId, batch.batchId, 'the return_items row should record which batch it restocked into')
  })

  await check('return with no resolvable batch creates a dated return receipt lot', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, branch_id) VALUES (1, 1, 1, 4, 1)').run())
    const { status, json } = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 4, return_to_stock: true, applied_price_usd: 10, branch_id: 1 }],
      reason: 'Sold before received dates were kept',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const aggregateQty = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    assert.strictEqual(aggregateQty, 4)
    const storedBatchId = rawDb.prepare('SELECT batch_id FROM return_items WHERE return_id = @returnId').get({ returnId: json.id }).batch_id
    assert.ok(storedBatchId > 0, 'newly received return stock has an explicit lot')
    const lot = rawDb.prepare('SELECT received_at,notes FROM product_batches WHERE id=?').get([storedBatchId])
    assert.match(lot.received_at, /^\d{4}-\d{2}-\d{2}$/)
    assert.match(lot.notes, /original received date unavailable/)
    assert.strictEqual(rawDb.prepare('SELECT SUM(quantity) n FROM return_item_batch_allocations WHERE batch_id=?').get([storedBatchId]).n, 4)
    assert.strictEqual(rawDb.prepare("SELECT batch_id FROM inventory_movements WHERE movement_type='return' AND reference_id=?").get([json.id]).batch_id, storedBatchId)
  })

  await check('editing a return reverses the SAME batch it originally restocked, not the aggregate blindly', async () => {
    seed()
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, lotCode: 'LOT-B' })
    await drainLot(db, { batchId: batch.batchId, productId: 1, branchId: 1, quantity: 5 })
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, batch_id) VALUES (1, 1, 1, 5, @batchId)').run({ batchId: batch.batchId }))

    const created = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 3, return_to_stock: true, applied_price_usd: 10 }],
      reason: 'Initial',
    })
    const returnId = created.json.id
    let batchQty = rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId').get({ batchId: batch.batchId }).quantity
    assert.strictEqual(batchQty, 8)

    // Edit down from 3 to 1 -- should reverse 3 out of the batch, then
    // restock 1 back into the same batch (net: 5 + 1 = 6).
    const edited = await req('PATCH', `/${returnId}`, {
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, return_to_stock: true, applied_price_usd: 10 }],
      reason: 'Edited down',
    })
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.json))

    batchQty = rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId').get({ batchId: batch.batchId }).quantity
    assert.strictEqual(batchQty, 6, 'batch should have been reversed by 3 then re-credited by 1, landing at 6')

    const aggregateQty = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    assert.strictEqual(aggregateQty, 6, 'aggregate should match the batch ledger')
  })

  // S1 (owner 14 Nov): the Transfer list counts a product as tracked only while a lot holds stock, so a lot a sale emptied drops it. A return must still restock that SAME
  // lot -- the return finds its lot by id, never through the tracked list -- and the product comes back onto the list with it. A second return, and an edit of the first, do too.
  await check('a return into an emptied lot is accepted, restocks that same lot, and the product is tracked again (S1)', async () => {
    seed()
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 5, lotCode: 'EMPTIED' })
    await drainLot(db, { batchId: batch.batchId, productId: 1, branchId: 1, quantity: 5 })
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, batch_id) VALUES (1, 1, 1, 5, @batchId)').run({ batchId: batch.batchId }))
    const lotQty = () => rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @b AND branch_id = 1').get({ b: batch.batchId }).quantity
    assert.strictEqual(lotQty(), 0, 'sanity: the sale emptied the lot')
    assert.strictEqual(rawDb.prepare('SELECT is_active FROM product_batches WHERE id = ?').get([batch.batchId]).is_active, 1, 'sanity: the emptied lot stays active')
    assert.deepStrictEqual(await productBatches.getTrackedProductIds(db, 1), [], 'an emptied lot no longer makes the product tracked')

    const first = await req('POST', '/', { sale_id: 1, items: [{ sale_item_id: 1, product_id: 1, quantity: 3, return_to_stock: true, applied_price_usd: 10 }], reason: 'Into the emptied lot' })
    assert.strictEqual(first.status, 200, JSON.stringify(first.json))
    assert.strictEqual(lotQty(), 3, 'the units land in the emptied lot, not in a new one')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM product_batches WHERE variant_product_id = 1').get().n, 1, 'no second lot was made')
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity, 3, 'the aggregate agrees with the lot')
    assert.deepStrictEqual(await productBatches.getTrackedProductIds(db, 1), [1], 'the product is tracked again once the lot holds stock')

    // The return is applied once: the same client_request_id replays the first answer and moves nothing.
    const replay = await req('POST', '/', { client_request_id: 'S1-emptied-lot-replay', sale_id: 1, items: [{ sale_item_id: 1, product_id: 1, quantity: 1, return_to_stock: true, applied_price_usd: 10 }], reason: 'Replay' })
    assert.strictEqual(replay.status, 200, JSON.stringify(replay.json))
    const afterOne = lotQty()
    const again = await req('POST', '/', { client_request_id: 'S1-emptied-lot-replay', sale_id: 1, items: [{ sale_item_id: 1, product_id: 1, quantity: 1, return_to_stock: true, applied_price_usd: 10 }], reason: 'Replay' })
    assert.deepStrictEqual(again.json, replay.json)
    assert.strictEqual(lotQty(), afterOne, 'a replay of the same request does not restock twice')

    // Reversal: edit the first return down to 1 unit; the lot gives back the difference, the product stays tracked while it holds stock.
    const edited = await req('PATCH', `/${first.json.id}`, { items: [{ sale_item_id: 1, product_id: 1, quantity: 1, return_to_stock: true, applied_price_usd: 10 }], reason: 'Edited down' })
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.json))
    assert.strictEqual(lotQty(), afterOne - 2, 'the edit reversed 3 out of the same lot and put 1 back')
    assert.deepStrictEqual(await productBatches.getTrackedProductIds(db, 1), [1])
  })

  await check('multi-lot return records its per-lot split and an edit reverses each EXACT lot (no phantom stock)', async () => {
    seed()
    const batchQtyOf = (b) => rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: b.batchId }).quantity
    // A sale line drew 5 units split across TWO lots (3 from A, 2 from B) --
    // exactly what sales.ts records when FIFO spans lots: sale_items.batch_id
    // stays NULL and the split lives in sale_item_batch_allocations.
    // Distinct RECEIVED DATES make two distinct lots -- receiveBatchStock
    // derives batch_key from the date, not the lotCode arg (see its source).
    const batchA = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, receivedDate: '2026-01-05' })
    const batchB = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, receivedDate: '2026-03-20' })
    assert.notStrictEqual(batchA.batchId, batchB.batchId, 'sanity: the two receives must be distinct lots')
    await drainLot(db, { batchId: batchA.batchId, productId: 1, branchId: 1, quantity: 3 })
    await drainLot(db, { batchId: batchB.batchId, productId: 1, branchId: 1, quantity: 2 })
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, batch_id) VALUES (1, 1, 1, 5, NULL)').run())
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_item_batch_allocations (sale_item_id, batch_id, branch_id, quantity, released_quantity) VALUES (1, @a, 1, 3, 0)').run({ a: batchA.batchId }))
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_item_batch_allocations (sale_item_id, batch_id, branch_id, quantity, released_quantity) VALUES (1, @b, 1, 2, 0)').run({ b: batchB.batchId }))
    assert.strictEqual(batchQtyOf(batchA), 7, 'sanity: A has 7 after the sale drew 3')
    assert.strictEqual(batchQtyOf(batchB), 8, 'sanity: B has 8 after the sale drew 2')

    const created = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 5, return_to_stock: true, applied_price_usd: 10 }],
      reason: 'Multi-lot return',
    })
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))
    assert.strictEqual(batchQtyOf(batchA), 10, 'the 3 that came from A go back into A')
    assert.strictEqual(batchQtyOf(batchB), 10, 'the 2 that came from B go back into B')

    const allocs = rawDb.prepare('SELECT batch_id, quantity FROM return_item_batch_allocations WHERE return_item_id IN (SELECT id FROM return_items WHERE return_id = @id)').all({ id: created.json.id })
    assert.strictEqual(allocs.length, 2, 'the split is recorded per lot, not collapsed to one return_items.batch_id')
    const allocMap = new Map(allocs.map((r) => [r.batch_id, r.quantity]))
    assert.strictEqual(allocMap.get(batchA.batchId), 3)
    assert.strictEqual(allocMap.get(batchB.batchId), 2)

    // Editing the return must reverse 3 out of A and 2 out of B (the recorded
    // split), then re-apply the same -- both lots land back at 10 with NO
    // phantom stock. The pre-fix code pulled all 5 out of one lot here.
    const edited = await req('PATCH', `/${created.json.id}`, {
      items: [{ sale_item_id: 1, product_id: 1, quantity: 5, return_to_stock: true, applied_price_usd: 10 }],
      reason: 'Re-saved',
    })
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.json))
    assert.strictEqual(batchQtyOf(batchA), 10, 'after edit A is exactly its 3 back -- not over/under-drawn')
    assert.strictEqual(batchQtyOf(batchB), 10, 'after edit B is exactly its 2 back -- no phantom stock left behind')
    const aggregate = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    assert.strictEqual(aggregate, 20, 'aggregate matches the two lots (10 + 10)')
    const reAllocs = rawDb.prepare('SELECT COUNT(*) AS n FROM return_item_batch_allocations WHERE return_item_id IN (SELECT id FROM return_items WHERE return_id = @id)').get({ id: created.json.id }).n
    assert.strictEqual(reAllocs, 2, 'the edit re-recorded the fresh split for the next edit')
  })

  await check('two edited lines keep each line multiple lot allocations on its immediately preceding item', async () => {
    seed()
    const a1 = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 5, receivedDate: '2026-01-01' })
    const a2 = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 5, receivedDate: '2026-02-01' })
    const b1 = await productBatches.receiveBatchStock(db, { productId: 2, branchId: 1, quantity: 5, receivedDate: '2026-01-02' })
    const b2 = await productBatches.receiveBatchStock(db, { productId: 2, branchId: 1, quantity: 5, receivedDate: '2026-02-02' })
    for (const [batchId, productId, quantity] of [[a1.batchId, 1, 2], [a2.batchId, 1, 1], [b1.batchId, 2, 1], [b2.batchId, 2, 2]]) {
      await drainLot(db, { batchId, productId, branchId: 1, quantity })
    }
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',3),(2,1,2,'Different Serum',3)").run())
    for (const [saleItemId, batchId, quantity] of [[1, a1.batchId, 2], [1, a2.batchId, 1], [2, b1.batchId, 1], [2, b2.batchId, 2]]) {
      seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_item_batch_allocations(sale_item_id,batch_id,branch_id,quantity,released_quantity) VALUES(@saleItemId,@batchId,1,@quantity,0)')
        .run({ saleItemId, batchId, quantity }))
    }
    const items = [
      { sale_item_id: 1, product_id: 1, product_name: 'Widget', quantity: 3, return_to_stock: true },
      { sale_item_id: 2, product_id: 2, product_name: 'Different Serum', quantity: 3, return_to_stock: true },
    ]
    const created = await req('POST', '/', { sale_id: 1, reason: 'Two split lines', items })
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))
    const edited = await req('PATCH', `/${created.json.id}`, {
      client_request_id: 'return-edit-two-split-lines', reason: 'Two split lines saved', items,
    })
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.json))
    const allocations = rawDb.prepare(`SELECT ri.product_id,a.batch_id,a.quantity
      FROM return_items ri JOIN return_item_batch_allocations a ON a.return_item_id=ri.id
      WHERE ri.return_id=@returnId ORDER BY ri.product_id,a.batch_id`).all({ returnId: created.json.id })
    assert.strictEqual(allocations.length, 4)
    const byProduct = (productId) => new Map(allocations.filter((row) => row.product_id === productId).map((row) => [row.batch_id, row.quantity]))
    assert.deepStrictEqual(byProduct(1), new Map([[a1.batchId, 2], [a2.batchId, 1]]))
    assert.deepStrictEqual(byProduct(2), new Map([[b1.batchId, 1], [b2.batchId, 2]]))
  })

  await check('direct edit receipt, exact sale-status event, and frozen retry survive later mutable changes', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("UPDATE sales SET sale_status='completed',updated_at='2026-09-08T01:00:00.000Z' WHERE id=1").run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd) VALUES(1,1,1,'Widget',5,10)").run())
    const created = await req('POST', '/', {
      sale_id: 1, reason: 'Full return',
      items: [{ sale_item_id: 1, product_id: 1, product_name: 'Widget', quantity: 5, return_to_stock: true }],
    })
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))
    assert.strictEqual(returnWord(1), 'returned')
    const before = rawDb.prepare('SELECT updated_at FROM returns WHERE id=@id').get({ id: created.json.id })
    const frozen = {
      client_request_id: 'return-edit-frozen-status', expected_updated_at: before.updated_at,
      reason: 'Partial return',
      items: [{ sale_item_id: 1, product_id: 1, product_name: 'Widget', quantity: 2, return_to_stock: true }],
    }
    const edited = await req('PATCH', `/${created.json.id}`, frozen)
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.json))
    assert.strictEqual(edited.json.updated_at, rawDb.prepare('SELECT updated_at FROM returns WHERE id=@id').get({ id: created.json.id }).updated_at)
    assert.strictEqual(returnWord(1), 'partial_return')
    const event = rawDb.prepare("SELECT source_id,changes_json FROM sale_record_events WHERE source_kind='return_edit'").get()
    const receipt = rawDb.prepare("SELECT id,request_json,response_json FROM return_mutation_receipts WHERE request_id='return-edit-frozen-status'").get()
    assert.strictEqual(event.source_id, receipt.id)
    assert.deepStrictEqual(JSON.parse(event.changes_json), [{
      field: 'sale_status', before: { state: 'known_value', value: 'returned' }, after: { state: 'known_value', value: 'partial_return' },
    }])
    assert.deepStrictEqual(JSON.parse(receipt.response_json), edited.json)
    assert.strictEqual(JSON.parse(receipt.request_json).reason.present, true)
    const updateAudit = auditCalls.find((call) => call[3] === 'update' && call[4] === 'return')
    assert.deepStrictEqual(updateAudit[6].record_event, {
      source_kind: 'return_edit', source_id: receipt.id, generation: 0, sale_id: 1,
    }, 'the generic return audit carries exact provenance so count/detail suppress only its proven event twin')

    seedRows(rawDb,()=>rawDb.prepare("UPDATE returns SET reason='changed after response',updated_at='2026-09-09T00:00:00.000Z' WHERE id=@id").run({ id: created.json.id }))
    seedRows(rawDb,()=>rawDb.prepare("UPDATE sale_items SET quantity=9 WHERE id=1").run())
    const retry = await req('PATCH', `/${created.json.id}`, frozen)
    assert.strictEqual(retry.status, 200, JSON.stringify(retry.json))
    assert.deepStrictEqual(retry.json, edited.json, 'retry returns the immutable stored response before stale/mutable reads')
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_mutation_receipts WHERE request_id='return-edit-frozen-status'").get().n, 1)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM sale_record_events WHERE source_kind='return_edit'").get().n, 1)
  })

  await check('older unprepared return edits are refused with a refresh action and no mutation', async () => {
    seed()
    const created = await oldReturnWithoutSale(1, 'Original', 1)
    const before = rawDb.prepare('SELECT reason,updated_at FROM returns WHERE id=@id').get({ id: created.json.id })
    const missingId = await reqExact('PATCH', `/${created.json.id}`, { expected_updated_at: before.updated_at, reason: 'Rejected' })
    assert.strictEqual(missingId.status, 400)
    assert.strictEqual(missingId.json.code, 'client_request_id_required')
    assert.strictEqual(missingId.json.action, 'refresh_required')
    const missingRevision = await reqExact('PATCH', `/${created.json.id}`, { client_request_id: 'return-edit-no-revision', reason: 'Rejected' })
    assert.strictEqual(missingRevision.status, 400)
    assert.strictEqual(missingRevision.json.code, 'expected_updated_at_required')
    assert.strictEqual(missingRevision.json.action, 'refresh_required')
    const stale = await reqExact('PATCH', `/${created.json.id}`, {
      client_request_id: 'return-edit-stale-revision', expected_updated_at: '2000-01-01T00:00:00.000Z', reason: 'Rejected',
    })
    assert.strictEqual(stale.status, 409)
    assert.strictEqual(stale.json.code, 'write_conflict')
    assert.strictEqual(rawDb.prepare('SELECT reason FROM returns WHERE id=@id').get({ id: created.json.id }).reason, before.reason)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_mutation_receipts').get().n, 0)
  })

  await check('status-unchanged and no-parent edits persist receipts without inventing sale events', async () => {
    seed()
    const created = await oldReturnWithoutSale(1, 'Manual no-parent return', 2)
    const edited = await req('PATCH', `/${created.json.id}`, {
      client_request_id: 'return-edit-no-parent', reason: 'Manual edited',
      items: [{ product_id: 1, product_name: 'Widget', quantity: 1, return_to_stock: true }],
    })
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.json))
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_mutation_receipts WHERE request_id='return-edit-no-parent'").get().n, 1)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM sale_record_events WHERE source_kind='return_edit'").get().n, 0)

    seed()
    seedRows(rawDb,()=>rawDb.prepare("UPDATE sales SET sale_status='completed' WHERE id=1").run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,quantity) VALUES(1,1,1,3)").run())
    const linked = await req('POST', '/', { sale_id: 1, reason: 'One of three', items: [{ sale_item_id: 1, product_id: 1, quantity: 1, return_to_stock: true }] })
    assert.strictEqual(returnWord(1), 'partial_return')
    const linkedEdit = await req('PATCH', `/${linked.json.id}`, {
      client_request_id: 'return-edit-status-unchanged', reason: 'Still one of three',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, return_to_stock: true }],
    })
    assert.strictEqual(linkedEdit.status, 200, JSON.stringify(linkedEdit.json))
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_mutation_receipts WHERE request_id='return-edit-status-unchanged'").get().n, 1)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM sale_record_events WHERE source_kind='return_edit'").get().n, 0)
  })

  await check('one request id is actor-scoped, target-bound, and safe under an interposed duplicate', async () => {
    seed()
    const first = await oldReturnWithoutSale(1, 'First', 2)
    const second = await oldReturnWithoutSale(2, 'Second', 1)
    const stamp = rawDb.prepare('SELECT updated_at FROM returns WHERE id=@id').get({ id: first.json.id }).updated_at
    const frozen = {
      client_request_id: 'return-edit-shared-request', expected_updated_at: stamp, reason: 'Winner',
      items: [{ product_id: 1, quantity: 1, return_to_stock: true, branch_id: 1 }],
    }
    let interposed
    beforeBatchHook = async () => { interposed = await req('PATCH', `/${first.json.id}`, frozen) }
    const raced = await req('PATCH', `/${first.json.id}`, frozen)
    assert.strictEqual(interposed.status, 200, JSON.stringify(interposed.json))
    assert.strictEqual(raced.status, 200, JSON.stringify(raced.json))
    assert.deepStrictEqual(raced.json, interposed.json)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_mutation_receipts WHERE request_id='return-edit-shared-request'").get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_bulk_guards').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM sale_bulk_guards').get().n, 0)

    const crossTarget = await req('PATCH', `/${second.json.id}`, { ...frozen, expected_updated_at: rawDb.prepare('SELECT updated_at FROM returns WHERE id=@id').get({ id: second.json.id }).updated_at })
    assert.strictEqual(crossTarget.status, 409)
    assert.strictEqual(crossTarget.json.code, 'idempotency_conflict')
    const otherActor = await reqAs({ ...FAKE_USER, id: 2 }, 'PATCH', `/${second.json.id}`, {
      ...frozen, expected_updated_at: rawDb.prepare('SELECT updated_at FROM returns WHERE id=@id').get({ id: second.json.id }).updated_at,
    })
    assert.strictEqual(otherActor.status, 200, JSON.stringify(otherActor.json))
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_mutation_receipts WHERE request_id='return-edit-shared-request'").get().n, 2)
  })

  await check('receipt or event constraint failure rolls back the edit and leaves no scratch guards', async () => {
    seed()
    const manual = await oldReturnWithoutSale(1, 'Original', 2)
    const manualBefore = rawDb.prepare('SELECT reason,updated_at FROM returns WHERE id=@id').get({ id: manual.json.id })
    const itemBefore = rawDb.prepare('SELECT quantity FROM return_items WHERE return_id=@id').get({ id: manual.json.id }).quantity
    corruptNextReturnReceipt = true
    const receiptFailure = await req('PATCH', `/${manual.json.id}`, {
      client_request_id: 'return-edit-bad-receipt', expected_updated_at: manualBefore.updated_at,
      reason: 'Must roll back', items: [{ product_id: 1, quantity: 1, return_to_stock: true, branch_id: 1 }],
    })
    assert.strictEqual(receiptFailure.status, 500)
    assert.strictEqual(rawDb.prepare('SELECT reason FROM returns WHERE id=@id').get({ id: manual.json.id }).reason, manualBefore.reason)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM return_items WHERE return_id=@id').get({ id: manual.json.id }).quantity, itemBefore)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_mutation_receipts WHERE request_id='return-edit-bad-receipt'").get().n, 0)

    seed()
    seedRows(rawDb,()=>rawDb.prepare("UPDATE sales SET sale_status='completed' WHERE id=1").run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,quantity) VALUES(1,1,1,2)").run())
    const linked = await req('POST', '/', { sale_id: 1, reason: 'Full', items: [{ sale_item_id: 1, product_id: 1, quantity: 2, return_to_stock: true }] })
    const linkedStamp = rawDb.prepare('SELECT updated_at FROM returns WHERE id=@id').get({ id: linked.json.id }).updated_at
    corruptNextSaleRecordEvent = true
    const eventFailure = await req('PATCH', `/${linked.json.id}`, {
      client_request_id: 'return-edit-bad-event', expected_updated_at: linkedStamp,
      reason: 'Partial', items: [{ sale_item_id: 1, product_id: 1, quantity: 1, return_to_stock: true }],
    })
    assert.strictEqual(eventFailure.status, 500)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM return_items WHERE return_id=@id').get({ id: linked.json.id }).quantity, 2)
    assert.strictEqual(returnWord(1), 'returned')
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_mutation_receipts WHERE request_id='return-edit-bad-event'").get().n, 0)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM sale_record_events WHERE source_kind='return_edit'").get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_bulk_guards').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM sale_bulk_guards').get().n, 0)
  })

  // Cost-unknown S6 (owner, 14 Oct 2026): "if cost is 0$ then it is 0 for loss. if it is none, it should also be
  // unknown." A supplier return line with no recorded cost used to be coerced to 0 on the return line, the
  // movement, the return's total and the supplier loss (a loss of $0 for goods whose cost nobody knows).
  await check('cost-unknown S6: a supplier return keeps an unrecorded cost, its totals and its loss unknown; $0 stays 0', async () => {
    const supplierReturn = async (key, item, extra = {}) => {
      seed()
      await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, receivedDate: '2026-02-10' })
      const response = await req('POST', '/supplier', {
        client_request_id: key, items: [{ product_id: 1, quantity: 4, branch_id: 1, ...item }], branch_id: 1,
        reason: 'Cost test', settlement: 'refund', supplier_name: 'Acme', ...extra,
      })
      assert.strictEqual(response.status, 200, JSON.stringify(response.json))
      return {
        header: rawDb.prepare('SELECT supplier_compensation_usd, supplier_compensation_khr, supplier_loss_usd, supplier_loss_khr FROM returns WHERE id = ?').get([response.json.id]),
        line: rawDb.prepare('SELECT applied_price_usd, cost_price_usd, cost_price_khr, total_usd, total_khr FROM return_items WHERE return_id = ?').get([response.json.id]),
        movement: rawDb.prepare("SELECT unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr FROM inventory_movements WHERE reference_id = ? AND movement_type = 'supplier_return'").get([response.json.id]),
      }
    }
    const unknown = await supplierReturn('cost-s6-supplier-null', {})
    assert.deepStrictEqual({ ...unknown.line }, { applied_price_usd: null, cost_price_usd: null, cost_price_khr: null, total_usd: null, total_khr: null }, 'the return line keeps an unrecorded cost NULL (old: 0)')
    assert.deepStrictEqual({ ...unknown.movement }, { unit_cost_usd: null, unit_cost_khr: null, total_cost_usd: null, total_cost_khr: null }, 'the stock-out movement keeps it NULL, totals included (old: 0 and a DEFAULT 0 total)')
    assert.deepStrictEqual({ ...unknown.header }, { supplier_compensation_usd: null, supplier_compensation_khr: null, supplier_loss_usd: null, supplier_loss_khr: null }, 'with no cost the default compensation and the loss are unknown, not $0 (old: loss 0)')
    const explicit = await supplierReturn('cost-s6-supplier-null-comp', {}, { supplier_compensation_usd: 3, supplier_compensation_khr: 12000 })
    assert.deepStrictEqual({ ...explicit.header }, { supplier_compensation_usd: 3, supplier_compensation_khr: 12000, supplier_loss_usd: null, supplier_loss_khr: null }, 'a compensation the supplier really paid is kept, the loss against an unknown cost stays unknown')
    const nullCompensation = await supplierReturn('cost-s13b-null-compensation', { cost_price_usd: 2, cost_price_khr: 8000 }, { supplier_compensation_usd: null, supplier_compensation_khr: null })
    assert.deepStrictEqual({ ...nullCompensation.header }, { supplier_compensation_usd: null, supplier_compensation_khr: null, supplier_loss_usd: null, supplier_loss_khr: null })
    const canonicalUnknown = await supplierReturn('cost-s13b-canonical-null', { cost_price_usd: null, cost_price_khr: null, unit_cost_usd: 9, unit_cost_khr: 9 })
    assert.strictEqual(canonicalUnknown.line.cost_price_usd, null)
    assert.strictEqual(canonicalUnknown.movement.unit_cost_usd, null)
    const free = await supplierReturn('cost-s6-supplier-zero', { cost_price_usd: 0, cost_price_khr: 0 })
    assert.deepStrictEqual({ ...free.line }, { applied_price_usd: 0, cost_price_usd: 0, cost_price_khr: 0, total_usd: 0, total_khr: 0 }, 'a recorded $0 cost stays 0 on the line')
    assert.deepStrictEqual({ ...free.movement }, { unit_cost_usd: 0, unit_cost_khr: 0, total_cost_usd: 0, total_cost_khr: 0 }, 'and on the movement')
    assert.deepStrictEqual({ ...free.header }, { supplier_compensation_usd: 0, supplier_compensation_khr: 0, supplier_loss_usd: 0, supplier_loss_khr: 0 }, 'a recorded $0 cost loses $0: "if cost is 0$ then it is 0 for loss"')
    const costed = await supplierReturn('cost-s6-supplier-cost', { cost_price_usd: 2, cost_price_khr: 8000 })
    assert.deepStrictEqual({ ...costed.movement }, { unit_cost_usd: 2, unit_cost_khr: 8000, total_cost_usd: 8, total_cost_khr: 32000 }, 'a recorded cost carries its unit and its total')
    assert.deepStrictEqual({ ...costed.header }, { supplier_compensation_usd: 8, supplier_compensation_khr: 32000, supplier_loss_usd: 0, supplier_loss_khr: 0 }, 'a refunded recorded cost is fully compensated')
    const short = await supplierReturn('cost-s6-supplier-short', { cost_price_usd: 2, cost_price_khr: 8000 }, { supplier_compensation_usd: 5, supplier_compensation_khr: 20000 })
    assert.deepStrictEqual({ ...short.header }, { supplier_compensation_usd: 5, supplier_compensation_khr: 20000, supplier_loss_usd: 3, supplier_loss_khr: 12000 }, 'a part-paid known cost keeps a known loss')
    const mixed = await (async () => {
      seed()
      await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, receivedDate: '2026-02-10' })
      const response = await req('POST', '/supplier', {
        client_request_id: 'cost-s6-supplier-mixed', items: [{ product_id: 1, quantity: 2, branch_id: 1, cost_price_usd: 2, cost_price_khr: 8000 }, { product_id: 1, quantity: 2, branch_id: 1 }],
        branch_id: 1, reason: 'Cost test', settlement: 'refund', supplier_name: 'Acme',
      })
      assert.strictEqual(response.status, 200, JSON.stringify(response.json))
      return rawDb.prepare('SELECT supplier_loss_usd, supplier_loss_khr FROM returns WHERE id = ?').get([response.json.id])
    })()
    assert.deepStrictEqual({ ...mixed }, { supplier_loss_usd: null, supplier_loss_khr: null }, 'one line without a cost makes the whole return loss unknown, never a partial number')
  })

  await check('cost-unknown S6: a replacement hand-out of a product with no recorded cost is unknown, a recorded $0 stays 0', async () => {
    const replace = async (productCost) => {
      seed()
      seedReplacementStock()
      seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_usd = @usd, cost_price_khr = @khr WHERE id = 2').run({ usd: productCost, khr: productCost == null ? null : productCost * 4000 }))
      const { status, json } = await req('POST', '/', {
        items: [{ product_id: 1, quantity: 2, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
        replacement_items: [{ product_id: 2, quantity: 2, branch_id: 1, applied_price_usd: 10 }],
        customer_name: 'Walk-in Dara', reason: 'Cost test swap',
      })
      assert.strictEqual(status, 200, JSON.stringify(json))
      return {
        movement: { ...rawDb.prepare("SELECT unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr FROM inventory_movements WHERE movement_type = 'replacement_out' AND reference_id = ?").get([json.id]) },
        saleLine: { ...rawDb.prepare('SELECT cost_price_usd, cost_price_khr FROM sale_items WHERE sale_id = ?').get([json.replacementSaleId]) },
      }
    }
    const unknown = await replace(null)
    assert.deepStrictEqual(unknown.movement, { unit_cost_usd: null, unit_cost_khr: null, total_cost_usd: null, total_cost_khr: null }, 'replacement stock-out of a product with no cost: NULL movement (old: 0)')
    assert.deepStrictEqual(unknown.saleLine, { cost_price_usd: null, cost_price_khr: null }, 'the replacement sale line snapshots the unknown cost as NULL (old: 0)')
    const free = await replace(0)
    assert.deepStrictEqual(free.movement, { unit_cost_usd: 0, unit_cost_khr: 0, total_cost_usd: 0, total_cost_khr: 0 }, 'a product recorded at $0 hands out at $0')
    assert.deepStrictEqual(free.saleLine, { cost_price_usd: 0, cost_price_khr: 0 }, 'and snapshots $0')
    const costed = await replace(3)
    assert.deepStrictEqual(costed.movement, { unit_cost_usd: 3, unit_cost_khr: 12000, total_cost_usd: 6, total_cost_khr: 24000 }, 'a product with a recorded cost carries it with its total')
  })

  await check('supplier return of a batch-tracked product deducts from the lot ledger, not just the aggregate', async () => {
    seed()
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, receivedDate: '2026-02-10' })
    const lotQty = () => rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @b AND branch_id = 1').get({ b: batch.batchId }).quantity
    const aggQty = () => rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    assert.strictEqual(lotQty(), 10, 'sanity: lot starts at 10')
    assert.strictEqual(aggQty(), 10, 'sanity: aggregate starts at 10')

    // Supplier return of 4 units -- they leave the branch via the supplier.
    const { status, json } = await req('POST', '/supplier', {
      items: [{ product_id: 1, quantity: 4, branch_id: 1, cost_price_usd: 2 }],
      branch_id: 1,
      reason: 'Defective batch returned to supplier',
      settlement: 'refund',
      supplier_name: 'Acme',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(aggQty(), 6, 'branch_stock drops by the 4 that left')
    assert.strictEqual(lotQty(), 6, 'the lot ledger drops in step -- not left stranded at 10 (the pre-fix drift)')
  })

  for (const mode of ['reset', 'restore', 'corrupt']) await check(`supplier return ${mode} marker after admission has no header, stock, movement, or audit`, async () => {
    seed()
    await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, receivedDate: '2026-02-10' })
    const body = {
      client_request_id: `supplier-maintenance-${mode}`,
      items: [{ product_id: 1, quantity: 4, branch_id: 1, cost_price_usd: 2 }],
      branch_id: 1, reason: 'Supplier maintenance race', settlement: 'refund', supplier_name: 'Acme',
    }
    const before = {
      returns: rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n,
      movements: rawDb.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,
      audit: auditCalls.length,
    }
    beforeBatchHook = () => seedRows(rawDb,()=>rawDb.prepare("INSERT INTO system_flags(key,value) VALUES('maintenance',?)").run([mode === 'corrupt' ? '{broken' : JSON.stringify({ mode })]))
    const blocked = await req('POST', '/supplier', body)
    assert.notStrictEqual(blocked.status, 200, JSON.stringify(blocked.json))
    assert.strictEqual(beforeBatchHook, null, 'marker must be installed at the supplier business batch')
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='maintenance'").get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, before.returns)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, before.movements)
    assert.strictEqual(auditCalls.length, before.audit)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity, 10)
    seedRows(rawDb,()=>rawDb.prepare("DELETE FROM system_flags WHERE key='maintenance'").run())
    const retry = await req('POST', '/supplier', body)
    assert.strictEqual(retry.status, 200, JSON.stringify(retry.json))
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity, 6)
  })

  // SCAN1 F2 (L8): NewSupplierReturnModal resends ONE client_request_id and
  // return number per intent when its 15 s timer gave up while the POST
  // committed. The Worker keys a supplier return on that id alone; this pins
  // the replay the modal relies on, and that a new id is still a new return.
  await check('supplier return: the same client_request_id sent twice records one return and moves stock once', async () => {
    seed()
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, receivedDate: '2026-02-10' })
    const lotQty = () => rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @b AND branch_id = 1').get({ b: batch.batchId }).quantity
    const aggQty = () => rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    const counts = () => ({
      returns: rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n,
      movements: rawDb.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,
    })
    const body = {
      client_request_id: 'supplier_return_l8-timeout-retry-1',
      return_number: 'SRET-20260928-101500',
      items: [{ product_id: 1, quantity: 4, branch_id: 1, cost_price_usd: 2 }],
      branch_id: 1, reason: 'Timed-out retry', settlement: 'refund', supplier_name: 'Acme',
    }
    const before = counts()
    const first = await req('POST', '/supplier', body)
    assert.strictEqual(first.status, 200, JSON.stringify(first.json))
    const afterFirst = counts()
    assert.strictEqual(afterFirst.returns, before.returns + 1)
    assert.ok(afterFirst.movements > before.movements, 'the first write moved stock')
    assert.strictEqual(aggQty(), 6)

    const retry = await req('POST', '/supplier', body)
    assert.strictEqual(retry.status, 200, JSON.stringify(retry.json))
    assert.strictEqual(retry.json.duplicate, true, 'the retry is answered as a replay')
    assert.strictEqual(retry.json.id, first.json.id, 'with the FIRST return')
    assert.deepStrictEqual(counts(), afterFirst, 'no second return, no second movement')
    assert.strictEqual(aggQty(), 6, 'branch stock moved once')
    assert.strictEqual(lotQty(), 6, 'the lot moved once')

    const other = await req('POST', '/supplier', { ...body, client_request_id: 'supplier_return_l8-timeout-retry-2', return_number: 'SRET-20260928-101501' })
    assert.strictEqual(other.status, 200, JSON.stringify(other.json))
    assert.notStrictEqual(other.json.duplicate, true, 'a new id is a new return (control)')
    assert.strictEqual(counts().returns, afterFirst.returns + 1)
    assert.strictEqual(aggQty(), 2)
  })

  for (const mode of ['reset', 'restore', 'corrupt']) await check(`return reason presets ${mode} marker after admission refuses one-statement write`, async () => {
    seed()
    const beforeAudit = auditCalls.length
    const beforeSetting = rawDb.prepare("SELECT value FROM settings WHERE key='return_reason_presets'").get()?.value ?? null
    beforeOrdinaryWrite = () => seedRows(rawDb,()=>rawDb.prepare("INSERT INTO system_flags(key,value) VALUES('maintenance',?)").run([mode === 'corrupt' ? '{broken' : JSON.stringify({ mode })]))
    const body = { presets: { customer: ['Damaged'], supplier: ['Expired'] } }
    const blocked = await req('POST', '/reason-presets', body)
    assert.notStrictEqual(blocked.status, 200, JSON.stringify(blocked.json))
    assert.strictEqual(beforeOrdinaryWrite, null)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='maintenance'").get().n, 1)
    assert.strictEqual(rawDb.prepare("SELECT value FROM settings WHERE key='return_reason_presets'").get()?.value ?? null, beforeSetting)
    assert.strictEqual(auditCalls.length, beforeAudit)
    seedRows(rawDb,()=>rawDb.prepare("DELETE FROM system_flags WHERE key='maintenance'").run())
    const accepted = await req('POST', '/reason-presets', body)
    assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.json))
  })

  await check('K2: the three-way stock_action lands end-to-end -- none/restock/damaged in one return', async () => {
    seed()
    const { status, json } = await req('POST', '/', {
      items: [
        { product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 },
        { product_id: 1, quantity: 2, stock_action: 'restock', branch_id: 1, applied_price_usd: 10 },
        { product_id: 1, quantity: 3, stock_action: 'damaged', branch_id: 1, applied_price_usd: 10 },
      ],
      reason: 'Mixed condition return',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    // only the 'restock' units entered sellable stock
    const aggregateQty = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    assert.strictEqual(aggregateQty, 2)
    const lot = rawDb.prepare('SELECT * FROM damaged_stock_lots WHERE return_id = @id').get({ id: json.id })
    assert.strictEqual(lot.quantity, 3)
    assert.strictEqual(lot.quantity_remaining, 3)
    assert.strictEqual(lot.branch_id, 1)
    const actions = rawDb.prepare('SELECT stock_action FROM return_items WHERE return_id = @id ORDER BY id').all({ id: json.id }).map((r) => r.stock_action)
    assert.deepStrictEqual(actions, ['none', 'restock', 'damaged'])
    const damageMove = rawDb.prepare("SELECT quantity FROM inventory_movements WHERE movement_type = 'damage_in' AND reference_id = @id").get({ id: json.id })
    assert.strictEqual(damageMove.quantity, 3)
  })

  // P4-3. Owner: "if restock as damaged etc... Don't we have the remove tag
  // rule for returns. that should be consistent." -- a damaged return line
  // now offers the SAME keep-or-remove choice as remove-stock, through the
  // SAME shared writers (createDamagedLotStatement, the stockCondition tag
  // constants) and the SAME loss kernel (removalLosses.ts) as remove-stock's
  // own "remove entirely" path.
  await check('P4-3: a damaged return kept as tagged (default) holds a fully-open lot and books no loss', async () => {
    seed()
    const { status, json } = await req('POST', '/', {
      items: [{ product_id: 1, quantity: 2, stock_action: 'damaged', condition_tag: 'broken', branch_id: 1, applied_price_usd: 10, cost_price_usd: 4 }],
      reason: 'Arrived cracked',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const lot = rawDb.prepare('SELECT quantity, quantity_remaining, condition_tag, source, unit_cost_usd FROM damaged_stock_lots WHERE return_id = @id').get({ id: json.id })
    assert.deepStrictEqual({ ...lot }, { quantity: 2, quantity_remaining: 2, condition_tag: 'broken', source: 'return', unit_cost_usd: 4 })
    const writeOff = rawDb.prepare("SELECT COUNT(*) n FROM inventory_movements WHERE movement_type = 'write_off' AND reference_id = @id").get({ id: json.id })
    assert.strictEqual(writeOff.n, 0, 'kept-as-tagged never books a write_off')
    const lossRows = rawDb.prepare(`SELECT quantity, unit_cost_usd FROM inventory_movements m WHERE ${removalLosses.removalLossMovementWhere('m')} AND reference_id = @id`).all({ id: json.id })
    assert.strictEqual(lossRows.length, 0, 'a kept tagged row is not a loss')
  })

  await check('P4-3: a damaged return marked "remove entirely" books a loss at cost and drains the lot in one batch', async () => {
    seed()
    const { status, json } = await req('POST', '/', {
      items: [{ product_id: 1, quantity: 2, stock_action: 'damaged', condition_tag: 'expired', damaged_disposition: 'remove', branch_id: 1, applied_price_usd: 10, cost_price_usd: 4 }],
      reason: 'Past expiry, destroyed on the spot',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    // the lot still exists (condition_tag/source/cost are stamped exactly as
    // the "keep" case) but is immediately drained to zero -- the SAME
    // ConsumedDamagedStockError guard that blocks editing an already-drawn
    // lot therefore also blocks editing/cancelling this line, with no new
    // schema needed to track "was disposed".
    const lot = rawDb.prepare('SELECT quantity, quantity_remaining, condition_tag, source, unit_cost_usd FROM damaged_stock_lots WHERE return_id = @id').get({ id: json.id })
    assert.deepStrictEqual({ ...lot }, { quantity: 2, quantity_remaining: 0, condition_tag: 'expired', source: 'return', unit_cost_usd: 4 })
    const writeOff = rawDb.prepare("SELECT quantity, unit_cost_usd, reason FROM inventory_movements WHERE movement_type = 'write_off' AND reference_id = @id").get({ id: json.id })
    assert.strictEqual(writeOff.quantity, 2)
    assert.strictEqual(writeOff.unit_cost_usd, 4)
    assert.match(writeOff.reason, /expired/)
    // booked as a real business loss through the SAME kernel remove-stock's
    // own write-offs are counted through -- not a parallel check.
    const lossRows = rawDb.prepare(`SELECT quantity, unit_cost_usd FROM inventory_movements m WHERE ${removalLosses.removalLossMovementWhere('m')} AND reference_id = @id`).all({ id: json.id })
    assert.strictEqual(lossRows.length, 1)
    assert.strictEqual(removalLosses.removalRowLossUsd(lossRows[0]), 8)
    // reversal: editing (or cancelling) this line must be refused, exactly
    // like the pre-existing "already drawn" guard -- disposing immediately
    // is a one-way door, same as remove-stock's own DISPOSE action.
    const edited = await req('PATCH', `/${json.id}`, {
      items: [{ product_id: 1, quantity: 1, stock_action: 'damaged', branch_id: 1, applied_price_usd: 10 }],
      reason: 'Trying to shrink a destroyed line',
    })
    assert.strictEqual(edited.status, 400)
    assert.match(edited.json.error, /already been drawn/)
    // the write-off/lot are untouched by the refused edit
    assert.strictEqual(rawDb.prepare('SELECT quantity_remaining FROM damaged_stock_lots WHERE return_id = @id').get({ id: json.id }).quantity_remaining, 0)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM inventory_movements WHERE movement_type = 'write_off' AND reference_id = @id").get({ id: json.id }).n, 1)
  })

  await check('P4-3: prospective only -- an existing pre-tag damaged lot and an existing write-off are untouched by the new code paths', async () => {
    seed()
    // Simulate history from BEFORE this feature: a plain damaged lot with no
    // condition_tag/source/unit_cost_usd (the pre-P3-L6/P4-3 shape) and an
    // unrelated write_off row from an old remove-stock action.
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO damaged_stock_lots(product_id, branch_id, batch_id, return_id, quantity, quantity_remaining, reason, created_by_user_id, created_by_user_name)
      VALUES(1, 1, NULL, NULL, 5, 5, 'Legacy damaged batch, pre-tag', 1, 'Legacy User')`).run())
    const legacyLotId = rawDb.prepare('SELECT id FROM damaged_stock_lots WHERE return_id IS NULL').get().id
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO inventory_movements(product_id, product_name, branch_id, movement_type, quantity, unit_cost_usd, reason, reference_id, user_id, user_name)
      VALUES(1, 'Widget', 1, 'write_off', 5, 3, 'Legacy write-off, pre-tag', 'legacy-remove-1', 1, 'Legacy User')`).run())
    const legacyMovementId = rawDb.prepare("SELECT id FROM inventory_movements WHERE reference_id = 'legacy-remove-1'").get().id
    const before = {
      lot: rawDb.prepare('SELECT * FROM damaged_stock_lots WHERE id = ?').get([legacyLotId]),
      movement: rawDb.prepare('SELECT * FROM inventory_movements WHERE id = ?').get([legacyMovementId]),
    }

    // Exercise BOTH new dispositions on an unrelated NEW return.
    const created = await req('POST', '/', {
      items: [{ product_id: 1, quantity: 1, stock_action: 'damaged', damaged_disposition: 'remove', branch_id: 1, applied_price_usd: 10, cost_price_usd: 2 }],
      reason: 'New disposition run',
    })
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))

    const after = {
      lot: rawDb.prepare('SELECT * FROM damaged_stock_lots WHERE id = ?').get([legacyLotId]),
      movement: rawDb.prepare('SELECT * FROM inventory_movements WHERE id = ?').get([legacyMovementId]),
    }
    assert.deepStrictEqual(after.lot, before.lot, 'the pre-tag legacy lot is byte-for-byte unchanged')
    assert.deepStrictEqual(after.movement, before.movement, 'the pre-tag legacy write-off is byte-for-byte unchanged')
  })

  await check('K2: Replace accepts a different product and creates a linked sale receipt', async () => {
    seed()
    const replacementBatchId = seedReplacementStock()
    const { status, json } = await req('POST', '/', {
      items: [{ product_id: 1, quantity: 2, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 2, branch_id: 1, applied_price_usd: 10 }],
      customer_name: 'Walk-in Dara',
      reason: 'Defective, swapped on the spot',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rep = rawDb.prepare('SELECT * FROM return_replacement_items WHERE return_id = @id').get({ id: json.id })
    assert.strictEqual(rep.quantity, 2)
    assert.strictEqual(rep.total_usd, 20)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 2 AND branch_id = 1').get().quantity, 8)
    const header = rawDb.prepare('SELECT settlement_mode, settlement_diff_usd, replacement_sale_id, total_refund_usd FROM returns WHERE id = @id').get({ id: json.id })
    assert.strictEqual(header.settlement_mode, null, 'a same-value swap is still just a return plus a sale')
    assert.strictEqual(header.settlement_diff_usd, 0)
    assert.strictEqual(header.total_refund_usd, 20, 'the return refunds its own lines, whatever the replacement costs')
    assert.strictEqual(header.replacement_sale_id, json.replacementSaleId)
    assert.strictEqual(json.replacementReceiptNumber, '20260830-120000')
    const replacementSale = rawDb.prepare('SELECT receipt_number, source_return_id, payment_method, total_usd, amount_paid_usd, creation_snapshot_json FROM sales WHERE id = ?').get([json.replacementSaleId])
    assert.strictEqual(replacementSale.source_return_id, json.id)
    assert.strictEqual(replacementSale.payment_method, 'Cash')
    assert.strictEqual(replacementSale.total_usd, 20)
    assert.strictEqual(replacementSale.amount_paid_usd, 20)
    const creation = JSON.parse(replacementSale.creation_snapshot_json)
    assert.equal(creation.version, 1)
    assert.equal(creation.origin, 'return_replacement')
    assert.deepEqual(creation.actor, { id: 1, username: 'tester' })
    assert.deepEqual(creation.products, [{
      product_id: 2,
      product: 'Different Serum',
      sku: null,
      quantity: 2,
      unit_price_usd: 10,
      line_total_usd: 20,
    }])
    assert.equal(creation.payment_method, 'Cash')
    assert.equal(creation.total_usd, 20)
    assert.equal(creation.delivery.is_delivery, false)
    assert.deepEqual(creation.customer, { id: null, name: 'Walk-in Dara' }, 'a name-only replacement buyer is not rewritten as General')
    const replacementSaleItem = rawDb.prepare('SELECT product_id, quantity FROM sale_items WHERE sale_id = ?').get([json.replacementSaleId])
    assert.strictEqual(replacementSaleItem.product_id, 2)
    assert.strictEqual(replacementSaleItem.quantity, 2)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = ? AND branch_id = 1').get([replacementBatchId]).quantity, 3)
    const replacementAllocation = rawDb.prepare('SELECT batch_id, quantity FROM sale_item_batch_allocations WHERE sale_item_id = (SELECT id FROM sale_items WHERE sale_id = ?)').get([json.replacementSaleId])
    assert.strictEqual(replacementAllocation.batch_id, replacementBatchId)
    assert.strictEqual(replacementAllocation.quantity, 2)
    const move = rawDb.prepare("SELECT quantity FROM inventory_movements WHERE movement_type = 'replacement_out' AND reference_id = @id").get({ id: json.id })
    assert.strictEqual(move.quantity, -2)
  })

  // Receipt-number race (lane U-receipt): sales.receipt_number has no UNIQUE
  // index, so the replacement sale's number -- probed free before the batch --
  // must be re-asserted inside it. A peer till committing that number at the
  // batch boundary fails the whole return; nothing is written twice.
  await check('a peer taking the replacement receipt number at the batch boundary fails the whole return', async () => {
    seed()
    seedReplacementStock()
    beforeBatchHook = () => {
      seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sales (receipt_number, client_request_id, branch_id) VALUES ('20260830-120000', 'peer-till-replacement-race', 1)").run())
    }
    const { status, json } = await req('POST', '/', {
      items: [{ product_id: 1, quantity: 2, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 2, branch_id: 1, applied_price_usd: 10 }],
      reason: 'Receipt race',
    })
    assert.strictEqual(beforeBatchHook, null, 'the peer sale was committed at the batch boundary')
    assert.strictEqual(status, 409, JSON.stringify(json))
    assert.strictEqual(json.code, 'write_conflict')
    assert.deepStrictEqual(
      rawDb.prepare('SELECT receipt_number, COUNT(*) AS n FROM sales WHERE receipt_number IS NOT NULL GROUP BY receipt_number HAVING COUNT(*) > 1').all(),
      [], 'two sales must never share one receipt number')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 2 AND branch_id = 1').get().quantity, 10)
  })

  await check('replacement sales canonicalize marked customers and atomically guard marker and membership races', async () => {
    const createReplacement = (extra = {}) => req('POST', '/', {
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, applied_price_usd: 10 }],
      reason: 'Customer identity guard',
      ...extra,
    })

    seed()
    seedReplacementStock()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO customers(id,name,phone,address,membership_number,is_anonymous) VALUES(7,'General','0123','Private address','GENERAL-7',1)").run())
    const markedTarget = await createReplacement({ customer_id: 7, customer_name: 'General' })
    assert.strictEqual(markedTarget.status, 200, JSON.stringify(markedTarget.json))
    const markedTargetSale = rawDb.prepare('SELECT customer_id,customer_name,customer_phone,customer_address,search_normalized,creation_snapshot_json FROM sales WHERE id=?').get([markedTarget.json.replacementSaleId])
    assert.deepStrictEqual(
      { id: markedTargetSale.customer_id, name: markedTargetSale.customer_name, phone: markedTargetSale.customer_phone, address: markedTargetSale.customer_address },
      { id: null, name: null, phone: null, address: null },
    )
    assert.strictEqual(JSON.parse(markedTargetSale.creation_snapshot_json).customer, null)
    assert.strictEqual(JSON.parse(markedTargetSale.creation_snapshot_json).membership, null)
    assert.doesNotMatch(markedTargetSale.search_normalized, /General|0123|Private address/)

    seed()
    seedReplacementStock()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO customers(id,name,phone,address,membership_number,is_anonymous) VALUES(7,'Named General','0123','Shop address','MEM-7',0)").run())
    const unmarkedTarget = await createReplacement({ customer_id: 7, customer_name: 'Named General' })
    assert.strictEqual(unmarkedTarget.status, 200, JSON.stringify(unmarkedTarget.json))
    const unmarkedSale = rawDb.prepare('SELECT customer_id,customer_name,creation_snapshot_json FROM sales WHERE id=?').get([unmarkedTarget.json.replacementSaleId])
    assert.deepStrictEqual({ id: unmarkedSale.customer_id, name: unmarkedSale.customer_name }, { id: 7, name: 'Named General' })
    assert.strictEqual(JSON.parse(unmarkedSale.creation_snapshot_json).membership.number, 'MEM-7')

    seed()
    seedReplacementStock()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO customers(id,name,phone,address,membership_number,is_anonymous) VALUES(7,'General','0123','Historical address','GENERAL-7',1)").run())
    seedRows(rawDb,()=>rawDb.prepare("UPDATE sales SET customer_id=7,customer_name='General',customer_phone='0123',customer_address='Historical address',sale_status='completed' WHERE id=1").run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',2)").run())
    const markedSource = await createReplacement({ sale_id: 1, items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }] })
    assert.strictEqual(markedSource.status, 200, JSON.stringify(markedSource.json))
    assert.deepStrictEqual(
      { ...rawDb.prepare('SELECT customer_id,customer_name,customer_phone,customer_address FROM sales WHERE id=?').get([markedSource.json.replacementSaleId]) },
      { customer_id: null, customer_name: null, customer_phone: null, customer_address: null },
      'a marked source sale stays historical on the return but is not copied into its new replacement sale',
    )

    for (const race of ['marker', 'membership']) {
      seed()
      const batchId = seedReplacementStock()
      seedRows(rawDb,()=>rawDb.prepare("INSERT INTO customers(id,name,phone,address,membership_number,is_anonymous) VALUES(7,'Sok Dara','0123','Address','MEM-7',0)").run())
      const beforeSales = rawDb.prepare('SELECT COUNT(*) AS n FROM sales').get().n
      beforeBatchHook = async () => {
        if (race === 'marker') seedRows(rawDb,()=>rawDb.prepare('UPDATE customers SET is_anonymous=1 WHERE id=7').run())
        else seedRows(rawDb,()=>rawDb.prepare("UPDATE customers SET membership_number='MEM-CHANGED' WHERE id=7").run())
      }
      const raced = await createReplacement({ customer_id: 7, customer_name: 'Sok Dara' })
      assert.strictEqual(raced.status, 409, `${race}: ${JSON.stringify(raced.json)}`)
      assert.strictEqual(raced.json.code, 'write_conflict')
      assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM sales').get().n, beforeSales, `${race}: no replacement sale remains`)
      assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM returns').get().n, 0, `${race}: the provisional return is rolled back`)
      assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=2 AND branch_id=1').get().quantity, 10)
      assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([batchId]).quantity, 5)
      assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get().n, 0)
    }
  })

  await check('replacement sale rejects unknown, Warehouse, and mixed branch identities before writes', async () => {
    for (const replacement of [
      { product_id: 2, quantity: 1, branch_id: 999, applied_price_usd: 10 },
      { product_id: 2, quantity: 1, branch_id: 2, applied_price_usd: 10 },
    ]) {
      seed()
      const beforeSales = rawDb.prepare('SELECT COUNT(*) n FROM sales').get().n
      const { status, json } = await req('POST', '/', {
        items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
        replacement_items: [replacement],
        reason: 'Rejected replacement branch',
      })
      assert.strictEqual(status, 400, `${JSON.stringify(replacement)} ${JSON.stringify(json)}`)
      assert.match(String(json?.error || ''), /Sales can only be recorded at a selling branch/)
      assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM sales').get().n, beforeSales)
      assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    }

    seed()
    const { status, json } = await req('POST', '/', {
      branch_id: 1,
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 2, applied_price_usd: 10 }],
      reason: 'Mixed replacement branches',
    })
    assert.strictEqual(status, 400, JSON.stringify(json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
  })

  await check('a same-value replacement records a normal sale, carries the auto note, and keeps its hand-picked lot', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("UPDATE settings SET value='true' WHERE key='loyalty_points_enabled'").run())
    // Product 2 is the replacement and its stock is lot-tracked, and the
    // operator picks the lot BY HAND (batch_id on the line) rather than
    // letting FIFO choose -- the one shape whose sale line used to end up
    // with no sale_item_batch_allocations row at all, breaking the batch
    // identity chain right where the customer could return it again.
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (2, 1, 10)').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity = 10 WHERE id = 2').run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO product_batches (variant_product_id, batch_key, lot_code, received_at, is_active, batch_number) VALUES (2, 'picked-lot', 'PICK-LOT', '2026-08-01', 1, 1)").run())
    const pickedBatchId = Number(rawDb.prepare('SELECT id FROM product_batches WHERE variant_product_id = 2').get().id)
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (?, 1, 6)').run([pickedBatchId]))

    const { status, json } = await req('POST', '/', {
      // One line comes back DAMAGED: the flag is what marks it, and the
      // product's own name must not be touched to say so.
      items: [{ product_id: 1, quantity: 2, stock_action: 'damaged', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 2, branch_id: 1, batch_id: pickedBatchId, applied_price_usd: 10 }],
      reason: 'Defective, swapped for the same value',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))

    // --- the money. Two records, neither netted against the other. -------
    // Same value on both sides, but they are still a $20 refund and a $20
    // sale, not a "goods for goods, the till took nothing" special case:
    // that framing is exactly what made a same-value swap read differently
    // from an unequal one.
    const sale = rawDb.prepare('SELECT subtotal_usd, total_usd, total_khr, amount_paid_usd, amount_paid_khr, payment_details, notes, exchange_rate, source_return_id FROM sales WHERE id = ?').get([json.replacementSaleId])
    assert.strictEqual(sale.total_usd, 20, 'the goods that left the shelf are worth $20')
    assert.strictEqual(sale.amount_paid_usd, 20, 'and the sale is settled in full, like any other sale')
    assert.strictEqual(rawDb.prepare('SELECT total_refund_usd FROM returns WHERE id = @id').get({ id: json.id }).total_refund_usd, 20, 'the refund is the returned line, untouched by the sale')
    const paymentLines = JSON.parse(sale.payment_details)
    assert.strictEqual(paymentLines.length, 1)
    assert.strictEqual(paymentLines[0].amount_usd, 20)
    // KHR comes off the USD total at the sale rate, through the SAME kernel
    // routes/sales.ts uses -- not a separate sum of per-line KHR.
    assert.strictEqual(sale.total_khr, Math.round(20 * sale.exchange_rate))

    // --- the note that makes the row legible anywhere it turns up --------
    assert.match(sale.notes, /^Replacement for return /)
    const returnNumber = rawDb.prepare('SELECT return_number FROM returns WHERE id = @id').get({ id: json.id }).return_number
    assert.ok(sale.notes.includes(returnNumber), `note names the return (${sale.notes})`)
    assert.strictEqual(sale.source_return_id, json.id)

    // --- batch identity survives onto the sale line ----------------------
    const alloc = rawDb.prepare('SELECT batch_id, quantity, lot_code FROM sale_item_batch_allocations WHERE sale_item_id = (SELECT id FROM sale_items WHERE sale_id = ?)').get([json.replacementSaleId])
    assert.ok(alloc, 'the hand-picked lot still writes a sale_item_batch_allocations row')
    assert.strictEqual(alloc.batch_id, pickedBatchId)
    assert.strictEqual(alloc.quantity, 2)
    assert.strictEqual(alloc.lot_code, 'PICK-LOT')
    // Drawn exactly once -- the allocation row is a link, not a second draw.
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = ? AND branch_id = 1').get([pickedBatchId]).quantity, 4)

    // --- damaged is a FLAG, never a rename -------------------------------
    const item = rawDb.prepare('SELECT stock_action, product_name FROM return_items WHERE return_id = @id').get({ id: json.id })
    assert.strictEqual(item.stock_action, 'damaged')
    assert.strictEqual(rawDb.prepare('SELECT name FROM products WHERE id = 1').get().name, 'Widget', 'the product name is untouched')
    assert.strictEqual(item.product_name, 'Widget', 'and the snapshot carries no "(damaged)" suffix either')

    // --- the customer copy cannot leak the internal choice ---------------
    // The receipt is built from the replacement SALE row and its sale_items.
    // Neither table has anywhere to put a stock_action, and the auto note is
    // the only free text on the row -- so there is no field to strip and no
    // CSS rule to trust: the restock/damaged choice physically cannot reach
    // what the customer is handed.
    const saleColumns = rawDb.prepare('PRAGMA table_info("sales")').all().map((c) => c.name)
    const saleItemColumns = rawDb.prepare('PRAGMA table_info("sale_items")').all().map((c) => c.name)
    for (const column of [...saleColumns, ...saleItemColumns]) {
      assert.ok(!/stock_action/i.test(column), `receipt-bearing tables must carry no "${column}" -- the choice has nowhere to land`)
    }
    // sale_items.damaged_lot_id (0075) is a DIFFERENT feature -- POS selling
    // marked-down damaged stock -- and a return's hand-out is never that, so
    // the replacement line must leave it null rather than borrowing it to
    // carry this return's damaged flag onto the sale.
    assert.strictEqual(rawDb.prepare('SELECT loyalty_accrual FROM sales WHERE id=?').get([json.replacementSaleId]).loyalty_accrual,1,'ON replacement snapshots earning eligibility')
    const replacementItem = rawDb.prepare('SELECT damaged_lot_id FROM sale_items WHERE sale_id = ?').get([json.replacementSaleId])
    assert.strictEqual(replacementItem.damaged_lot_id, null)
    assert.doesNotMatch(sale.notes, /damaged|restock/i, 'the auto note must not spell the internal choice onto the receipt')

    // --- and the list read carries the flag without a second round trip --
    const list = await req('GET', '/')
    const listed = list.json.find((row) => row.id === json.id)
    assert.strictEqual(listed.damaged_item_count, 1)
  })

  await check('a replacement is an ORDINARY sale: full tender, real payment method, its own receipt', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (2, 1, 10)').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity = 10 WHERE id = 2').run())
    const { status, json } = await req('POST', '/', {
      // $10 comes back as a refund and $25 goes out as a sale. Two separate
      // movements of money -- the old model collected only the $15 gap and
      // made the operator declare who owed it.
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, applied_price_usd: 25 }],
      replacement_payment_method: 'ABA Bank',
      reason: 'Upgraded to the bigger size',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const sale = rawDb.prepare('SELECT receipt_number, total_usd, amount_paid_usd, payment_method, payment_details, loyalty_accrual, source_return_id FROM sales WHERE id = ?').get([json.replacementSaleId])
    assert.strictEqual(sale.total_usd, 25)
    assert.strictEqual(sale.amount_paid_usd, 25, 'the customer pays for the sale in full, like any other sale')
    assert.strictEqual(sale.payment_method, 'ABA Bank', 'a real tender, not a "Return Exchange" placeholder')
    assert.strictEqual(sale.loyalty_accrual, 0, 'default OFF also fences replacement earning')
    const details = JSON.parse(sale.payment_details)
    assert.strictEqual(details.length, 1)
    assert.strictEqual(details[0].amount_usd, 25)
    assert.strictEqual(details[0].method, 'ABA Bank')
    // its OWN receipt number, minted through the shared generator
    assert.ok(sale.receipt_number && sale.receipt_number !== json.returnNumber)
    assert.strictEqual(json.replacementReceiptNumber, sale.receipt_number)
    // the two records are linked both ways and neither nets against the other
    assert.strictEqual(sale.source_return_id, json.id)
    const header = rawDb.prepare('SELECT replacement_sale_id, total_refund_usd, settlement_mode, settlement_diff_usd FROM returns WHERE id = @id').get({ id: json.id })
    assert.strictEqual(header.replacement_sale_id, json.replacementSaleId)
    assert.strictEqual(header.total_refund_usd, 10, 'the refund is the returned line alone -- nothing is netted off it')
    assert.strictEqual(header.settlement_mode, null, 'nothing writes a settlement mode any more')
    assert.strictEqual(header.settlement_diff_usd, 0)
    // a default is offered when the client names no method
    const plain = await req('POST', '/', {
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, applied_price_usd: 25 }],
      reason: 'No method named',
    })
    assert.strictEqual(plain.status, 200, JSON.stringify(plain.json))
    assert.strictEqual(rawDb.prepare('SELECT payment_method FROM sales WHERE id = ?').get([plain.json.replacementSaleId]).payment_method, 'Cash')
  })

  await check('an "uneven" swap is just a return plus a sale now -- accepted, with both totals intact', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (1, 1, 10)').run())
    // $10 back, $20 out. The old model refused this outright (400
    // uneven_exchange) unless a Full-Access user ticked "settle the price
    // difference". It is now the ordinary case.
    const { status, json } = await req('POST', '/', {
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 1, quantity: 2, branch_id: 1, applied_price_usd: 10 }],
      reason: 'Two small ones instead of the big one',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(rawDb.prepare('SELECT total_refund_usd FROM returns WHERE id = @id').get({ id: json.id }).total_refund_usd, 10)
    assert.strictEqual(rawDb.prepare('SELECT total_usd, amount_paid_usd FROM sales WHERE id = ?').get([json.replacementSaleId]).total_usd, 20)
    // and the 2 handed out really left the shelf
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity, 8)
  })

  await check('the refund is the ORIGINAL sale line price, whatever the client posts', async () => {
    seed()
    // The sale charged $7.50. The payload claims $99.
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, applied_price_usd, applied_price_khr) VALUES (1, 1, 1, 2, 7.5, 30000)').run())
    const { status, json } = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 2, stock_action: 'none', branch_id: 1, applied_price_usd: 99, applied_price_khr: 400000 }],
      total_refund_usd: 198,
      total_refund_khr: 800000,
      reason: 'Price-authority probe',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const header = rawDb.prepare('SELECT total_refund_usd, total_refund_khr FROM returns WHERE id = @id').get({ id: json.id })
    assert.strictEqual(header.total_refund_usd, 15, '2 x $7.50 from the sale line, not 2 x $99 from the payload')
    assert.strictEqual(header.total_refund_khr, 60000)
    const line = rawDb.prepare('SELECT applied_price_usd, total_usd FROM return_items WHERE return_id = @id').get({ id: json.id })
    assert.strictEqual(line.applied_price_usd, 7.5)
    assert.strictEqual(line.total_usd, 15)
  })

  await check('a legacy sale return receives an event lot while an explicit pick still uses its named lot', async () => {
    seed()
    // The product HAS lots, but this sale line predates lot tracking: no
    // batch_id and no allocations. The old code silently bumped the branch
    // aggregate, leaving the lot ledger and the aggregate drifting apart.
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 4, lotCode: 'LOT-DEST' })
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, applied_price_usd, batch_id) VALUES (1, 1, 1, 3, 10, NULL)').run())

    const refused = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 3, return_to_stock: true, branch_id: 1, applied_price_usd: 10 }],
      reason: 'Legacy line, lot unknown',
    })
    assert.strictEqual(refused.status, 200, JSON.stringify(refused.json))
    const received = rawDb.prepare('SELECT pb.id,pb.received_at FROM product_batches pb JOIN return_items ri ON ri.batch_id=pb.id WHERE ri.return_id=?').get([refused.json.id])
    assert.ok(received.id !== batch.batchId)
    assert.match(received.received_at, /^\d{4}-\d{2}-\d{2}$/)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity, 4)

    // Naming the lot lets it through, and the units land in THAT lot.
    const named = await req('PATCH', `/${refused.json.id}`, {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 3, return_to_stock: true, branch_id: 1, applied_price_usd: 10, batch_id: batch.batchId }],
      reason: 'Legacy line, lot named',
    })
    assert.strictEqual(named.status, 200, JSON.stringify(named.json))
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity, 7)
    assert.strictEqual(rawDb.prepare('SELECT batch_id FROM return_items WHERE return_id = @id').get({ id: named.json.id }).batch_id, batch.batchId)
  })

  await check('the plain-return path needs no permission beyond returns:add', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items (id, sale_id, product_id, quantity, applied_price_usd) VALUES (1, 1, 1, 1, 12)").run())
    // The only per-action gate on this path is 'returns:add'. Switched off,
    // the plain return is refused; on (the suite's default user), it goes
    // through -- with no second tier to clear, as the retired
    // 'returns:settle_difference' used to be for anything with a value gap.
    const withoutAdd = { ...FAKE_USER, role_code: 'staff', permissions: JSON.stringify({ returns: { tier: 'full', actions: { add: 'none' } } }) }
    const denied = await reqAs(withoutAdd, 'POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 12 }],
      reason: 'Permission probe',
    })
    assert.strictEqual(denied.status, 403, JSON.stringify(denied.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM returns').get().n, 0)

    const returnsOnly = { ...FAKE_USER, role_code: 'staff', permissions: JSON.stringify({ returns: true }) }
    const forbiddenCost = await reqAs(returnsOnly, 'POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', cost_price_usd: 0 }],
      reason: 'Cost permission probe',
    })
    assert.strictEqual(forbiddenCost.status, 403)
    assert.strictEqual(forbiddenCost.json.code, 'product_cost_edit_required')
    const allowed = await reqAs(returnsOnly, 'POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 12 }],
      reason: 'Permission probe',
    })
    assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.json))
    assert.strictEqual(rawDb.prepare('SELECT total_refund_usd FROM returns WHERE id = @id').get({ id: allowed.json.id }).total_refund_usd, 12)
  })

  await check('a return recorded under the OLD exchange model still reads back correctly', async () => {
    seed()
    // A fixture written the way production rows from before this change look:
    // settlement_mode/settlement_diff_* populated, a linked replacement sale
    // whose amount_paid is only the gap the customer topped up.
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items (id, sale_id, product_id, product_name, quantity, applied_price_usd, applied_price_khr) VALUES (1, 1, 1, 'Widget', 1, 10, 41000)").run())
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO sales (id, receipt_number, branch_id, source_return_id, total_usd, amount_paid_usd, payment_method, loyalty_accrual)
                   VALUES (900, 'OLD-REP-1', 1, 800, 25, 15, 'Return Exchange', 0)`).run())
    seedRows(rawDb,()=>rawDb.prepare(`INSERT INTO returns (id, return_number, sale_id, branch_id, return_scope, reason, status,
                     total_refund_usd, total_refund_khr, replacement_sale_id, settlement_mode, settlement_diff_usd, settlement_diff_khr)
                   VALUES (800, 'RET-OLD-1', 1, 1, 'customer', 'Upgraded', 'completed', 10, 41000, 900, 'price_difference', 15, 61500)`).run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO return_items (return_id, sale_item_id, product_id, product_name, quantity, applied_price_usd, total_usd, return_to_stock, stock_action, branch_id) VALUES (800, 1, 1, 'Widget', 1, 10, 10, 0, 'none', 1)").run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO return_replacement_items (return_id, product_id, product_name, branch_id, quantity, applied_price_usd, total_usd) VALUES (800, 2, 'Different Serum', 1, 1, 25, 25)").run())

    const detail = await req('GET', '/800')
    assert.strictEqual(detail.status, 200, JSON.stringify(detail.json))
    // Every field ReturnDetailModal renders for a historical row survives the
    // model change -- the columns are read-only history, not deleted.
    assert.strictEqual(detail.json.settlement_mode, 'price_difference')
    assert.strictEqual(detail.json.settlement_diff_usd, 15)
    assert.strictEqual(detail.json.total_refund_usd, 10)
    assert.strictEqual(detail.json.replacement_sale_id, 900)
    assert.strictEqual(detail.json.replacement_receipt_number, 'OLD-REP-1')
    assert.strictEqual(detail.json.replacement_items.length, 1)
    assert.strictEqual(detail.json.replacement_items[0].total_usd, 25)
    // and the list read agrees with the detail read
    const listed = (await req('GET', '/')).json.find((row) => row.id === 800)
    assert.strictEqual(listed.settlement_mode, 'price_difference')
    assert.strictEqual(listed.replacement_receipt_number, 'OLD-REP-1')

    // Editing that old return leaves its recorded settlement exactly as found
    // -- nothing rewrites history, and nothing refuses the edit over a gap
    // that no longer means anything.
    const edited = await req('PATCH', '/800', {
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      reason: 'Reason corrected',
    })
    assert.strictEqual(edited.status, 200, JSON.stringify(edited.json))
    const after = rawDb.prepare('SELECT settlement_mode, settlement_diff_usd, settlement_diff_khr FROM returns WHERE id = 800').get()
    assert.strictEqual(after.settlement_mode, 'price_difference')
    assert.strictEqual(after.settlement_diff_usd, 15)
    assert.strictEqual(after.settlement_diff_khr, 61500)
  })

  await check('K2: editing a return whose damaged lot was already drawn from is blocked', async () => {
    seed()
    const created = await req('POST', '/', {
      items: [{ product_id: 1, quantity: 3, stock_action: 'damaged', branch_id: 1, applied_price_usd: 10 }],
      reason: 'Damaged on arrival',
    })
    assert.strictEqual(created.status, 200)
    // POS (11.9, next part) draws one unit from the lot
    seedRows(rawDb,()=>rawDb.prepare('UPDATE damaged_stock_lots SET quantity_remaining = 2 WHERE return_id = @id').run({ id: created.json.id }))
    const edited = await req('PATCH', `/${created.json.id}`, {
      items: [{ product_id: 1, quantity: 1, stock_action: 'damaged', branch_id: 1, applied_price_usd: 10 }],
      reason: 'Trying to shrink it',
    })
    assert.strictEqual(edited.status, 400)
    assert.match(edited.json.error, /already been drawn/)
    // the lot is untouched by the blocked edit
    assert.strictEqual(rawDb.prepare('SELECT quantity_remaining FROM damaged_stock_lots WHERE return_id = @id').get({ id: created.json.id }).quantity_remaining, 2)
  })

  await check('atomic create refuses a replacement shortfall before every return/stock write', async () => {
    seed()
    // A prior sale drew 5 from a lot; the return restocks 3 back into it,
    // while an impossible replacement is requested. The compiled action must
    // refuse before its single batch; there is no compensation phase.
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, lotCode: 'LOT-R' })
    await drainLot(db, { batchId: batch.batchId, productId: 1, branchId: 1, quantity: 5 })
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, batch_id) VALUES (1, 1, 1, 5, @batchId)').run({ batchId: batch.batchId }))

    const { status, json } = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 3, return_to_stock: true, branch_id: 1, applied_price_usd: 10 }],
      // Passes every pre-check and then fails INSIDE the atomic replacement write
      // on the plain branch_stock aggregate: product 2 has no stock at all,
      // 99 requested.
      // It has to be product 2 and not product 1: product 1 IS lot-tracked
      // here, and a lot-tracked over-draw is now refused up front by the
      // lot-shortfall 409 (its own check below) -- which would never reach
      // the compensation path this check exists to prove.
      replacement_items: [{ product_id: 2, quantity: 99, branch_id: 1, applied_price_usd: 10 }],
      reason: 'Compensation probe',
    })
    assert.strictEqual(status, 409, JSON.stringify(json))
    assert.strictEqual(json.code, 'write_conflict')

    // The restock was fully reversed: lot, aggregate and product total are
    // exactly where the sale left them.
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity, 5)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity, 5)
    assert.strictEqual(rawDb.prepare('SELECT stock_quantity FROM products WHERE id = 1').get().stock_quantity, 5)
    // And nothing of the failed return survives -- incl. return_items, which
    // the old cleanup forgot entirely.
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM return_items').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM return_replacement_items').get().n, 0)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE movement_type IN ('return', 'replacement_out')").get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM sales').get().n, 1, 'failed replacement snapshot is deleted with its compensated sale')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM sales WHERE creation_snapshot_json IS NOT NULL').get().n, 0)
  })

  await check('a replacement the LOTS cannot cover is refused 409 before any write -- aggregate and lots never diverge', async () => {
    seed()
    // branch_stock (the aggregate) and branch_batch_stock (the lots) are
    // deliberately out of step, exactly as an import or a manual aggregate
    // adjustment leaves them: the aggregate says 50, the lots account for 5.
    // allocateAcrossLots already reports the gap as `uncovered`; returns.ts
    // used to discard it, draining the aggregate by the full quantity while
    // drawing the lots by only what they held -- widening exactly that drift
    // on every exchange.
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 5, lotCode: 'LOT-SHORT' })
    seedRows(rawDb,()=>rawDb.prepare('UPDATE branch_stock SET quantity = 50 WHERE product_id = 1 AND branch_id = 1').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity = 50 WHERE id = 1').run())
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, batch_id) VALUES (1, 1, 1, 5, @batchId)').run({ batchId: batch.batchId }))

    const { status, json } = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, return_to_stock: false, branch_id: 1, applied_price_usd: 10 }],
      // 99 units, no explicit lot: FIFO can cover only what the lots hold.
      replacement_items: [{ product_id: 1, quantity: 99, branch_id: 1, applied_price_usd: 10 }],
      reason: 'Lot shortfall probe',
    })
    assert.strictEqual(status, 409, JSON.stringify(json))
    assert.strictEqual(json.code, 'replacement_lot_shortfall')
    // The message names the product and how far the lots actually reach, so
    // the operator can pick a lot or fix the count instead of guessing.
    assert.match(json.error, /Widget/)
    assert.match(json.error, /cover only 5/)

    // Refused before the first write: no return, no movement, and the
    // aggregate/lot drift is exactly as it was found.
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM return_items').get().n, 0)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE movement_type IN ('return', 'replacement_out')").get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity, 50)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity, 5)
  })

  await check('a lot-blocked EDIT refuses atomically before touching stock', async () => {
    seed()
    // A lot-backed sale and a return that restocked into that lot.
    const batch = await productBatches.receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 10, lotCode: 'LOT-E' })
    await drainLot(db, { batchId: batch.batchId, productId: 1, branchId: 1, quantity: 5 })
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, batch_id) VALUES (1, 1, 1, 5, @batchId)').run({ batchId: batch.batchId }))
    const created = await req('POST', '/', {
      sale_id: 1,
      items: [{ sale_item_id: 1, product_id: 1, quantity: 2, return_to_stock: true, branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 1, quantity: 2, branch_id: 1, applied_price_usd: 10 }],
      reason: 'Swapped for two more',
    })
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))

    const lotBefore = rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity
    const stockBefore = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    const itemsBefore = rawDb.prepare('SELECT COUNT(*) AS n FROM return_items WHERE return_id = @id').get({ id: created.json.id }).n

    // The settlement gate that used to occupy this slot is gone, and the
    // lot-required gate now stands in it: an edited line that drops its
    // sale_item_id has no lot the sale can name and none the operator gave.
    // The OLD code ran the reversal and re-apply loops FIRST and only then
    // 400'd -- corrupting stock on a mere validation refusal. Refusing
    // untouched is the invariant, whatever the reason for the refusal.
    const edited = await req('PATCH', `/${created.json.id}`, {
      items: [{ product_id: 1, quantity: 1, return_to_stock: true, branch_id: 1, applied_price_usd: 10, batch_id: 999999 }],
      reason: 'Shrinking the returned side',
    })
    assert.strictEqual(edited.status, 409, JSON.stringify(edited.json))
    assert.strictEqual(edited.json.code, 'write_conflict')

    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity, lotBefore, 'the lot must be untouched by a refused edit')
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity, stockBefore, 'the aggregate must be untouched by a refused edit')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM return_items WHERE return_id = @id').get({ id: created.json.id }).n, itemsBefore, 'the return_items rows must survive a refused edit')

    // Naming the lot lets the same edit through, and it lands in THAT lot.
    const accepted = await req('PATCH', `/${created.json.id}`, {
      items: [{ product_id: 1, quantity: 1, return_to_stock: true, branch_id: 1, applied_price_usd: 10, batch_id: batch.batchId }],
      reason: 'Shrinking the returned side',
    })
    assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.json))
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @batchId AND branch_id = 1').get({ batchId: batch.batchId }).quantity, lotBefore - 1, 'the edit reversed 2 and re-applied 1 into the same lot')
  })

  // N21 -- a Replace return mints a NEW sale and copies the SOURCE sale's
  // customer snapshot onto it. customers.address holds the Contact Options
  // JSON, and every sale written before the address fix snapshotted that
  // column raw, so a return taken today against one of those rows minted a
  // brand new sale carrying "[{...}]" into the Sales list and onto its
  // receipt. Discriminating: restore `saleMeta.customer_address || null` in
  // routes/returns.ts and the first assertion below stores the JSON string.
  await check('N21: the replacement sale carries the DISPLAY address, not the source options JSON', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (2, 1, 10)').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity = 10 WHERE id = 2').run())
    // The source sale must really have sold the returned line, so the route
    // takes the sale_id branch that reads saleMeta -- the whole point here.
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity) VALUES (1, 1, 1, 2)').run())
    // The exact shape customers.address holds, as serializeContactOptions writes it.
    const optionsJson = JSON.stringify([
      { label: 'Default', name: null, phone: '012345678', email: null, address: 'St 271, Phnom Penh', area: null },
    ])
    seedRows(rawDb,()=>rawDb.prepare('UPDATE sales SET customer_id = 7, customer_name = @name, customer_phone = @phone, customer_address = @address WHERE id = 1')
      .run({ name: 'Sok Dara', phone: '012345678', address: optionsJson }))
    const { status, json } = await req('POST', '/', {
      sale_id: 1,
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, applied_price_usd: 25 }],
      reason: 'Damaged on arrival',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const replacement = rawDb.prepare('SELECT customer_address, customer_name FROM sales WHERE id = ?').get([json.replacementSaleId])
    assert.strictEqual(replacement.customer_name, 'Sok Dara', 'sanity: the source sale customer really was carried over')
    assert.strictEqual(
      replacement.customer_address,
      'St 271, Phnom Penh',
      'the replacement sale must store the display address, never the options JSON',
    )
    // And a plainly typed address -- including a numeric house number that
    // happens to parse as JSON -- is not swallowed on the way through.
    seedRows(rawDb,()=>rawDb.prepare("UPDATE sales SET customer_address = '271' WHERE id = 1").run())
    const plain = await req('POST', '/', {
      sale_id: 1,
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1, applied_price_usd: 10 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, applied_price_usd: 25 }],
      reason: 'Damaged on arrival',
    })
    assert.strictEqual(plain.status, 200, JSON.stringify(plain.json))
    const plainRow = rawDb.prepare('SELECT customer_address FROM sales WHERE id = ?').get([plain.json.replacementSaleId])
    assert.strictEqual(plainRow.customer_address, '271', 'a numeric house number is an address, not swallowed JSON')
  })

  await check('replacement sale canonicalizes a marked anonymous source while preserving the return snapshot', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT OR REPLACE INTO customers(id,name,phone,membership_number,is_anonymous) VALUES(7001,'General','', 'LC-07001',1)").run())
    seedRows(rawDb,()=>rawDb.prepare("UPDATE sales SET customer_id=7001,customer_name='General',customer_phone='',customer_address='Walk-in' WHERE id=1").run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',1)").run())
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,1,2)').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=2 WHERE id=2').run())
    const created = await reqExact('POST', '/', {
      client_request_id: 'return-create-anonymous-source', return_number: 'RET-ANON', sale_id: 1,
      customer_id: 7001, customer_name: 'General', reason: 'Exchange',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, applied_price_usd: 10 }],
    })
    assert.strictEqual(created.status, 200, JSON.stringify(created.json))
    const returned = rawDb.prepare('SELECT customer_id,customer_name FROM returns WHERE id=?').get([created.json.id])
    assert.strictEqual(returned.customer_id, 7001, 'the return keeps the source sale identity as historical evidence')
    assert.strictEqual(returned.customer_name, 'General')
    const replacement = rawDb.prepare(`SELECT customer_id,customer_name,customer_phone,customer_address,creation_snapshot_json
      FROM sales WHERE id=?`).get([created.json.replacementSaleId])
    assert.strictEqual(replacement.customer_id, null)
    assert.strictEqual(replacement.customer_name, null)
    assert.strictEqual(replacement.customer_phone, null)
    assert.strictEqual(replacement.customer_address, null)
    assert.strictEqual(JSON.parse(replacement.creation_snapshot_json).customer, null)
  })

  await check('replacement create freezes the customer marker and membership before its atomic batch', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT OR REPLACE INTO customers(id,name,phone,membership_number,is_anonymous) VALUES(7002,'Real Customer','012345678','LC-07002',0)").run())
    seedRows(rawDb,()=>rawDb.prepare("UPDATE sales SET customer_id=7002,customer_name='Real Customer',customer_phone='012345678' WHERE id=1").run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',1)").run())
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,1,2)').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=2 WHERE id=2').run())
    beforeBatchHook = async () => {
      seedRows(rawDb,()=>rawDb.prepare("UPDATE customers SET is_anonymous=1,membership_number='LC-CHANGED' WHERE id=7002").run())
    }
    const raced = await reqExact('POST', '/', {
      client_request_id: 'return-create-customer-marker-race', return_number: 'RET-CUSTOMER-RACE', sale_id: 1,
      reason: 'Exchange',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, applied_price_usd: 10 }],
    })
    assert.strictEqual(raced.status, 409, JSON.stringify(raced.json))
    assert.strictEqual(raced.json.code, 'write_conflict')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM sales').get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=2 AND branch_id=1').get().quantity, 2)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_guards').get().n, 0)
  })

  await check('replacement create freezes product prices used by its sale snapshot before the atomic batch', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',1)").run())
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,1,2)').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=2,selling_price_usd=10 WHERE id=2').run())
    beforeBatchHook = async () => {
      seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET selling_price_usd=99 WHERE id=2').run())
    }
    const raced = await reqExact('POST', '/', {
      client_request_id: 'return-create-product-price-race', return_number: 'RET-PRODUCT-RACE', sale_id: 1,
      reason: 'Exchange',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1 }],
    })
    assert.strictEqual(raced.status, 409, JSON.stringify(raced.json))
    assert.strictEqual(raced.json.code, 'write_conflict')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM sales').get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=2 AND branch_id=1').get().quantity, 2)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_guards').get().n, 0)
  })

  await check('replacement create refuses historical removed products and inactive explicit lots before every write', async () => {
    // Recreate the legacy anomaly before its guard migration; test the route with every guard installed.
    rawDb.db.close()
    rawDb = openDb(loadAll({ through: 241 }))
    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',1)").run())
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,1,2)').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=2,is_active=0 WHERE id=2').run())
    for (const sql of loadAll().slice(loadAll({ through: 241 }).length)) rawDb.exec(sql)
    const inactiveProduct = await reqExact('POST', '/', {
      client_request_id: 'return-create-inactive-product', return_number: 'RET-INACTIVE-PRODUCT', sale_id: 1,
      reason: 'Exchange', items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1 }],
    })
    assert.strictEqual(inactiveProduct.status, 400, JSON.stringify(inactiveProduct.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=2 AND branch_id=1').get().quantity, 2)

    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',1)").run())
    const lot = await productBatches.receiveBatchStock(db, { productId: 2, branchId: 1, quantity: 2, lotCode: 'INACTIVE-LOT' })
    deactivatePre0154LegacyLot(lot.batchId)
    const inactiveLot = await reqExact('POST', '/', {
      client_request_id: 'return-create-inactive-lot', return_number: 'RET-INACTIVE-LOT', sale_id: 1,
      reason: 'Exchange', items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, batch_id: lot.batchId }],
    })
    assert.strictEqual(inactiveLot.status, 400, JSON.stringify(inactiveLot.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([lot.batchId]).quantity, 2)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)
  })

  await check('replacement create rejects product or lot deactivation races with zero effects', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',1)").run())
    seedRows(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,1,2)').run())
    seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=2 WHERE id=2').run())
    beforeBatchHook = async () => { seedRows(rawDb,()=>rawDb.prepare('UPDATE products SET is_active=0 WHERE id=2').run()) }
    const productRace = await reqExact('POST', '/', {
      client_request_id: 'return-create-product-active-race', return_number: 'RET-PRODUCT-ACTIVE-RACE', sale_id: 1,
      reason: 'Exchange', items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1 }],
    })
    assert.strictEqual(productRace.status, 409, JSON.stringify(productRace.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=2 AND branch_id=1').get().quantity, 2)

    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',1)").run())
    const lot = await productBatches.receiveBatchStock(db, { productId: 2, branchId: 1, quantity: 2, lotCode: 'RACE-LOT' })
    beforeBatchHook = async () => { deactivatePre0154LegacyLot(lot.batchId) }
    const lotRace = await reqExact('POST', '/', {
      client_request_id: 'return-create-lot-active-race', return_number: 'RET-LOT-ACTIVE-RACE', sale_id: 1,
      reason: 'Exchange', items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
      replacement_items: [{ product_id: 2, quantity: 1, branch_id: 1, batch_id: lot.batchId }],
    })
    assert.strictEqual(lotRace.status, 409, JSON.stringify(lotRace.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([lot.batchId]).quantity, 2)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM sales').get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_guards').get().n, 0)
  })

  await check('return-create receipt freezes the exact response and rejects changed-body reuse after mutable database changes', async () => {
    seed()
    const legacy = await reqExact('POST', '/', {
      return_number: 'RET-OLD-SCREEN', reason: 'Old screen',
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    })
    assert.strictEqual(legacy.status, 400)
    assert.strictEqual(legacy.json.code, 'client_request_id_required')
    assert.strictEqual(legacy.json.action, 'refresh_required')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    const payload = onSaleOne({
      client_request_id: 'return-create-frozen-response', return_number: 'RET-FROZEN',
      reason: 'Original intent', items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    })
    const first = await reqExact('POST', '/', payload)
    assert.strictEqual(first.status, 200, JSON.stringify(first.json))
    seedRows(rawDb,()=>rawDb.prepare("UPDATE products SET name='Changed after commit' WHERE id=1").run())
    const replay = await reqExact('POST', '/', payload)
    assert.strictEqual(replay.status, 200, JSON.stringify(replay.json))
    assert.deepStrictEqual(replay.json, first.json)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM returns WHERE client_request_id='return-create-frozen-response'").get().n, 1)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_create_receipts WHERE request_id='return-create-frozen-response'").get().n, 1)
    const changed = await reqExact('POST', '/', { ...payload, reason: 'Different intent' })
    assert.strictEqual(changed.status, 409)
    assert.strictEqual(changed.json.code, 'idempotency_conflict')
    const otherActor = await reqAs({ ...FAKE_USER, id: 2 }, 'POST', '/', payload)
    assert.strictEqual(otherActor.status, 409, 'global returns client key cannot be adopted by a second actor')
  })

  await check('two same-sale creates from one frozen revision produce one whole winner, then the loser retries from fresh truth', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("UPDATE products SET stock_quantity=0 WHERE id=1").run())
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',2)").run())
    const winnerPayload = {
      client_request_id: 'return-create-race-winner', return_number: 'RET-RACE-WINNER', sale_id: 1,
      reason: 'Race winner', items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    }
    const loserPayload = {
      client_request_id: 'return-create-race-loser', return_number: 'RET-RACE-LOSER', sale_id: 1,
      reason: 'Race loser', items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    }
    let winner
    beforeBatchHook = async () => { winner = await reqExact('POST', '/', winnerPayload) }
    const raced = await reqExact('POST', '/', loserPayload)
    assert.strictEqual(winner.status, 200, JSON.stringify(winner.json))
    assert.strictEqual(raced.status, 409, JSON.stringify(raced.json))
    assert.strictEqual(raced.json.code, 'write_conflict')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 1)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM sale_record_events WHERE source_kind='return_create'").get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_guards').get().n, 0)
    assert.strictEqual(returnWord(1), 'partial_return')

    const retry = await reqExact('POST', '/', loserPayload)
    assert.strictEqual(retry.status, 200, JSON.stringify(retry.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 2)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 2)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_guards').get().n, 0)
    assert.strictEqual(returnWord(1), 'returned')
  })

  await check('a create that leaves the status as it was keeps its receipt without inventing a sale event; one without a sale is refused', async () => {
    seed()
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity) VALUES(1,1,1,'Widget',3)").run())
    const first = await reqExact('POST', '/', {
      client_request_id: 'return-create-status-first', return_number: 'RET-STATUS-1', sale_id: 1, reason: 'One',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    })
    assert.strictEqual(first.status, 200, JSON.stringify(first.json))
    const second = await reqExact('POST', '/', {
      client_request_id: 'return-create-status-same', return_number: 'RET-STATUS-2', sale_id: 1, reason: 'Two',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    })
    assert.strictEqual(second.status, 200, JSON.stringify(second.json))
    const sameReceipt = rawDb.prepare("SELECT id FROM return_create_receipts WHERE request_id='return-create-status-same'").get()
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM sale_record_events WHERE source_kind='return_create' AND source_id=?").get(sameReceipt.id).n, 0)
    const manual = await reqExact('POST', '/', {
      client_request_id: 'return-create-manual', return_number: 'RET-MANUAL', reason: 'Manual',
      items: [{ product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    })
    assert.deepStrictEqual([manual.status, manual.json.code], [400, 'return_sale_required'])
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM return_create_receipts WHERE request_id='return-create-manual'").get().n, 0)
  })

  await check('event or receipt constraint failure rolls the entire create back with zero guards', async () => {
    seed()
    const createAuditBefore = rawDb.prepare("SELECT COUNT(*) n FROM audit_logs WHERE entity='return_create'").get().n
    seedRows(rawDb,()=>rawDb.prepare("INSERT INTO sale_items(id,sale_id,product_id,quantity) VALUES(1,1,1,1)").run())
    corruptNextSaleRecordEvent = true
    const badEvent = await reqExact('POST', '/', {
      client_request_id: 'return-create-bad-event', return_number: 'RET-BAD-EVENT', sale_id: 1, reason: 'Bad event',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    })
    assert.strictEqual(badEvent.status, 409, JSON.stringify(badEvent.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM sale_record_events').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_receipts').get().n, 0)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_guards').get().n, 0)

    corruptNextReturnCreateReceipt = true
    const badReceipt = await reqExact('POST', '/', {
      client_request_id: 'return-create-bad-receipt', return_number: 'RET-BAD-RECEIPT', sale_id: 1, reason: 'Bad receipt',
      items: [{ sale_item_id: 1, product_id: 1, quantity: 1, stock_action: 'none', branch_id: 1 }],
    })
    assert.strictEqual(badReceipt.status, 409, JSON.stringify(badReceipt.json))
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM returns').get().n, 0)
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM audit_logs WHERE entity='return_create'").get().n, createAuditBefore)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM return_create_guards').get().n, 0)
  })

  console.log(`\n${passed} check(s) passed.`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
