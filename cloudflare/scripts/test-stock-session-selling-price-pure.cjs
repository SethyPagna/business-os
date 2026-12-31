const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
// UI-STOCK 5.2 / 11.2: a stock receipt may carry the product's new selling price.
//
// Owner, 30 Sep 2026: "we add can be different selling price or cost price, of
// course we prefill the current one. they can edit. if selling price, take
// latest one/highest, latest priority" -- and no "Lock current pricing": the
// receipt stays on the same product row (only a different barcode makes a new
// row). Both receipt wires take the price (POST /api/inventory/adjust
// sellingPriceUsd/Khr, POST /api/batches selling_price_usd/khr): the latest
// entered wins even when lower (not the old MAX), rounded UP to the cent, in
// the same D1 batch as the receipt, audited like a product edit so it shows in
// the product's Records. A change needs the Products edit grant (403
// price_edit_required, nothing written); an unchanged prefill writes nothing.
//
// Run (from cloudflare/): node scripts/test-stock-session-selling-price-pure.cjs
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const Module = require('module')
const { withFixStockHoldStub } = require('./harness/fix_stock_hold_stub.cjs')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.join(__dirname, '..')

function autoStub() {
  return new Proxy({}, { get(_target, prop) { if (prop === '__esModule') return true; if (typeof prop === 'symbol') return undefined; return () => undefined } })
}
function loadReal(relPath, overrides = {}) {
  const sourcePath = path.join(root, 'src', relPath)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: sourcePath,
  })
  const originalLoad = Module._load
  const patchedLoad = function (request, parent, isMain) {
    if (request in overrides) return overrides[request]
    if (request === '../lib/stockTransaction' || request === './stockTransaction') return loadReal('lib/stockTransaction.ts')
    if (request.startsWith('.')) return autoStub()
    Module._load = originalLoad
    try { return originalLoad.call(this, request, parent, isMain) } finally { Module._load = patchedLoad }
  }
  Module._load = patchedLoad
  const moduleObj = { exports: {} }
  try {
    new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(moduleObj.exports, withFixStockHoldStub(require), moduleObj, sourcePath, path.dirname(sourcePath))
  } finally { Module._load = originalLoad }
  return moduleObj.exports
}

let batchLog = []
function wrapFlat(rawDb) {
  return {
    raw: rawDb,
    prepare(sql) {
      const stmt = rawDb.prepare(sql)
      return {
        get: (params) => stmt.get(params),
        all: (params) => stmt.all(params) ?? [],
        run: (params) => { const r = stmt.run(params); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } },
      }
    },
    batchOnce(items) { return this.batch(items) },
    async batch(items) { batchLog.push(items.map((item) => item.sql)); return rawDb.batch(items) },
    async transaction(fn) { return fn(this) },
  }
}

let currentDb = null
const dbOverride = { getDb: () => currentDb }
const moneyMod = loadReal('lib/moneyPrecision.ts')
const batchCodeMod = loadReal('lib/batchCode.ts')
const sqlBindingMod = loadReal('lib/sqlBinding.ts')
const stockConditionMod = loadReal('lib/stockCondition.ts')
const gateMod = loadReal('lib/stockReceiptGate.ts')
const stockReasonMod = loadReal('lib/stockReason.ts')
const actorSnapshotMod = loadReal('lib/actorSnapshot.ts')
const permissionsMod = loadReal('lib/permissions.ts')
const productDetailRuleMod = loadReal('lib/productDetailRule.ts', { './moneyPrecision': moneyMod })
const productIdentityMod = loadReal('lib/productIdentity.ts', { './db': dbOverride, './sqlBinding': sqlBindingMod, './productDetailRule': productDetailRuleMod })
const movementCostSnapshotMod = loadReal('lib/movementCostSnapshot.ts', { './moneyPrecision': moneyMod })
const productBatchesMod = loadReal('lib/productBatches.ts', { './receivingBranch': loadReal('lib/receivingBranch.ts'), './db': dbOverride, './batchCode': batchCodeMod, './moneyPrecision': moneyMod, './sqlBinding': sqlBindingMod })
const stockMutationReceiptMod = loadReal('lib/stockMutationReceipt.ts')
const stockSessionMathMod = loadReal('lib/stockSessionMath.ts', { './moneyPrecision': moneyMod })
const schemaProbeMod = loadReal('lib/schemaProbe.ts')
const catalogCostMod = loadReal('lib/catalogCostRecompute.ts', { './moneyPrecision': moneyMod })
const realAudit = loadReal('lib/audit.ts')
let auditCalls = []
const auditStub = { audit: async (...args) => { auditCalls.push(args) }, changedFields: realAudit.changedFields }
const shared = {
  '../lib/receivingBranch': loadReal('lib/receivingBranch.ts'),
  '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'), // CUTOVER-LR
  '../lib/db': dbOverride,
  '../lib/auth': { requireAuth: async (_c, next) => { await next() } },
  '../lib/audit': auditStub,
  '../lib/permissions': permissionsMod,
  '../lib/cache': { bumpVersion: async () => {} },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/productBatches': productBatchesMod,
  '../lib/batchCode': batchCodeMod,
  '../lib/stockReceiptGate': gateMod,
  '../lib/stockReason': stockReasonMod,
  '../lib/stockKindRule': require('./harness/stock-kind-rule.cjs'),
  '../lib/actorSnapshot': actorSnapshotMod,
  '../lib/stockMutationReceipt': stockMutationReceiptMod,
  '../lib/moneyPrecision': moneyMod,
  '../lib/stockSessionMath': stockSessionMathMod,
  '../lib/schemaProbe': schemaProbeMod,
  '../lib/catalogCostRecompute': catalogCostMod,
}
const inventoryMod = loadReal('routes/inventory.ts', {
  '../lib/continuousReadWindow': loadReal('lib/continuousReadWindow.ts'),
  ...shared,
  '../lib/productIdentity': productIdentityMod,
  '../lib/movementCostSnapshot': movementCostSnapshotMod,
  '../lib/stockCondition': stockConditionMod,
})
const batchesMod = loadReal('routes/batches.ts', shared)

function freshDb(migrations = loadAll()) {
  schemaProbeMod.__resetSchemaProbeCacheForTests()
  const rawDb = openDb(migrations)
  assert.throws(() => rawDb.prepare("INSERT INTO products(name) VALUES('unadmitted guard control')").run(), /stock_transaction_required/)
  seedStockFixture(rawDb, () => rawDb.exec(`
    INSERT INTO branches(id, name, is_default, is_active) VALUES(1, 'Shop', 1, 1);
    INSERT INTO products(id, name, barcode, cost_price_usd, cost_price_khr, selling_price_usd, stock_quantity, is_active)
      VALUES(1, 'SK-II Gentle Cleanser 20g', 'SK-1', 3.5, 0, 5, 0, 1);
    INSERT INTO branch_stock(product_id, branch_id, quantity) VALUES(1, 1, 0);
  `))
  return wrapFlat(rawDb)
}
const ADMIN = { id: 1, username: 'admin', name: 'Admin', role_code: 'admin', permissions: '{}' }
function ctx(db, user = ADMIN) {
  currentDb = db
  return {
    env: { DB: {} },
    executionCtx: { waitUntil: (p) => { Promise.resolve(p).catch(() => {}) } },
    get: (key) => (key === 'user' ? user : undefined),
    set: () => {},
    json: (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } }),
  }
}
const call = async (fn, db, body) => { const res = await fn(ctx(db), body); return { status: res.status, json: await res.json() } }
// N13: the adjust kernel requires a client_request_id; each call gets a fresh one.
let adjustProbeSeq = 0
const adjust = (db, body) => call(inventoryMod.runAdjustAction, db, { client_request_id: 'fixture_probe_' + (++adjustProbeSeq) + '_abcdefgh', productId: 1, branchId: 1, type: 'add', reason: 'New arrival', supplierName: 'Bong Long', paymentStatus: 'paid', ...body })
const receive = (db, body) => call(batchesMod.runReceiveBatchAction, db, { client_request_id: 'fixture_receive_' + (++adjustProbeSeq) + '_abcdefgh', product_id: 1, branch_id: 1, reason: 'New arrival', supplier_name: 'Bong Long', payment_status: 'paid', ...body })
const stock = (db) => db.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
const lots = (db) => db.prepare('SELECT unit_cost_usd, received_quantity, received_cost_usd FROM product_batches WHERE variant_product_id = 1 ORDER BY id').all()
const movements = (db) => db.prepare("SELECT quantity, unit_cost_usd, total_cost_usd, free_quantity, reason FROM inventory_movements WHERE product_id = 1 ORDER BY id").all()
const catalogCost = (db) => db.prepare('SELECT cost_price_usd FROM products WHERE id = 1').get().cost_price_usd

const callAs = async (fn, db, user, body) => { const res = await fn(ctx(db, user), body); return { status: res.status, json: await res.json() } }
// Can take stock in and enter costs, but has no Products edit grant.
const STOCK_CLERK = { id: 3, username: 'clerk', name: 'Clerk', permissions: JSON.stringify({ inventory: true, product_cost_edit: true }) }
const price = (db) => db.prepare('SELECT selling_price_usd, selling_price_khr FROM products WHERE id = 1').get()
const priceAudits = () => auditCalls.filter((args) => args[3] === 'update' && args[4] === 'product')

async function run() {
  // 1. A changed price lands on the same row, rounded up to the cent, in the receipt's own D1 batch.
  for (const [label, send] of [
    ['adjust', (db) => adjust(db, { quantity: 6, unitCostUsd: 3.5, sellingPriceUsd: 5.501 })],
    ['receive', (db) => receive(db, { quantity: 6, unit_cost_usd: 3.5, selling_price_usd: 5.501 })],
  ]) {
    const db = freshDb()
    auditCalls = []
    batchLog = []
    const { status, json } = await send(db)
    assert.equal(status, 200, `${label}: ${JSON.stringify(json)}`)
    assert.equal(json.sellingPriceUsd, 5.51, `${label}: the answer reports the new price`)
    assert.deepEqual(price(db), { selling_price_usd: 5.51, selling_price_khr: 0 }, `${label}: $5.501 is stored rounded UP to $5.51; KHR untouched when not sent`)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products').get().n, 1, `${label}: no new row for a new price (child-row rule)`)
    const together = batchLog.find((sqls) => sqls.some((sql) => /UPDATE products SET [^;]*, selling_price_usd = @/.test(sql)))
    assert.ok(together && together.some((sql) => /INSERT INTO branch_batch_stock/.test(sql)), `${label}: the price is written in the same D1 batch as the receipt`)
    const [entry] = priceAudits()
    assert.ok(entry, `${label}: audited like a product edit`)
    assert.deepEqual(entry[7], { before: { selling_price_usd: 5 }, after: { selling_price_usd: 5.51 } }, `${label}: the product's Records get the before and after`)
    console.log(`PASS ${label}: a typed selling price updates the product in the receipt's batch and is audited`)
  }

  // 2. Latest entered wins, even when lower (owner Q3) -- not the old MAX rule.
  {
    const db = freshDb()
    assert.equal((await adjust(db, { quantity: 1, unitCostUsd: 3.5, sellingPriceUsd: 4.2 })).status, 200)
    assert.equal(price(db).selling_price_usd, 4.2, 'a lower price replaces $5.00; MAX would keep $5.00')
    assert.equal((await receive(db, { quantity: 1, unit_cost_usd: 3.5, selling_price_usd: 4.8, selling_price_khr: 19700 })).status, 200)
    assert.deepEqual(price(db), { selling_price_usd: 4.8, selling_price_khr: 19700 }, 'the next receipt wins again, KHR when sent')
    console.log('PASS the latest entered selling price wins, lower or higher')
  }

  // 3. An unchanged price writes nothing and needs no price permission.
  {
    const db = freshDb()
    auditCalls = []
    const { status, json } = await callAs(inventoryMod.runAdjustAction, db, STOCK_CLERK, { client_request_id: 'fixture_clerk_00000001', productId: 1, branchId: 1, type: 'add', reason: 'New arrival', supplierName: 'Bong Long', paymentStatus: 'paid', quantity: 2, unitCostUsd: 3.5, sellingPriceUsd: 5 })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.sellingPriceUsd, null)
    assert.equal(priceAudits().length, 0, 'no price audit for an unchanged price')
    console.log('PASS an unchanged prefilled price writes nothing and needs no Products edit grant')
  }

  // 4. A change without the Products edit grant is refused before anything moves.
  for (const [label, fn, body] of [
    ['adjust', inventoryMod.runAdjustAction, { client_request_id: 'fixture_denied_000001', productId: 1, branchId: 1, type: 'add', reason: 'New arrival', supplierName: 'Bong Long', paymentStatus: 'paid', quantity: 2, unitCostUsd: 3.5, sellingPriceUsd: 6 }],
    ['receive', batchesMod.runReceiveBatchAction, { client_request_id: 'fixture_price_denied_receive', product_id: 1, branch_id: 1, reason: 'New arrival', supplier_name: 'Bong Long', payment_status: 'paid', quantity: 2, unit_cost_usd: 3.5, selling_price_usd: 6 }],
  ]) {
    const db = freshDb()
    const { status, json } = await callAs(fn, db, STOCK_CLERK, body)
    assert.equal(status, 403, `${label}: ${JSON.stringify(json)}`)
    assert.equal(json.code, 'price_edit_required')
    assert.equal(stock(db), 0, `${label}: no stock moved`)
    assert.equal(price(db).selling_price_usd, 5, `${label}: the price is unchanged`)
    console.log(`PASS ${label}: a price change without the Products edit grant is refused with nothing written`)
  }

  // 5. Only a receipt carries a price.
  {
    const db = freshDb()
    assert.equal((await adjust(db, { quantity: 5, unitCostUsd: 3.5 })).status, 200)
    for (const [label, body, code] of [
      ['remove', { type: 'remove', quantity: 1, sellingPriceUsd: 6, supplierName: undefined, paymentStatus: undefined }, 'selling_price_not_receipt'],
      ['set', { type: 'set', quantity: 9, unitCostUsd: 3.5, sellingPriceUsd: 6 }, 'selling_price_not_receipt'],
      ['unlocked pricing too', { quantity: 1, unitCostUsd: 3.5, sellingPriceUsd: 6, unlockPricing: true, pricing: { selling_price_usd: 7 } }, 'selling_price_conflict'],
      ['not a number', { quantity: 1, unitCostUsd: 3.5, sellingPriceUsd: 'five' }, 'invalid_selling_price'],
    ]) {
      const { status, json } = await adjust(db, body)
      assert.equal(status, 400, `${label}: refused`)
      assert.equal(json.code, code, `${label}: ${JSON.stringify(json)}`)
    }
    assert.equal(price(db).selling_price_usd, 5)
    assert.equal(stock(db), 5)
    console.log('PASS a selling price rides only on a receipt, never on a remove, a set or beside unlocked pricing')
  }
}

async function wholesale() {
  // Owner, 30 Dec 2026: the wholesale price is typed on the receipt too, by the same rules as the selling price.
  const both = (db) => db.prepare('SELECT selling_price_usd, wholesale_price_usd FROM products WHERE id = 1').get()
  for (const [label, send, clerk] of [
    ['adjust', (db, prices) => adjust(db, { quantity: 6, unitCostUsd: 3.5, ...prices }), (db) => callAs(inventoryMod.runAdjustAction, db, STOCK_CLERK, { client_request_id: 'fixture_whole_clerk_01', productId: 1, branchId: 1, type: 'add', reason: 'New arrival', supplierName: 'Bong Long', paymentStatus: 'paid', quantity: 2, unitCostUsd: 3.5, wholesalePriceUsd: 4 })],
    ['receive', (db, prices) => receive(db, { quantity: 6, unit_cost_usd: 3.5, ...(prices.sellingPriceUsd != null ? { selling_price_usd: prices.sellingPriceUsd } : {}), wholesale_price_usd: prices.wholesalePriceUsd }), (db) => callAs(batchesMod.runReceiveBatchAction, db, STOCK_CLERK, { client_request_id: 'fixture_whole_clerk_02', product_id: 1, branch_id: 1, reason: 'New arrival', supplier_name: 'Bong Long', payment_status: 'paid', quantity: 2, unit_cost_usd: 3.5, wholesale_price_usd: 4 })],
  ]) {
    const db = freshDb()
    auditCalls = []; batchLog = []
    const alone = await send(db, { wholesalePriceUsd: 4.201 })
    assert.equal(alone.status, 200, label + ': ' + JSON.stringify(alone.json))
    assert.deepEqual(both(db), { selling_price_usd: 5, wholesale_price_usd: 4.21 }, label + ': rounded up to the cent, the selling price stays')
    assert.equal(alone.json.sellingPriceUsd, null, label + ': no new selling price is reported')
    assert.equal(alone.json.wholesalePriceUsd, 4.21, label)
    assert.deepEqual(priceAudits()[0][7], { before: { wholesale_price_usd: 0 }, after: { wholesale_price_usd: 4.21 } }, label + ': in the Records of the product')
    const together = batchLog.find((sqls) => sqls.some((sql) => /UPDATE products SET [^;]*, wholesale_price_usd = @/.test(sql)))
    assert.ok(together && together.some((sql) => /INSERT INTO branch_batch_stock/.test(sql)), label + ': in the same D1 batch as the receipt')
    auditCalls = []
    assert.equal((await send(db, { wholesalePriceUsd: 4, sellingPriceUsd: 6 })).status, 200)
    assert.deepEqual(both(db), { selling_price_usd: 6, wholesale_price_usd: 4 }, label + ': both together, the latest one counts')
    assert.equal(priceAudits().length, 1, label + ': one entry for both')
    auditCalls = []
    assert.equal((await send(db, { wholesalePriceUsd: 4 })).status, 200)
    assert.equal(priceAudits().length, 0, label + ': an unchanged price writes nothing')
    for (const bad of ['four', -1]) { const refused = await send(db, { wholesalePriceUsd: bad }); assert.equal(refused.status, 400, label); assert.equal(refused.json.code, 'invalid_selling_price', label) }
    const stockBefore = stock(db), denied = await clerk(freshDb())
    assert.equal(denied.status, 403, label + ': ' + JSON.stringify(denied.json))
    assert.equal(denied.json.code, 'price_edit_required', label)
    assert.equal(stock(db), stockBefore)
  }
  const db = freshDb()
  assert.equal((await adjust(db, { quantity: 5, unitCostUsd: 3.5 })).status, 200)
  const removal = await adjust(db, { type: 'remove', quantity: 1, wholesalePriceUsd: 4, supplierName: undefined, paymentStatus: undefined })
  assert.equal(removal.status, 400)
  assert.equal(removal.json.code, 'selling_price_not_receipt')
  console.log('PASS the wholesale price rides on a receipt by the rules of the selling price')
}

async function unlockedPricing() {
  // 6. Coordinator, 6 Oct 2026: the unlocked-pricing block is the same price edit as the single sellingPrice field. A changed
  // selling or wholesale price, or a changed product discount, needs Edit product and the price action; the prefilled
  // (unchanged) block, and cost or barcode edits inside it, need only the inventory grant.
  const STORED = { selling_price_usd: 5, selling_price_khr: 0, wholesale_price_usd: 0, wholesale_price_khr: 0, discount_enabled: 0, discount_type: 'percent', discount_percent: 0, discount_amount_usd: 0, discount_amount_khr: 0 }
  const unlocked = (pricing) => ({ quantity: 2, unitCostUsd: 3.5, unlockPricing: true, pricing: { ...STORED, ...pricing } })
  const NO_PRICE = { id: 4, username: 'nop', name: 'NoPrice', permissions: JSON.stringify({ inventory: true, products: true, 'products:price': false, product_cost_edit: true }) }
  const EDITOR = { id: 5, username: 'ed', name: 'Editor', permissions: JSON.stringify({ inventory: true, products: true, product_cost_edit: true }) }
  const changes = [
    ['selling price USD', { selling_price_usd: 7 }], ['selling price KHR', { selling_price_khr: 28000 }],
    ['wholesale price USD', { wholesale_price_usd: 4 }], ['wholesale price KHR', { wholesale_price_khr: 16000 }],
    ['discount on', { discount_enabled: true }], ['discount type', { discount_type: 'fixed' }], ['discount percent', { discount_percent: 90 }],
    ['discount USD', { discount_amount_usd: 2 }], ['discount KHR', { discount_amount_khr: 8000 }],
    ['the 90 percent cut', { discount_enabled: true, discount_type: 'percent', discount_percent: 90 }],
  ]
  // One database for every refusal (a refusal writes nothing, which is asserted each time), one for the allowed cases: migrating a
  // fresh schema per case made this file take minutes.
  const refusalDb = freshDb()
  for (const [who, user] of [['stock clerk with no Products grant', STOCK_CLERK], ['Products edit with the price action off', NO_PRICE]]) {
    for (const [label, change] of changes) {
      const db = refusalDb
      auditCalls = []
      const { status, json } = await callAs(inventoryMod.runAdjustAction, db, user, { client_request_id: 'fixture_unlock_' + (++adjustProbeSeq) + '_abcdefgh', productId: 1, branchId: 1, type: 'add', reason: 'New arrival', supplierName: 'Bong Long', paymentStatus: 'paid', ...unlocked(change) })
      assert.equal(status, 403, who + ' / ' + label + ': ' + JSON.stringify(json))
      assert.equal(json.code, 'price_edit_required', who + ' / ' + label)
      assert.equal(stock(db), 0, who + ' / ' + label + ': no stock moved')
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products').get().n, 1, who + ' / ' + label + ': no sibling row created')
      assert.deepEqual(price(db), { selling_price_usd: 5, selling_price_khr: 0 }, who + ' / ' + label + ': price unchanged')
    }
  }
  // The same requests are allowed for the roles that hold the price action, and an unchanged prefill needs nothing beyond inventory.
  const allowedDb = freshDb()
  let received = 0
  for (const [who, user, change] of [
    ['stock clerk, unchanged prefill', STOCK_CLERK, {}], ['no-price role, unchanged prefill', NO_PRICE, {}],
    ['stock clerk, cost only', STOCK_CLERK, { cost_usd: 4 }], ['no-price role, same price in another spelling', NO_PRICE, { selling_price_usd: '5.00', discount_enabled: 0, discount_type: 'PERCENT' }],
    // Last: these change the stored price and discount the cases above compare against.
    ['admin', ADMIN, { selling_price_usd: 7 }], ['admin', ADMIN, { discount_enabled: true, discount_percent: 10 }],
    ['Products edit with the default price action', EDITOR, { wholesale_price_usd: 4 }], ['Products edit with the default price action', EDITOR, { discount_enabled: true, discount_percent: 10 }],
  ]) {
    const db = allowedDb
    const { status, json } = await callAs(inventoryMod.runAdjustAction, db, user, { client_request_id: 'fixture_unlock_' + (++adjustProbeSeq) + '_abcdefgh', productId: 1, branchId: 1, type: 'add', reason: 'New arrival', supplierName: 'Bong Long', paymentStatus: 'paid', ...unlocked(change) })
    assert.equal(status, 200, who + ' ' + JSON.stringify(change) + ': ' + JSON.stringify(json))
    received += 2
    assert.equal(db.prepare('SELECT COALESCE(SUM(quantity),0) AS n FROM branch_stock').get().n, received, who + ': the receipt landed')
  }
  console.log('PASS the unlocked pricing block needs the price action for a changed price or discount, and nothing extra when unchanged')
}

run().then(wholesale).then(unlockedPricing).catch((error) => { console.error(error); process.exit(1) })
