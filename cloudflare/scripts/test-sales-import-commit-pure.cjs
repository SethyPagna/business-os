const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('node:assert/strict')
const Database = require('better-sqlite3')
const { loadAll } = require('./harness/load_migrations.cjs')

function compileLib(name, localRequire) {
  const sourcePath = path.join(__dirname, '..', 'src', 'lib', `${name}.ts`)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const moduleObj = { exports: {} }
  new Function('exports', 'require', 'module', output)(moduleObj.exports, withProductStockGuard(localRequire), moduleObj)
  return moduleObj.exports
}

function compileSubject() {
  let actorSnapshot
  let saleCreationSnapshot
  let anonymousCustomer
  let moneyPrecision
  let saleMoneyPrecision
  const localRequire = (request) => {
    if (request === './db') return {}
    if (request === './loyaltyEligibility') return compileLib('loyaltyEligibility',localRequire)
    if (request === './saleStatusResolution') return compileLib('saleStatusResolution', localRequire)
    // The riel cash rule asks which method is cash (owner, 27 Oct 2026): the real registry, a pure module.
    if (request === './paymentMethodRegistry') return compileLib('paymentMethodRegistry', localRequire)
    if (request === './financialPrecision') return compileLib('financialPrecision', localRequire)
    if (request === './branchRoles') return compileLib('branchRoles', localRequire)
    if (request === './branchRoleGuards') return compileLib('branchRoleGuards', localRequire)
    // CUTOVER-LR: the coded redirect refusal and the in-batch redirect predicate come from the kernel.
    if (request === './branchEffect') return compileLib('branchEffect', localRequire)
    if (request === './sqlBinding') return compileLib('sqlBinding', localRequire)
    // The REAL receipt-number module, not a stub: an imported sale's receipt
    // id and its legacy-label routing are exactly what this test checks.
    if (request === './receiptNumber') return compileLib('receiptNumber', localRequire)
    if (request === './actorSnapshot') {
      actorSnapshot ||= compileLib('actorSnapshot', localRequire)
      return actorSnapshot
    }
    if (request === './moneyPrecision') {
      moneyPrecision ||= compileLib('moneyPrecision', localRequire)
      return moneyPrecision
    }
    if (request === './saleMoneyPrecision') {
      saleMoneyPrecision ||= compileLib('saleMoneyPrecision', localRequire)
      return saleMoneyPrecision
    }
    if (request === './saleCreationSnapshot') {
      saleCreationSnapshot ||= compileLib('saleCreationSnapshot', localRequire)
      return saleCreationSnapshot
    }
    if (request === './anonymousCustomer') {
      anonymousCustomer ||= compileLib('anonymousCustomer', localRequire)
      return anonymousCustomer
    }
    if (request === './salesImportPresent' || request === './importNumbers') return compileLib(request.slice(2), localRequire)
    if (request === './stockTransaction') return require('../src/lib/stockTransaction.ts')
    return require(request)
  }
  return compileLib('salesImportCommit', localRequire)
}

function filterParams(sql, params = {}) {
  // The uniqueness probe in receiptNumber.ts binds positionally (`?`), the
  // commit statements bind by @name. Pass an array straight through.
  if (Array.isArray(params)) return params
  const filtered = {}
  for (const match of sql.matchAll(/@(\w+)/g)) filtered[match[1]] = params[match[1]] ?? null
  return filtered
}

function setup() {
  const sqlite = new Database(':memory:')
  for (const migration of loadAll()) sqlite.exec(migration)
  assert.throws(() => sqlite.prepare("INSERT INTO products(name) VALUES('unadmitted guard control')").run(), /stock_transaction_required/)
  sqlite.prepare(`INSERT INTO branches (id, name, is_active) VALUES (1, 'Shop', 1)`).run()
  sqlite.prepare(`INSERT INTO branches (id, name, is_active) VALUES (2, 'Warehouse', 1)`).run()
  seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO products (id, name, sku, stock_quantity, cost_price_usd) VALUES (10, 'Widget', 'SKU-1', 5, 3)`).run())
  seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (10, 1, 5)`).run())
  seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO product_batches (id, variant_product_id, batch_key, lot_code, is_active, batch_number) VALUES (20, 10, 'lot-a', 'LOT-A', 1, 1)`).run())
  seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (20, 1, 5)`).run())

  let beforeBatch = null
  const db = {
    prepare(sql) {
      return {
        get(params) { return Promise.resolve(sqlite.prepare(sql).get(filterParams(sql, params))) },
        // J7: the receipt mint reads its ten candidates with one `.all([json])` (positional param).
        all(params) { return Promise.resolve(sqlite.prepare(sql).all(...(Array.isArray(params) ? params : [filterParams(sql, params)]))) },
      }
    },
    batchOnce(statements) { return this.batch(statements) },
    batch(statements) {
      if (beforeBatch) {
        const hook = beforeBatch
        beforeBatch = null
        hook()
      }
      const run = sqlite.transaction(() => statements.map(({ sql, params }) => sqlite.prepare(sql).run(filterParams(sql, params))))
      return Promise.resolve(run())
    },
  }
  return { sqlite, db, setBeforeBatch(hook) { beforeBatch = hook } }
}

function saleData(overrides = {}) {
  return {
    receipt_number: 'R-100', cashier_id: null, cashier_name: 'Admin', branch_id: 1, branch_name: 'stale imported name',
    customer_id: null, customer_name: 'Dara', customer_phone: '012345678', customer_address: null,
    payment_method: 'Cash', payment_currency: 'USD', exchange_rate: 4100, notes: null,
    subtotal_usd: 10, subtotal_khr: 41000, discount_usd: 0, discount_khr: 0, tax_usd: 0, tax_khr: 0,
    total_usd: 10, total_khr: 41000, amount_paid_usd: 10, amount_paid_khr: 0, change_usd: 0, change_khr: 0,
    membership_discount_usd: 0, membership_discount_khr: 0, membership_points_redeemed: 0,
    is_delivery: 0, delivery_contact_id: null, delivery_contact_name: null, delivery_contact_phone: null,
    delivery_contact_address: null, delivery_fee_usd: 0, delivery_fee_khr: 0, delivery_fee_paid_by: 'customer',
    sale_status: 'completed', created_at: '2026-08-28T07:30:00.000Z',
    items: [{
      product_id: 10, product_name: 'Widget', sku: 'SKU-1', quantity: 2,
      applied_price_usd: 5, applied_price_khr: 20500, total_usd: 10, total_khr: 41000,
      cost_price_usd: 3, cost_price_khr: 12300, base_price_usd: 5, base_price_khr: 20500,
      product_discount_type: null, product_discount_label: null, product_discount_usd: 0, product_discount_khr: 0,
      manual_discount_type: null, manual_discount_value: 0, manual_discount_usd: 0, manual_discount_khr: 0,
      branch_id: 1, batch_id: 20, batch_label: 'LOT-A', batch_expiry_date: null, returned_quantity: 0,
    }],
    ...overrides,
  }
}

function customerMatch(overrides = {}) {
  return {
    customer_match_basis: 'name',
    customer_match_key: 'historical member',
    customer_match_name_snapshot: 'Historical Member',
    customer_match_phone_snapshot: null,
    customer_match_phone_normalized_snapshot: null,
    ...overrides,
  }
}

;(async () => {
  const subject = compileSubject()
  const actor = { id: 41, username: 'current-importer', name: 'Ignored Full Name' }

  // An old sale keeps the price of its file. Years of ended promotions beside an open one change nothing, and the import does not even read them.
  const stored = async (rules) => {
    const shop = setup(), read = []
    for (let index = 0; index < rules; index += 1) shop.sqlite.prepare("INSERT INTO promotion_rules (title, rule_type, percent_off, scope_type, product_ids, ends_at, is_active) VALUES (?, 'percent_off', 50, 'products', '[10]', ?, 1)").run(`Rule ${index}`, index ? '2026-01-31' : null)
    const { prepare, batch } = shop.db
    shop.db.prepare = (sql) => { read.push(sql); return prepare.call(shop.db, sql) }
    shop.db.batch = (statements) => { read.push(...statements.map(({ sql }) => sql)); return batch.call(shop.db, statements) }
    await subject.applyHistoricalSaleImport(shop.db, { jobId: 'job-rules', rowNumber: 2, data: saleData(), nowIso: '2026-08-28T08:00:00.000Z', actor })
    assert.ok(read.length > 3 && !read.some((sql) => /promotion_rules/.test(sql)))
    return shop.sqlite.prepare('SELECT quantity, applied_price_usd, total_usd, product_discount_usd FROM sale_items').all()
  }
  const priced = await stored(151)
  assert.deepEqual(priced, await stored(0))
  assert.equal(priced[0].total_usd, 10)

  // Existing concurrent-looking row proves line linkage uses the import's
  // deterministic key, never "latest id" ordering.
  const normal = setup()
  normal.sqlite.prepare(`INSERT INTO sales (receipt_number, client_request_id) VALUES ('OTHER', 'other-request')`).run()
  const input = { jobId: 'job-1', rowNumber: 2, data: saleData(), nowIso: '2026-08-28T08:00:00.000Z', actor }
  const first = await subject.applyHistoricalSaleImport(normal.db, input)
  const retry = await subject.applyHistoricalSaleImport(normal.db, input)
  assert.equal(first.alreadyApplied, false)
  assert.equal(retry.alreadyApplied, true)
  // The CSV's own label 'R-100' is not a business receipt id, so it is kept
  // as the source key in legacy_receipt_number while the sale gets a real
  // receipt minted from ITS OWN moment: 2026-08-28T07:30:00Z = 14:30:00 in
  // Phnom Penh. This is what stops a sales import re-introducing the old
  // system's `NNNNNN@YYYY-MM-DD` shape (migration 0107).
  assert.deepEqual(
    normal.sqlite.prepare(`SELECT receipt_number, legacy_receipt_number FROM sales WHERE client_request_id = 'sales-import:job-1:2'`).all(),
    [{ receipt_number: '20260828-143000', legacy_receipt_number: 'R-100' }],
  )
  const creation = JSON.parse(normal.sqlite.prepare(`SELECT creation_snapshot_json FROM sales WHERE client_request_id = 'sales-import:job-1:2'`).get().creation_snapshot_json)
  assert.equal(creation.version, 1)
  assert.equal(creation.origin, 'sales_import')
  assert.deepEqual(creation.actor, { id: 41, username: 'current-importer' })
  assert.deepEqual(creation.cashier, { id: null, username: 'Admin' })
  assert.deepEqual(creation.products, [{
    product_id: 10, product: 'Widget', sku: 'SKU-1', quantity: 2, unit_price_usd: 5, line_total_usd: 10,
  }])
  assert.equal(creation.sale_at, '2026-08-28T07:30:00.000Z')
  assert.equal(creation.recorded_at, input.nowIso)
  assert.deepEqual(creation.customer, { id: null, name: 'Dara' }, 'a name-only imported sale is not rewritten as General')
  assert.equal(creation.membership, null, 'a name-only imported sale has no linked membership')

  const member = setup()
  member.sqlite.prepare("INSERT INTO customers(id,name,membership_number,is_anonymous) VALUES(5,'Historical Member','HIST-5',0)").run()
  await subject.applyHistoricalSaleImport(member.db, {
    ...input,
    rowNumber: 3,
    data: saleData({
      customer_id: 5,
      customer_name: 'Historical Member',
      membership_number: 'HIST-5',
      membership_discount_usd: 1,
      membership_points_redeemed: 20,
      ...customerMatch(),
    }),
  })
  const memberCreation = JSON.parse(member.sqlite.prepare(`SELECT creation_snapshot_json FROM sales WHERE client_request_id = 'sales-import:job-1:3'`).get().creation_snapshot_json)
  assert.deepEqual(memberCreation.customer, { id: 5, name: 'Historical Member' })
  assert.deepEqual(memberCreation.membership, { number: 'HIST-5', discount_usd: 1, discount_khr: 0, points_redeemed: 20 })

  const anonymous = setup()
  anonymous.sqlite.prepare("INSERT INTO customers(id,name,membership_number,is_anonymous) VALUES(5,'General','LEGACY-GENERAL',1)").run()
  await subject.applyHistoricalSaleImport(anonymous.db, {
    ...input,
    rowNumber: 4,
    data: saleData({
      customer_id: 5,
      customer_name: 'General',
      customer_phone: '',
      membership_number: 'LEGACY-GENERAL',
      membership_discount_usd: 2,
      membership_points_redeemed: 50,
    }),
  })
  const anonymousSale = anonymous.sqlite.prepare("SELECT customer_id,customer_name,customer_phone,membership_discount_usd,membership_points_redeemed,creation_snapshot_json FROM sales WHERE client_request_id='sales-import:job-1:4'").get()
  assert.deepEqual({
    customer_id: anonymousSale.customer_id,
    customer_name: anonymousSale.customer_name,
    customer_phone: anonymousSale.customer_phone,
    membership_discount_usd: anonymousSale.membership_discount_usd,
    membership_points_redeemed: anonymousSale.membership_points_redeemed,
  }, { customer_id: null, customer_name: null, customer_phone: null, membership_discount_usd: 0, membership_points_redeemed: 0 })
  assert.equal(JSON.parse(anonymousSale.creation_snapshot_json).customer, null)
  assert.equal(JSON.parse(anonymousSale.creation_snapshot_json).membership, null)

  const markerRace = setup()
  markerRace.sqlite.prepare("INSERT INTO customers(id,name,is_anonymous) VALUES(5,'Historical Member',0)").run()
  markerRace.setBeforeBatch(() => markerRace.sqlite.prepare('UPDATE customers SET is_anonymous=1 WHERE id=5').run())
  await assert.rejects(
    () => subject.applyHistoricalSaleImport(markerRace.db, { ...input, rowNumber: 5, data: saleData({ customer_id: 5, customer_name: 'Historical Member', ...customerMatch() }), nowIso: input.nowIso, actor }),
    /did not commit/,
  )
  assert.equal(markerRace.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0)
  assert.equal(markerRace.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0)

  const identityRace = setup()
  identityRace.sqlite.prepare("INSERT INTO customers(id,name,phone,phone_normalized,is_anonymous) VALUES(5,'Historical Member','012345678','012345678',0)").run()
  identityRace.setBeforeBatch(() => identityRace.sqlite.prepare("UPDATE customers SET name='Changed after review',phone='099999999',phone_normalized='099999999' WHERE id=5").run())
  await assert.rejects(
    () => subject.applyHistoricalSaleImport(identityRace.db, {
      ...input,
      rowNumber: 6,
      data: saleData({
        customer_id: 5,
        customer_name: 'Historical Member',
        customer_phone: '012345678',
        ...customerMatch({
          customer_match_basis: 'phone',
          customer_match_key: '012345678',
          customer_match_phone_snapshot: '012345678',
          customer_match_phone_normalized_snapshot: '012345678',
        }),
      }),
    }),
    /did not commit/,
  )
  assert.equal(identityRace.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0)
  assert.equal(identityRace.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0)

  const duplicatePhoneRace = setup()
  duplicatePhoneRace.sqlite.prepare("INSERT INTO customers(id,name,phone,phone_normalized,is_anonymous) VALUES(5,'Historical Member','012345678','012345678',0)").run()
  duplicatePhoneRace.setBeforeBatch(() => duplicatePhoneRace.sqlite.prepare("INSERT INTO customers(id,name,phone,phone_normalized,is_anonymous) VALUES(6,'Concurrent duplicate','012-345-678',NULL,0)").run())
  await assert.rejects(
    () => subject.applyHistoricalSaleImport(duplicatePhoneRace.db, {
      ...input,
      rowNumber: 7,
      data: saleData({
        customer_id: 5,
        customer_name: 'Historical Member',
        customer_phone: '012345678',
        ...customerMatch({
          customer_match_basis: 'phone',
          customer_match_key: '012345678',
          customer_match_phone_snapshot: '012345678',
          customer_match_phone_normalized_snapshot: '012345678',
        }),
      }),
    }),
    /did not commit/,
  )
  assert.equal(duplicatePhoneRace.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0)
  assert.equal(duplicatePhoneRace.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0)
  assert.equal(normal.sqlite.prepare(`SELECT COUNT(*) n FROM sale_items`).get().n, 1)
  assert.equal(normal.sqlite.prepare(`SELECT s.receipt_number FROM sale_items si JOIN sales s ON s.id = si.sale_id`).get().receipt_number, '20260828-143000')
  assert.equal(normal.sqlite.prepare(`SELECT stock_quantity FROM products WHERE id = 10`).get().stock_quantity, 5, 'ordinary history import never deducts current stock')
  assert.equal(normal.sqlite.prepare(`SELECT status FROM import_sales_commits`).get().status, 'applied')
  assert.deepEqual(
    normal.sqlite.prepare(`SELECT branch_id, branch_name, json_extract(items, '$[0].branch_id') item_branch_id FROM sales WHERE client_request_id = 'sales-import:job-1:2'`).get(),
    { branch_id: 1, branch_name: 'Shop', item_branch_id: 1 },
  )

  for (const [index, data] of [
    saleData({ branch_id: 2, branch_name: 'Shop', items: [{ ...saleData().items[0], branch_id: 2 }] }),
    saleData({ branch_id: 999, branch_name: 'Shop', items: [{ ...saleData().items[0], branch_id: 999 }] }),
    saleData({ items: [{ ...saleData().items[0], branch_id: 2 }] }),
    saleData({ branch_id: null, items: [{ ...saleData().items[0], branch_id: null }] }),
  ].entries()) {
    const rejected = setup()
    await assert.rejects(
      () => subject.applyHistoricalSaleImport(rejected.db, { jobId: `job-rejected-${index}`, rowNumber: 3, data, nowIso: input.nowIso, actor }),
      /Sales can only be recorded at a selling branch/,
    )
    assert.equal(rejected.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0)
    assert.equal(rejected.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0)
  }

  const duplicateShop = setup()
  duplicateShop.sqlite.prepare(`INSERT INTO branches (id, name, is_active) VALUES (3, ' shop ', 1)`).run()
  await assert.rejects(
    () => subject.applyHistoricalSaleImport(duplicateShop.db, { jobId: 'job-duplicate-shop', rowNumber: 3, data: saleData(), nowIso: input.nowIso, actor }),
    /Sales can only be recorded at a selling branch/,
  )
  assert.equal(duplicateShop.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0)
  assert.equal(duplicateShop.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0)

  // The classifier's batch match is only a preview. The atomic writer must
  // reject direct/stale calls when the batch is for another product,
  // inactive, renamed, or not allocated at the sale's Shop.
  for (const [index, mutate, data = saleData()] of [
    [0, (sqlite) => {
      seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO products (id, name, sku, stock_quantity) VALUES (11, 'Other', 'SKU-2', 0)`).run())
    }, saleData({ items: [{ ...saleData().items[0], product_id: 11, product_name: 'Other', sku: 'SKU-2' }] })],
    [1, (sqlite) => {
      // 0154 permits deactivation only after the lot is empty. This remains an
      // invalid selected lot without manufacturing inactive-positive state.
      seedStockFixture(sqlite, () => sqlite.prepare(`UPDATE branch_batch_stock SET quantity = 0 WHERE batch_id = 20 AND branch_id = 1`).run())
      seedStockFixture(sqlite, () => sqlite.prepare(`UPDATE product_batches SET is_active = 0 WHERE id = 20`).run())
    }],
    [2, (sqlite) => seedStockFixture(sqlite, () => sqlite.prepare(`UPDATE product_batches SET lot_code = 'LOT-RENAMED' WHERE id = 20`).run())],
    [3, (sqlite) => seedStockFixture(sqlite, () => sqlite.prepare(`DELETE FROM branch_batch_stock WHERE batch_id = 20 AND branch_id = 1`).run())],
    [4, (sqlite) => {
      seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO product_batches (id, variant_product_id, batch_key, lot_code, is_active, batch_number) VALUES (21, 10, 'lot-a-duplicate', ' lot-a ', 1, 2)`).run())
      seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (21, 1, 1)`).run())
    }],
  ]) {
    const invalidBatch = setup()
    mutate(invalidBatch.sqlite)
    await assert.rejects(
      () => subject.applyHistoricalSaleImport(invalidBatch.db, { jobId: `job-invalid-batch-${index}`, rowNumber: 4, data, nowIso: input.nowIso, actor }),
      /received[ -]date/,
    )
    assert.equal(invalidBatch.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0)
    assert.equal(invalidBatch.sqlite.prepare('SELECT COUNT(*) n FROM sale_items').get().n, 0)
    assert.equal(invalidBatch.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0)
  }

  // Interpose a catalog mutation after the writer's authoritative pre-read
  // but immediately before D1Database.batch. The in-batch reference guard
  // must make the entire transaction a no-op, including its commit marker.
  const racedBatch = setup()
  racedBatch.setBeforeBatch(() => {
    // Model a valid current-schema race: another writer empties the lot, then
    // deactivates it between the authoritative pre-read and atomic commit.
    seedStockFixture(racedBatch.sqlite, () => racedBatch.sqlite.prepare(`UPDATE branch_batch_stock SET quantity = 0 WHERE batch_id = 20 AND branch_id = 1`).run())
    seedStockFixture(racedBatch.sqlite, () => racedBatch.sqlite.prepare(`UPDATE product_batches SET is_active = 0 WHERE id = 20`).run())
  })
  const racedReturn = saleData({ sale_status: 'partial_return', items: [{ ...saleData().items[0], returned_quantity: 1 }] })
  await assert.rejects(
    () => subject.applyHistoricalSaleImport(racedBatch.db, { jobId: 'job-raced-batch', rowNumber: 5, data: racedReturn, nowIso: input.nowIso, actor }),
    /changed before the atomic write/,
  )
  assert.equal(racedBatch.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0)
  assert.equal(racedBatch.sqlite.prepare('SELECT COUNT(*) n FROM sale_items').get().n, 0)
  assert.equal(racedBatch.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0)
  assert.equal(racedBatch.sqlite.prepare('SELECT stock_quantity FROM products WHERE id = 10').get().stock_quantity, 5)
  assert.equal(racedBatch.sqlite.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = 20 AND branch_id = 1').get().quantity, 0, 'the external empty-lot race remains, but the rejected import writes nothing')
  assert.equal(racedBatch.sqlite.prepare('SELECT is_active FROM product_batches WHERE id = 20').get().is_active, 0)

  const racedDuplicateBatch = setup()
  racedDuplicateBatch.setBeforeBatch(() => {
    seedStockFixture(racedDuplicateBatch.sqlite, () => racedDuplicateBatch.sqlite.prepare(`INSERT INTO product_batches (id, variant_product_id, batch_key, lot_code, is_active, batch_number) VALUES (21, 10, 'lot-a-duplicate', ' lot-a ', 1, 2)`).run())
    seedStockFixture(racedDuplicateBatch.sqlite, () => racedDuplicateBatch.sqlite.prepare(`INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (21, 1, 1)`).run())
  })
  await assert.rejects(
    () => subject.applyHistoricalSaleImport(racedDuplicateBatch.db, { jobId: 'job-raced-batch-duplicate', rowNumber: 5, data: saleData(), nowIso: input.nowIso, actor }),
    /changed before the atomic write/,
  )
  assert.equal(racedDuplicateBatch.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0)
  assert.equal(racedDuplicateBatch.sqlite.prepare('SELECT COUNT(*) n FROM sale_items').get().n, 0)
  assert.equal(racedDuplicateBatch.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0)

  // The selected Shop and the uniqueness of the active Shop identity are
  // equally authoritative at commit time. Exercise both batch-bearing and
  // batch-free receipts so this guard cannot accidentally depend on lot rows.
  const noBatchSale = saleData({ items: [{ ...saleData().items[0], batch_id: null, batch_label: null }] })
  for (const [label, mutate, data] of [
    ['deactivated', (sqlite) => sqlite.prepare(`UPDATE branches SET is_active = 0 WHERE id = 1`).run(), saleData()],
    ['renamed', (sqlite) => sqlite.prepare(`UPDATE branches SET name = 'Former Shop' WHERE id = 1`).run(), noBatchSale],
    ['deleted', (sqlite) => sqlite.prepare(`DELETE FROM branches WHERE id = 1`).run(), noBatchSale],
    ['duplicated', (sqlite) => sqlite.prepare(`INSERT INTO branches (id, name, is_active) VALUES (3, ' shop ', 1)`).run(), noBatchSale],
  ]) {
    const racedBranch = setup()
    racedBranch.setBeforeBatch(() => mutate(racedBranch.sqlite))
    await assert.rejects(
      () => subject.applyHistoricalSaleImport(racedBranch.db, {
        jobId: `job-raced-branch-${label}`,
        rowNumber: 6,
        data,
        nowIso: input.nowIso,
        actor,
      }),
      /Shop branch or received-date reference changed before the atomic write/,
    )
    assert.equal(racedBranch.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0, `${label}: sale must not persist`)
    assert.equal(racedBranch.sqlite.prepare('SELECT COUNT(*) n FROM sale_items').get().n, 0, `${label}: items must not persist`)
    assert.equal(racedBranch.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0, `${label}: marker must not persist`)
    assert.equal(racedBranch.sqlite.prepare('SELECT stock_quantity FROM products WHERE id = 10').get().stock_quantity, 5, `${label}: stock must not change`)
  }

  // DRIVER-DELETE-GUARD: the delivery person the row matched at preview must still exist inside the commit batch. A delete in the window
  // refuses the row with a clear reason and writes nothing; with the driver present the sale carries the id (control).
  const deliveryRow = () => saleData({ is_delivery: 1, delivery_contact_id: 77, delivery_contact_name: 'Driver 77' })
  const driverOk = setup()
  driverOk.sqlite.prepare("INSERT INTO delivery_contacts (id, name) VALUES (77, 'Driver 77')").run()
  await subject.applyHistoricalSaleImport(driverOk.db, { jobId: 'job-driver-ok', rowNumber: 9, data: deliveryRow(), nowIso: input.nowIso, actor })
  assert.equal(driverOk.sqlite.prepare('SELECT delivery_contact_id d FROM sales').get().d, 77, 'control: the matched driver id is written')
  const driverRace = setup()
  driverRace.sqlite.prepare("INSERT INTO delivery_contacts (id, name) VALUES (77, 'Driver 77')").run()
  driverRace.setBeforeBatch(() => driverRace.sqlite.prepare('DELETE FROM delivery_contacts WHERE id = 77').run())
  await assert.rejects(
    () => subject.applyHistoricalSaleImport(driverRace.db, { jobId: 'job-driver-race', rowNumber: 9, data: deliveryRow(), nowIso: input.nowIso, actor }),
    /Sale on row 9 names a delivery person who no longer exists; nothing was written for this row/,
  )
  assert.equal(driverRace.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0, 'driver race: no sale written')
  assert.equal(driverRace.sqlite.prepare('SELECT COUNT(*) n FROM sale_items').get().n, 0, 'driver race: no items written')
  assert.equal(driverRace.sqlite.prepare('SELECT COUNT(*) n FROM import_sales_commits').get().n, 0, 'driver race: no marker written')

  const returned = setup()
  const returnedData = saleData({ sale_status: 'partial_return', items: [{ ...saleData().items[0], returned_quantity: 1 }] })
  const returnedInput = { jobId: 'job-return', rowNumber: 8, data: returnedData, nowIso: '2026-08-28T08:00:00.000Z', actor }
  await subject.applyHistoricalSaleImport(returned.db, returnedInput)
  await subject.applyHistoricalSaleImport(returned.db, returnedInput)
  assert.equal(returned.sqlite.prepare(`SELECT stock_quantity FROM products WHERE id = 10`).get().stock_quantity, 6)
  assert.equal(returned.sqlite.prepare(`SELECT quantity FROM branch_stock WHERE product_id = 10 AND branch_id = 1`).get().quantity, 6)
  assert.equal(returned.sqlite.prepare(`SELECT quantity FROM branch_batch_stock WHERE batch_id = 20 AND branch_id = 1`).get().quantity, 6)
  assert.equal(returned.sqlite.prepare(`SELECT COUNT(*) n FROM inventory_movements WHERE movement_type = 'return'`).get().n, 1)

  // Any failure in the last write rolls back header, items, stock, movement,
  // and ledger together; this is the atomicity property the old path lacked.
  const failed = setup()
  failed.sqlite.exec(`CREATE TRIGGER reject_import_movement BEFORE INSERT ON inventory_movements BEGIN SELECT RAISE(ABORT, 'forced movement failure'); END;`)
  await assert.rejects(() => subject.applyHistoricalSaleImport(failed.db, returnedInput), /forced movement failure/)
  assert.equal(failed.sqlite.prepare(`SELECT COUNT(*) n FROM sales`).get().n, 0)
  assert.equal(failed.sqlite.prepare(`SELECT COUNT(*) n FROM sale_items`).get().n, 0)
  assert.equal(failed.sqlite.prepare(`SELECT stock_quantity FROM products WHERE id = 10`).get().stock_quantity, 5)
  assert.equal(failed.sqlite.prepare(`SELECT COUNT(*) n FROM import_sales_commits`).get().n, 0)

  // ---- CUTOVER-LC G-G: the selling branch is a ROLE; after the consolidation its name is "LC Store" -------
  const consolidated = (after) => {
    const world = setup()
    world.sqlite.prepare(`UPDATE branches SET name = 'LC Store', role = 'shop' WHERE id = 1`).run()
    world.sqlite.prepare(`UPDATE branches SET name = 'Old Shop', role = 'shop', is_active = 0, successor_branch_id = 1 WHERE id = 2`).run()
    if (after) after(world)
    return world
  }
  const lcStore = consolidated()
  const lcApplied = await subject.applyHistoricalSaleImport(lcStore.db, { jobId: 'job-lc-store', rowNumber: 2, data: saleData(), nowIso: input.nowIso, actor })
  assert.equal(lcApplied.alreadyApplied, false, 'a sale at the renamed selling branch imports (the old name test refused it)')
  assert.deepEqual(lcStore.sqlite.prepare(`SELECT branch_id, branch_name FROM sales WHERE client_request_id = 'sales-import:job-lc-store:2'`).get(), { branch_id: 1, branch_name: 'LC Store' })
  assert.equal(lcStore.sqlite.prepare(`SELECT COUNT(*) n FROM import_sales_commits`).get().n, 1)
  const retiredShopSale = saleData({ branch_id: 2, items: [{ ...saleData().items[0], branch_id: 2, batch_id: null, batch_label: null }] })
  const stockRoom = consolidated((world) => world.sqlite.prepare(`UPDATE branches SET name = 'Stock room', role = 'warehouse', is_active = 1, successor_branch_id = NULL WHERE id = 2`).run())
  // CUTOVER-LR pin change: a receipt that still names the DISABLED Old Shop is refused with the coded redirect
  // (branch_redirect_required -- the import never records a sale there nor moves it unconfirmed); a warehouse-role
  // branch keeps the role refusal.
  for (const [label, world, data, refusal] of [
    ['retired Old Shop', consolidated(), retiredShopSale, /addressed to a disabled branch/],
    ['warehouse-role branch with a free name', stockRoom, retiredShopSale, /Sales can only be recorded at a selling branch/],
  ]) {
    await assert.rejects(
      () => subject.applyHistoricalSaleImport(world.db, { jobId: 'job-cut-reject', rowNumber: 3, data, nowIso: input.nowIso, actor }),
      refusal, label,
    )
    assert.equal(world.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0, label)
  }
  // Between preview and commit: a second active selling branch appears (refused inside the batch), or the
  // selling branch is merely renamed (still the same role, so the commit stands).
  for (const [label, mutate, expectRejected] of [
    ['a second active role-shop branch', (sqlite) => sqlite.prepare(`INSERT INTO branches (id, name, is_active, role) VALUES (3, 'Pop-up', 1, 'shop')`).run(), true],
    ['the selling branch renamed again', (sqlite) => sqlite.prepare(`UPDATE branches SET name = 'Leang Cosmetics Store' WHERE id = 1`).run(), false],
  ]) {
    for (const data of [saleData(), noBatchSale]) {
      const world = consolidated()
      world.setBeforeBatch(() => mutate(world.sqlite))
      const attempt = subject.applyHistoricalSaleImport(world.db, { jobId: 'job-cut-race', rowNumber: 4, data, nowIso: input.nowIso, actor })
      if (expectRejected) {
        await assert.rejects(() => attempt, /Shop branch or received-date reference changed before the atomic write/, label)
        assert.equal(world.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 0, label + ': nothing persists')
      } else {
        await attempt
        assert.equal(world.sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n, 1, label + ': a rename is not an identity change')
      }
    }
  }

  for(const value of [undefined,'garbage','false','true']){
    const world=setup()
    world.sqlite.prepare("DELETE FROM settings WHERE key='loyalty_points_enabled'").run()
    if(value!==undefined)world.sqlite.prepare("INSERT INTO settings(key,value) VALUES('loyalty_points_enabled',?)").run(value)
    await subject.applyHistoricalSaleImport(world.db,{...input,accrueLoyalty:true})
    assert.equal(world.sqlite.prepare("SELECT loyalty_accrual FROM sales").get().loyalty_accrual,value==='true'?1:0,'import opt-in obeys current switch '+value)
    world.sqlite.prepare("UPDATE settings SET value='true' WHERE key='loyalty_points_enabled'").run()
    await subject.applyHistoricalSaleImport(world.db,{...input,accrueLoyalty:true})
    assert.equal(world.sqlite.prepare("SELECT loyalty_accrual FROM sales").get().loyalty_accrual,value==='true'?1:0,'retry cannot promote OFF-born import')
  }

  const tooMany = Array.from({ length: subject.MAX_HISTORICAL_SALE_LINES + 1 }, () => ({ ...saleData().items[0] }))
  await assert.rejects(
    () => subject.applyHistoricalSaleImport(setup().db, { ...input, data: saleData({ items: tooMany }) }),
    /-line safety limit/,
  )

  console.log('PASS historical sales import is atomic, retry-idempotent, concurrency-safe, return-safe, and line-bounded')
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
