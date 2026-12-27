const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const Database = require('better-sqlite3')

function compile(file, stubs = {}) {
  const sourcePath = path.join(__dirname, '..', 'src', 'lib', file)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const moduleObj = { exports: {} }
  const localRequire = (request) => Object.prototype.hasOwnProperty.call(stubs, request) ? stubs[request] : require(request)
  new Function('exports', 'require', 'module', output)(moduleObj.exports, withProductStockGuard(localRequire), moduleObj)
  return moduleObj.exports
}

const batchCode = compile('batchCode.ts')
const searchMatch = compile('searchMatch.ts')
const stockReceiptGate = compile('stockReceiptGate.ts')
const branchRoles = compile('branchRoles.ts')
const branchRoleGuards = compile('branchRoleGuards.ts', { './branchRoles': branchRoles })
const actorSnapshot = compile('actorSnapshot.ts')
const moneyPrecision = compile('moneyPrecision.ts')
const saleMoneyPrecision = compile('saleMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const saleCreationSnapshot = compile('saleCreationSnapshot.ts', {
  './actorSnapshot': actorSnapshot,
  './saleMoneyPrecision': saleMoneyPrecision,
})
const subject = compile('stockActionCommit.ts', {
  './loyaltyEligibility': compile('loyaltyEligibility.ts'),
  './productBatches': compile('productBatches.ts', { './receivingBranch': compile('receivingBranch.ts'), './batchCode': batchCode, './businessDateWindow': compile('businessDateWindow.ts'), './moneyPrecision': moneyPrecision, './sqlBinding': compile('sqlBinding.ts') }),
  './moneyPrecision': moneyPrecision,
  './db': {},
  './batchCode': batchCode,
  './searchMatch': searchMatch,
  './stockReceiptGate': stockReceiptGate,
  './branchRoleGuards': branchRoleGuards,
  // CUTOVER-LR: the add/sale writers re-prove a confirmed branch redirect in-batch with the kernel's predicate.
  './branchEffect': compile('branchEffect.ts', { './branchRoles': branchRoles, './sqlBinding': compile('sqlBinding.ts'), './db': {} }),
  './saleCreationSnapshot': saleCreationSnapshot,
  // P10-4: not exercised (this file only drives applyUnifiedStockSale), but
  // the module-level import must still resolve.
  './catalogCostRecompute': { recomputeCatalogCost: async () => null },
})

function setup() {
  const sqlite = new Database(':memory:')
  sqlite.exec(`
    CREATE TABLE system_flags(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    INSERT INTO system_flags(key,value) VALUES('stock_schema_epoch','legacy-separate-pool-v1');
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, stock_quantity REAL DEFAULT 0,
      cost_price_usd REAL DEFAULT 0, updated_at TEXT);
    CREATE TABLE branches (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER DEFAULT 1, role TEXT, canonical_key TEXT,
      successor_branch_id INTEGER, is_default INTEGER DEFAULT 0);
    CREATE TABLE branch_stock (product_id INTEGER, branch_id INTEGER, quantity REAL DEFAULT 0,
      UNIQUE(product_id, branch_id));
    CREATE TABLE product_batches (id INTEGER PRIMARY KEY, variant_product_id INTEGER,
      batch_key TEXT, lot_code TEXT, expiry_date TEXT, received_at TEXT, unit_cost_usd REAL, is_active INTEGER DEFAULT 1);
    CREATE TABLE branch_batch_stock (batch_id INTEGER, branch_id INTEGER, quantity REAL DEFAULT 0,
      updated_at TEXT, UNIQUE(batch_id, branch_id));
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE sales (loyalty_accrual INTEGER DEFAULT 1,id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_number TEXT, client_request_id TEXT UNIQUE,
      cashier_name TEXT, branch_id INTEGER, branch_name TEXT, payment_method TEXT, payment_currency TEXT,
      exchange_rate REAL DEFAULT 4100, subtotal_khr REAL DEFAULT 0, total_khr REAL DEFAULT 0,
      subtotal_usd REAL, total_usd REAL, amount_paid_usd REAL, sale_status TEXT, notes TEXT,
      items TEXT, creation_snapshot_json TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE sale_items (id INTEGER PRIMARY KEY AUTOINCREMENT, sale_id INTEGER, product_id INTEGER,
      applied_price_khr REAL DEFAULT 0, base_price_khr REAL DEFAULT 0, total_khr REAL DEFAULT 0,
      product_name TEXT, quantity REAL, unit TEXT, applied_price_usd REAL, cost_price_usd REAL,
      total_usd REAL, branch_id INTEGER, price_mode TEXT, base_price_usd REAL, batch_id INTEGER,
      batch_label TEXT, batch_expiry_date TEXT);
    CREATE TABLE sale_item_batch_allocations (id INTEGER PRIMARY KEY AUTOINCREMENT, sale_item_id INTEGER,
      batch_id INTEGER, branch_id INTEGER, quantity REAL, lot_code TEXT, expiry_date TEXT);
    CREATE TABLE inventory_movements (id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER,
      product_name TEXT, branch_id INTEGER, branch_name TEXT, movement_type TEXT, quantity REAL,
      unit_cost_usd REAL, unit_cost_khr REAL DEFAULT 0, total_cost_usd REAL, total_cost_khr REAL DEFAULT 0, reason TEXT, reference_id INTEGER, created_at TEXT,
      batch_id INTEGER);
  `)
  sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0056_import_stock_action_commits.sql'), 'utf8'))
  sqlite.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0057_import_stock_action_guards.sql'), 'utf8'))
  sqlite.exec(`
    INSERT INTO branches(id, name) VALUES (1, 'Shop'), (2, 'Warehouse');
    INSERT INTO products(id, name, stock_quantity, cost_price_usd) VALUES (10, 'Serum', 10, 4.25);
    INSERT INTO branch_stock(product_id, branch_id, quantity) VALUES (10, 1, 10);
    INSERT INTO product_batches(id, variant_product_id, batch_key, lot_code, expiry_date, received_at)
      VALUES (101, 10, 'late', 'LATE', '2027-12-31', '2026-01-01'),
             (102, 10, 'early', 'EARLY', '2026-12-31', '2026-01-02'),
             (103, 10, 'no expiry', 'NO EXPIRY', NULL, '2026-01-03');
    INSERT INTO branch_batch_stock(batch_id, branch_id, quantity)
      VALUES (101, 1, 4), (102, 1, 3), (103, 1, 3);
  `)

  const db = {
    prepare(sql) {
      return {
        get(params) { return Promise.resolve(sqlite.prepare(sql).get(params)) },
        all(params) { return Promise.resolve(sqlite.prepare(sql).all(params)) },
        run(params) {
          const info = sqlite.prepare(sql).run(params)
          return Promise.resolve({ changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) })
        },
      }
    },
    batch(statements) {
      const run = sqlite.transaction(() => statements.map(({ sql, params }) => {
        const result = sqlite.prepare(sql).run(params || {})
        return { success: true, results: [], meta: { changes: result.changes, last_row_id: Number(result.lastInsertRowid) } }
      }))
      return Promise.resolve(run())
    },
  }
  return { sqlite, db }
}

const base = {
  jobId: 'job-sale',
  saleGroupKey: 'sale',
  date: '08/27/2026',
  actor: { id: 52, username: 'stock-importer', name: 'Ignored Full Name' },
  recordedAt: '2026-09-07T13:00:00.000Z',
  lines: [
    { rowNumber: 2, productId: 10, productName: 'Serum', branchId: 1, branchName: 'Shop', quantity: 2, sellingPriceUsd: 10 },
    { rowNumber: 3, productId: 10, productName: 'Serum', branchId: 1, branchName: 'Shop', quantity: 4, sellingPriceUsd: 11, costPriceUsd: 5 },
  ],
}

;(async () => {
  const { sqlite, db } = setup()
  const first = await subject.applyUnifiedStockSale(db, base)
  const retry = await subject.applyUnifiedStockSale(db, base)
  assert.strictEqual(first.alreadyApplied, false)
  assert.strictEqual(retry.alreadyApplied, true)
  assert.strictEqual(sqlite.prepare(`SELECT COUNT(*) AS n FROM sales`).get().n, 1, 'one header per sale group')
  assert.strictEqual(sqlite.prepare(`SELECT COUNT(*) AS n FROM sale_items`).get().n, 2)
  assert.strictEqual(sqlite.prepare(`SELECT COUNT(*) AS n FROM inventory_movements`).get().n, 2)
  assert.strictEqual(sqlite.prepare(`SELECT SUM(quantity) AS n FROM inventory_movements`).get().n, -6)
  assert.strictEqual(sqlite.prepare(`SELECT quantity FROM branch_stock WHERE product_id = 10 AND branch_id = 1`).get().quantity, 4)
  assert.strictEqual(sqlite.prepare(`SELECT stock_quantity FROM products WHERE id = 10`).get().stock_quantity, 4)
  assert.deepStrictEqual(sqlite.prepare(`SELECT batch_id, quantity FROM branch_batch_stock ORDER BY batch_id`).all(), [
    { batch_id: 101, quantity: 1 }, { batch_id: 102, quantity: 0 }, { batch_id: 103, quantity: 3 },
  ], 'FIFO consumes earliest expiry first')
  assert.strictEqual(sqlite.prepare(`SELECT SUM(quantity) AS n FROM sale_item_batch_allocations`).get().n, 6)
  assert.strictEqual(sqlite.prepare(`SELECT COUNT(*) AS n FROM import_stock_action_guards`).get().n, 0)
  assert.strictEqual(sqlite.prepare(`SELECT COUNT(*) AS n FROM import_stock_action_commits WHERE status = 'applied'`).get().n, 1)
  const creation = JSON.parse(sqlite.prepare('SELECT creation_snapshot_json FROM sales').get().creation_snapshot_json)
  assert.equal(creation.version, 1)
  assert.equal(creation.origin, 'stock_action_import')
  assert.equal(creation.recorded_at, base.recordedAt)
  assert.equal(creation.sale_at, '2026-08-27')
  assert.deepEqual(creation.actor, { id: 52, username: 'stock-importer' })
  assert.deepEqual(creation.products, [
    { product_id: 10, product: 'Serum', sku: null, quantity: 2, unit_price_usd: 10, line_total_usd: 20 },
    { product_id: 10, product: 'Serum', sku: null, quantity: 4, unit_price_usd: 11, line_total_usd: 44 },
  ])
  assert.equal(creation.total_usd, 64)
  assert.equal(creation.customer, null)
  assert.equal(creation.membership, null)

  // S5 (14 Oct 2026): the sheet's own cost cell is the line's cost. A blank cell is UNKNOWN (NULL) even though the
  // product's catalog cost is 4.25 -- today's catalog price is not what a past sale's goods cost; a typed $0 stays 0.
  assert.deepStrictEqual(sqlite.prepare('SELECT cost_price_usd FROM sale_items ORDER BY id').all().map((row) => row.cost_price_usd), [null, 5],
    'blank sheet cost -> NULL, typed cost kept')
  assert.deepStrictEqual(sqlite.prepare('SELECT unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr FROM inventory_movements ORDER BY id').all().map((row) => ({ ...row })), [
    { unit_cost_usd: null, unit_cost_khr: null, total_cost_usd: null, total_cost_khr: null },
    { unit_cost_usd: 5, unit_cost_khr: null, total_cost_usd: 20, total_cost_khr: null },
  ], 'the sale movements carry the line cost: unknown stays NULL, KHR is stated NULL (never the DEFAULT 0)')
  const freeLine = setup()
  await subject.applyUnifiedStockSale(freeLine.db, { ...base, jobId: 'job-free-line', saleGroupKey: 'free', lines: [{ ...base.lines[0], quantity: 2, costPriceUsd: 0 }] })
  assert.deepStrictEqual(freeLine.sqlite.prepare('SELECT cost_price_usd FROM sale_items').get(), { cost_price_usd: 0 }, 'a typed $0 cost is a recorded $0')
  assert.deepStrictEqual({ ...freeLine.sqlite.prepare('SELECT unit_cost_usd, total_cost_usd FROM inventory_movements').get() }, { unit_cost_usd: 0, total_cost_usd: 0 })

  const explicit = setup()
  await subject.applyUnifiedStockSale(explicit.db, {
    ...base, jobId: 'job-explicit', saleGroupKey: 'sale2',
    lines: [{ ...base.lines[0], quantity: 2, batchLabel: '  NO   EXPIRY ' }],
  })
  assert.strictEqual(explicit.sqlite.prepare(`SELECT quantity FROM branch_batch_stock WHERE batch_id = 103`).get().quantity, 1,
    'an explicit normalized batch label wins over FIFO')
  assert.strictEqual(explicit.sqlite.prepare(`SELECT batch_id FROM sale_item_batch_allocations`).get().batch_id, 103)

  const reserved = setup()
  await subject.applyUnifiedStockSale(reserved.db, {
    ...base, jobId: 'job-reserved', saleGroupKey: 'sale3',
    lines: [
      { ...base.lines[0], quantity: 3 },
      { ...base.lines[1], quantity: 3, batchLabel: 'EARLY' },
    ],
  })
  assert.strictEqual(reserved.sqlite.prepare(`SELECT quantity FROM branch_batch_stock WHERE batch_id = 102`).get().quantity, 0)
  assert.strictEqual(reserved.sqlite.prepare(`SELECT quantity FROM branch_batch_stock WHERE batch_id = 101`).get().quantity, 1,
    'explicit choices reserve stock before unlabelled FIFO lines')

  const oversold = setup()
  oversold.sqlite.prepare(`UPDATE branch_stock SET quantity = 1`).run()
  await assert.rejects(() => subject.applyUnifiedStockSale(oversold.db, base), /guard_value|CHECK constraint/)
  assert.strictEqual(oversold.sqlite.prepare(`SELECT COUNT(*) AS n FROM sales`).get().n, 0)
  assert.strictEqual(oversold.sqlite.prepare(`SELECT COUNT(*) AS n FROM sale_items`).get().n, 0)
  assert.strictEqual(oversold.sqlite.prepare(`SELECT COUNT(*) AS n FROM import_stock_action_commits`).get().n, 0)
  assert.strictEqual(oversold.sqlite.prepare(`SELECT quantity FROM branch_stock`).get().quantity, 1)

  // Received dates sold between the look and the write: the write is refused whole and looks once more. What is left is
  // sold from the other dates, or the row is refused in words when it is not enough.
  const raced = async (lots) => {
    const w = setup()
    const normalBatch = w.db.batch
    let attempts = 0
    w.db.batch = (statements) => {
      attempts += 1
      w.sqlite.prepare(`UPDATE branch_batch_stock SET quantity = 0 WHERE batch_id IN (${lots})`).run()
      return normalBatch(statements)
    }
    const outcome = await subject.applyUnifiedStockSale(w.db, base).then(() => 'sold', (error) => error.message)
    const count = (table) => w.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
    return [outcome, attempts, count('sales'), count('sale_items'), count('import_stock_action_guards'), w.sqlite.prepare('SELECT quantity FROM branch_stock').get().quantity,
      w.sqlite.prepare('SELECT quantity FROM branch_batch_stock ORDER BY batch_id').all().map((row) => row.quantity)]
  }
  assert.deepStrictEqual(await raced('102'), ['sold', 2, 1, 2, 0, 4, [0, 0, 1]])
  assert.deepStrictEqual(await raced('102, 103'), ['Row 3 takes out more than is in stock. This action was not written.', 1, 0, 0, 0, 10, [4, 0, 0]])

  const failed = setup()
  failed.sqlite.exec(`CREATE TRIGGER reject_sale_movement BEFORE INSERT ON inventory_movements BEGIN SELECT RAISE(ABORT, 'forced sale movement failure'); END;`)
  await assert.rejects(() => subject.applyUnifiedStockSale(failed.db, base), /forced sale movement failure/)
  assert.strictEqual(failed.sqlite.prepare(`SELECT COUNT(*) AS n FROM sales`).get().n, 0)
  assert.strictEqual(failed.sqlite.prepare(`SELECT COUNT(*) AS n FROM sale_item_batch_allocations`).get().n, 0)
  assert.strictEqual(failed.sqlite.prepare(`SELECT quantity FROM branch_stock`).get().quantity, 10)
  assert.strictEqual(failed.sqlite.prepare(`SELECT COUNT(*) AS n FROM import_stock_action_commits`).get().n, 0)

  const bounded = setup()
  const nine = Array.from({ length: 9 }, (_, index) => ({ ...base.lines[0], rowNumber: index + 2, quantity: 0.5 }))
  await assert.rejects(() => subject.applyUnifiedStockSale(bounded.db, { ...base, oneReceipt: true, lines: nine }), /one receipt and holds at most 8 products/)
  await assert.rejects(() => subject.applyUnifiedStockSale(bounded.db, { ...base, maxLines: 8, lines: nine }), /This day has 9 sold rows\. One file holds at most 8/)
  assert.strictEqual(bounded.sqlite.prepare('SELECT COUNT(*) AS n FROM import_stock_action_commits').get().n, 0)
  // A day of sales: receipts of at most 8 lines, each with its own number, written once.
  assert.deepStrictEqual([(await subject.applyUnifiedStockSale(bounded.db, { ...base, lines: nine })).alreadyApplied, (await subject.applyUnifiedStockSale(bounded.db, { ...base, lines: nine })).alreadyApplied], [false, true])
  const day = bounded.sqlite.prepare('SELECT s.receipt_number AS number, s.total_usd AS usd, COUNT(*) AS lines, json_array_length(s.items) AS items FROM sales s JOIN sale_items si ON si.sale_id = s.id GROUP BY s.id ORDER BY s.id').all()
  assert.deepStrictEqual(day.map(({ number, ...row }) => ({ ...row, part: number.slice('IMP-20260827-00000000'.length) })), [{ usd: 40, lines: 8, items: 8, part: '' }, { usd: 5, lines: 1, items: 1, part: '-2' }])
  assert.strictEqual(bounded.sqlite.prepare('SELECT SUM(quantity) AS n FROM sale_item_batch_allocations').get().n, 4.5)
  assert.strictEqual(bounded.sqlite.prepare('SELECT COUNT(*) AS n FROM sale_items si WHERE si.quantity <> (SELECT SUM(a.quantity) FROM sale_item_batch_allocations a WHERE a.sale_item_id = si.id)').get().n, 0, 'every line keeps its own received dates')
  assert.strictEqual(bounded.sqlite.prepare('SELECT quantity FROM branch_stock').get().quantity, 5.5)
  await assert.rejects(() => subject.applyUnifiedStockSale(bounded.db, { ...base, saleGroupKey: '', lines: base.lines }), /Sale group is required/)
  await assert.rejects(() => subject.applyUnifiedStockSale(bounded.db, { ...base, date: '13\/40\/2026' }), /Sale date is invalid/)

  const warehouse = setup()
  const beforeWarehouseStock = warehouse.sqlite.prepare(`SELECT quantity FROM branch_stock`).get().quantity
  await assert.rejects(
    () => subject.applyUnifiedStockSale(warehouse.db, {
      ...base,
      jobId: 'job-warehouse-sale',
      saleGroupKey: 'warehouse-sale',
      // The forged label proves enforcement reads the branch row for id 2.
      lines: base.lines.map((line) => ({ ...line, branchId: 2, branchName: 'Shop' })),
    }),
    (error) => error instanceof Error && error.message === branchRoleGuards.WAREHOUSE_NOT_SELLABLE_ERROR,
    'the authoritative Warehouse row must win over a forged Shop label',
  )
  assert.strictEqual(warehouse.sqlite.prepare(`SELECT COUNT(*) AS n FROM sales`).get().n, 0)
  assert.strictEqual(warehouse.sqlite.prepare(`SELECT COUNT(*) AS n FROM sale_items`).get().n, 0)
  assert.strictEqual(warehouse.sqlite.prepare(`SELECT COUNT(*) AS n FROM inventory_movements`).get().n, 0)
  assert.strictEqual(warehouse.sqlite.prepare(`SELECT COUNT(*) AS n FROM import_stock_action_commits`).get().n, 0)
  assert.strictEqual(warehouse.sqlite.prepare(`SELECT quantity FROM branch_stock`).get().quantity, beforeWarehouseStock)

  // Receipt identity. The IMP- number used to hash only the sale group key
  // (date + ordinal, e.g. "sale"), so a second import job carrying a sale
  // group for the same date minted the SAME receipt number for a different
  // sale (client_request_id is job-scoped, so nothing deduped it).
  const twoJobs = setup()
  await subject.applyUnifiedStockSale(twoJobs.db, { ...base, jobId: 'job-a', lines: [{ ...base.lines[0], quantity: 1 }] })
  await subject.applyUnifiedStockSale(twoJobs.db, { ...base, jobId: 'job-b', lines: [{ ...base.lines[0], quantity: 1 }] })
  assert.strictEqual(twoJobs.sqlite.prepare(`SELECT COUNT(*) AS n FROM sales`).get().n, 2, 'two jobs, two sales')
  assert.deepStrictEqual(
    twoJobs.sqlite.prepare(`SELECT receipt_number, COUNT(*) AS n FROM sales GROUP BY receipt_number HAVING COUNT(*) > 1`).all(),
    [], 'two import jobs never share one receipt number')
  for (const { receipt_number } of twoJobs.sqlite.prepare(`SELECT receipt_number FROM sales`).all()) {
    assert.match(receipt_number, /^IMP-20260827-[0-9A-F]{8}$/, 'the IMP- format is unchanged')
  }
  const sameJobRetry = await subject.applyUnifiedStockSale(twoJobs.db, { ...base, jobId: 'job-a', lines: [{ ...base.lines[0], quantity: 1 }] })
  assert.strictEqual(sameJobRetry.alreadyApplied, true, 'a same-job retry is still idempotent')

  // In-transaction uniqueness: a sale committed with the pending number
  // between planning and the batch fails the whole group, nothing written.
  const receiptRace = setup()
  const raceBatch = receiptRace.db.batch
  receiptRace.db.batch = (statements) => {
    const insert = statements.find(({ sql }) => /INSERT INTO sales \(/.test(sql))
    receiptRace.sqlite.prepare(`INSERT INTO sales (receipt_number, client_request_id) VALUES (@r, 'peer')`).run({ r: JSON.parse(insert.params.receipts).at(-1).receiptNumber })
    return raceBatch(statements)
  }
  await assert.rejects(() => subject.applyUnifiedStockSale(receiptRace.db, base), /receipt number/i)
  assert.strictEqual(receiptRace.sqlite.prepare(`SELECT COUNT(*) AS n FROM sales`).get().n, 1, 'only the peer sale exists')
  assert.strictEqual(receiptRace.sqlite.prepare(`SELECT COUNT(*) AS n FROM sale_items`).get().n, 0)
  assert.strictEqual(receiptRace.sqlite.prepare(`SELECT quantity FROM branch_stock`).get().quantity, 10)
  assert.strictEqual(receiptRace.sqlite.prepare(`SELECT COUNT(*) AS n FROM import_stock_action_commits`).get().n, 0)

  // lib/db.ts re-sends a committed batch whose acknowledgement was lost; the
  // receipt guard must not mistake the group's OWN sale for a peer.
  const replayed = setup()
  const replayBatch = replayed.db.batch
  let replayOnce = true
  replayed.db.batch = async (statements) => {
    const results = await replayBatch(statements)
    if (!replayOnce) return results
    replayOnce = false
    return replayBatch(statements)
  }
  const replayResult = await subject.applyUnifiedStockSale(replayed.db, base)
  assert.strictEqual(replayResult.alreadyApplied, false)
  assert.strictEqual(replayed.sqlite.prepare(`SELECT COUNT(*) AS n FROM sales`).get().n, 1, 'a re-sent committed batch is a no-op')
  assert.strictEqual(replayed.sqlite.prepare(`SELECT quantity FROM branch_stock WHERE product_id = 10 AND branch_id = 1`).get().quantity, 4)

  for(const value of [undefined,'garbage','false','true']){
    const world=setup()
    if(value!==undefined)world.sqlite.prepare("INSERT INTO settings(key,value) VALUES('loyalty_points_enabled',?)").run(value)
    await subject.applyUnifiedStockSale(world.db,base)
    assert.equal(world.sqlite.prepare('SELECT loyalty_accrual FROM sales').get().loyalty_accrual,value==='true'?1:0,'stock sale snapshots authoritative switch '+value)
    world.sqlite.prepare("INSERT INTO settings(key,value) VALUES('loyalty_points_enabled','true') ON CONFLICT(key) DO UPDATE SET value='true'").run()
    await subject.applyUnifiedStockSale(world.db,base)
    assert.equal(world.sqlite.prepare('SELECT loyalty_accrual FROM sales').get().loyalty_accrual,value==='true'?1:0,'stock sale retry cannot promote OFF-born activity')
  }

  console.log('PASS grouped stock sales are Shop-guarded, bounded, FIFO, transaction-asserted, rollback-safe, and retry-idempotent')
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
