'use strict'
// Count submissions (lane 6.0.1044, ic_simple): the owner's way to count. Products are picked on the list, a count is typed in each row, one Submit.
// Real routes, real cookie auth, the real stored switch row, real SQLite. Proves the submission is recorded whole or not at all, never writes stock,
// is final, is idempotent, and is refused for the wrong person, the wrong product and the wrong moment.
//
// Run: node scripts/test-inventory-check-submissions-http.cjs
const explained = require('./harness/explained-counts.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { transformSync } = require('esbuild')
const { loadAll } = require('./harness/load_migrations.cjs')

const cache = new Map()
function load(file) {
  if (cache.has(file)) return cache.get(file).exports
  const module = { exports: {} }; cache.set(file, module)
  const source = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  new Function('require', 'module', 'exports', source)(id => id.startsWith('.') ? load(path.resolve(path.dirname(file), id.endsWith('.ts') ? id : `${id}.ts`)) : require(id), module, module.exports)
  return module.exports
}
const productsRoute = load(path.join(__dirname, '../src/routes/inventoryCheckProducts.ts')).default
const sessionsRoute = load(path.join(__dirname, '../src/routes/inventoryChecks.ts')).default
const { resetReadSwitchMemo } = load(path.join(__dirname, '../src/lib/readSwitches.ts'))

let db, beforeCommit, readFault, queries = []
function binding() {
  function prepare(sql) {
    return { sql, values: [], bind(...values) { return { ...this, values } }, async all() {
      queries.push(sql)
      if (readFault?.pattern.test(sql)) return readFault.answer()
      return { success: true, results: db.prepare(sql).all(...this.values), meta: { changes: db.prepare('SELECT changes() AS n').get().n } }
    }, async run() { queries.push(sql); const result = db.prepare(sql).run(...this.values); return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } } } }
  }
  return { prepare, async batch(statements) {
    if (beforeCommit && statements.some(statement => /INSERT INTO inventory_check_sessions/.test(statement.sql))) { const inject = beforeCommit; beforeCommit = null; inject() }
    db.exec('BEGIN')
    try { const result = []; for (const statement of statements) result.push(await statement.all()); db.exec('COMMIT'); return result }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error }
  } }
}
const ADMIN = 900003, COUNTER = 900001, BLIND = 900002, VIEWER = 900005, FOREIGN = 900004
function reset() {
  db?.close(); db = new DatabaseSync(':memory:')
  for (const sql of loadAll({ through: 242 })) db.exec(sql)
  for (const file of ['0259_inventory_check_sessions.sql', '0285_inventory_check_items_latest.sql', '0286_inventory_check_approvals.sql', '0294_inventory_check_lot_lines.sql', '0316_inventory_check_line_decisions.sql', '0318_inventory_check_task_index.sql', '0319_inventory_check_open_task_index.sql', '0332_inventory_check_items_done_indexes.sql', '0335_count_task_number_and_approval.sql', '0343_removal_kind.sql']) db.exec(fs.readFileSync(path.join(__dirname, '../migrations', file), 'utf8'))
  const full = { inventory_checks: true, inventory_check_show_stock: true, inventory_check_show_barcode: true, inventory_check_show_brand: true, inventory_check_show_category: true, inventory_check_show_received: true }
  db.prepare('INSERT INTO roles(id,name,code,permissions) VALUES(900001,?,?,?),(900002,?,?,?),(900005,?,?,?)').run('Counter', 'employee', JSON.stringify(full),
    'Blind', 'blind', JSON.stringify({ inventory_checks: true, inventory_check_show_brand: true }),
    'Viewer', 'viewer', JSON.stringify({ ...full, 'inventory_checks:check': false }))
  db.exec(`INSERT INTO roles(id,name,code,permissions) VALUES(900003,'Administrator','admin','{}');
    INSERT INTO users(id,username,name,password,role_id,organization_id) VALUES(900001,'counter-one','Counter One','unused',900001,1),(900002,'blind-one','Blind One','unused',900002,1),
      (900003,'admin-one','Admin One','unused',900003,1),(900004,'foreign-one','Foreign One','unused',900003,2),(900005,'viewer-one','Viewer One','unused',900005,1);
    INSERT OR IGNORE INTO branches(id,name,is_active) VALUES(1,'One',1),(2,'Two',1),(3,'Closed',0)`)
  for (const actor of [ADMIN, COUNTER, BLIND, FOREIGN, VIEWER]) db.prepare("INSERT INTO user_sessions(user_id,token_hash,expires_at,last_seen_at) VALUES(?,?,'2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP)")
    .run(actor, createHash('sha256').update(`token-${actor}`).digest('hex'))
  for (let n = 1; n <= 12; n++) {
    const id = 910000 + n
    db.prepare('INSERT INTO products(id,name,stock_quantity,brand,brands,category,barcode) VALUES(?,?,5,?,?,?,?)').run(id, `Product ${String(n).padStart(2, '0')}`, `Brand ${n % 3}`, `Brand ${n % 3}`, 'Category', `88500000${id}`)
    db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,5)').run(id)
    db.prepare('INSERT INTO product_batches(id,variant_product_id,batch_key,received_at) VALUES(?,?,?,?)').run(id, id, `batch-${id}`, '2026-10-19')
    db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,1,5)').run(id)
  }
  // 910003 carries two damaged units: its stock now is 5 ordinary + 2 damaged = 7.
  db.prepare("INSERT INTO damaged_stock_lots(product_id,branch_id,quantity_remaining) VALUES(910003,1,2)").run()
  // A family header (it has a child) is not a countable row.
  db.prepare("INSERT INTO products(id,name,stock_quantity,is_group) VALUES(910090,'Family header',0,1)").run()
  db.prepare("INSERT INTO products(id,name,stock_quantity,parent_id) VALUES(910091,'Family child',0,910090)").run()
  beforeCommit = null; queries = []
}
const setSwitch = value => {
  db.exec("DELETE FROM system_flags WHERE key='read_switches'")
  if (value) db.prepare("INSERT INTO system_flags(key,value) VALUES('read_switches',?)").run(JSON.stringify({ epoch: 1, set_at: '2026-11-03T00:00:00.000Z', set_by: 1, switches: typeof value === 'object' ? value : { ic_simple: value } }))
  resetReadSwitchMemo()
}
// The writers move the inventory_checks cache version before they answer (fatal when ic_wired is ON), so the harness has a cache store; a missing one used to print a stack trace above every PASS.
async function send(route, method, url, body, actor = ADMIN, env = {}) {
  queries = []
  const tasks = []
  const response = await route.request(`http://local${url}`, { method, headers: { 'Content-Type': 'application/json', ...(actor ? { Cookie: `bos_session=token-${actor}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }, { DB: binding(), CACHE: { get: async () => null, put: async () => {}, delete: async () => {} }, ...env }, { waitUntil: task => tasks.push(task) })
  await Promise.allSettled(tasks)
  return { status: response.status, body: await response.json(), queries: queries.slice() }
}
const products = (query = '', actor = ADMIN) => send(productsRoute, 'GET', `/${query ? `?${query}` : ''}`, undefined, actor)
const sessions = (method, url, body, actor = ADMIN) => send(sessionsRoute, method, url, body, actor)
const submit = (lines, over = {}, actor = COUNTER) => sessions('POST', '/submissions', explained({ branchId: 1, requestId: 'submit-request-01', lines, ...over }), actor)
const physical = () => ['products', 'product_batches', 'branch_stock', 'branch_batch_stock', 'damaged_stock_lots', 'sales', 'sale_items', 'inventory_movements', 'audit_logs'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row })))
const metadata = () => ['inventory_check_sessions', 'inventory_check_items', 'inventory_check_events'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row })))
const counts = () => metadata().map(rows => rows.length)
let groups = 0
const check = async (name, run) => { await run(); groups++; console.log(`PASS ${name}`) }
const line = (productId, countedQuantity, extra = {}) => ({ productId, countedQuantity, ...extra })


// ---- the INV-B S5 part: counts per received date (ic_lot_counts, migration 0294) -------------------------------------------------------------------------------------------
const lotLines = () => db.prepare('SELECT product_id,batch_id,scope,seen_quantity,counted_quantity,seen_source FROM inventory_check_lot_lines ORDER BY product_id,batch_id').all().map(row => ({ ...row }))
const itemOf = productId => ({ ...db.prepare('SELECT state,counted_quantity,baseline_quantity,reason FROM inventory_check_items WHERE product_id=?').get(productId) })
// Product 910001 gets a second received date (batch 920001: 4 units), so it holds 5 + 4; the first lot is batch 910001.
function twoLots(productId = 910001, second = 920001, quantity = 4) {
  db.prepare('INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,is_active) VALUES(?,?,?,?,1)').run(second, productId, `batch-${second}`, '2026-10-25')
  db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,1,?)').run(second, quantity)
  db.prepare('UPDATE branch_stock SET quantity=quantity+? WHERE product_id=? AND branch_id=1').run(quantity, productId)
  db.prepare('UPDATE products SET stock_quantity=stock_quantity+? WHERE id=?').run(quantity, productId)
}
const planTier = load(path.join(__dirname, '../src/lib/planTier.ts'))
const lotSubmit = async (lines, over = {}, actor = COUNTER, env = {}) => {
  planTier.__resetPlanTierCacheForTests()
  try { return await send(sessionsRoute, 'POST', '/submissions', explained({ branchId: 1, requestId: 'lot-request-001', lines, ...over }), actor, env) } finally { planTier.__resetPlanTierCacheForTests() }
}
const lotLine = (productId, lots, extra = {}) => ({ productId, lots, ...extra })
const lot = (batchId, counted, seen) => ({ batchId, scope: 'lot', counted, ...(seen === undefined ? {} : { seen }) })

async function lotMain() {
  const on = () => setSwitch({ ic_simple: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on' })

  await check('OFF: a line that carries received dates is refused with its own 409 (the tab re-reads its capabilities), and nothing is written', async () => {
    reset(); twoLots()
    for (const form of [{ ic_simple: 'on' }, { ic_simple: 'on', ic_lot_counts: 'off' }, { ic_simple: 'on', ic_lot_counts: 'shadow:0.5' }]) {
      setSwitch(form)
      const before = metadata(), stock = physical()
      const response = await lotSubmit([lotLine(910001, [lot(910001, 5, 5)])])
      assert.equal(response.status, 409, JSON.stringify(form)); assert.equal(response.body.code, 'inventory_check_lot_counts_off')
      assert.deepEqual(metadata(), before); assert.deepEqual(physical(), stock); assert.deepEqual(lotLines(), [])
    }
    // the plain count of the same product still works with the switch off: the older writer is untouched
    setSwitch({ ic_simple: 'on', ic_fix_stock: 'on' })
    assert.equal((await submit([line(910002, 5, { seenQuantity: 5 })])).status, 201)
    assert.deepEqual(lotLines(), [], 'the older writer records no lot lines')
  })

  await check('ON, a counter who sees stock: lines per received date, guarded in the batch, one item per product, no stock write and no ledger read', async () => {
    reset(); twoLots(); on()
    const stock = physical()
    const response = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 2, 4)], { note: 'Two missing in the new lot' }), lotLine(910002, [lot(910002, 5, 5)], { checked: true })])
    assert.equal(response.status, 201, JSON.stringify(response.body)); assert.equal(response.body.created, true)
    assert.deepEqual(response.body.item.progress, { total: 2, unstarted: 0, done: 1, issue: 1 })
    assert.deepEqual(itemOf(910001), { state: 'issue', counted_quantity: 7, baseline_quantity: 9, reason: 'Correction: Two missing in the new lot' }, 'counted = the sum of the lines, baseline = the sum of what was seen')
    assert.deepEqual(itemOf(910002), { state: 'done', counted_quantity: 5, baseline_quantity: 5, reason: null })
    assert.deepEqual(lotLines(), [
      { product_id: 910001, batch_id: 910001, scope: 'lot', seen_quantity: 5, counted_quantity: 5, seen_source: 'screen' },
      { product_id: 910001, batch_id: 920001, scope: 'lot', seen_quantity: 4, counted_quantity: 2, seen_source: 'screen' },
      { product_id: 910002, batch_id: 910002, scope: 'lot', seen_quantity: 5, counted_quantity: 5, seen_source: 'screen' },
    ])
    assert.deepEqual(physical(), stock, 'a count never moves stock')
    // The one look at the ledger: the newest movement id, kept with the approval (the last row of the primary key, not a history read).
    const text = queries.join('\n').replace(/\(SELECT COALESCE\(MAX\(id\),0\) FROM inventory_movements\)/g, '(movement mark)')
    assert.ok(!/inventory_movements|recorded_ordinary|recorded_lot|stock_ledger/i.test(text), 'no stock ledger statement runs')
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inventory_check_approvals WHERE status='pending'").get().n, 1, 'the differing count queues one approval')
    assert.equal(db.prepare('SELECT lines FROM inventory_check_approvals').get().lines, 1)
    const { since, ...seen } = JSON.parse(db.prepare('SELECT baselines_json AS b FROM inventory_check_approvals').get().b)
    assert.ok(Number.isSafeInteger(since?.movement), 'the movement mark is recorded at submit'); assert.deepEqual(seen, { 910001: 9, 910002: 5 })
    const listed = (await products('branchId=1&pageSize=12', ADMIN)).body.items
    assert.equal(listed.find(row => row.id === 910001).check_status, 'issue'); assert.equal(listed.find(row => row.id === 910001).check_counted_quantity, 7)
  })

  await check('a stale seen figure is refused with the figures of now, and nothing is written', async () => {
    reset(); twoLots(); on()
    db.prepare('UPDATE branch_batch_stock SET quantity=3 WHERE batch_id=920001').run() // one sold since the screen was drawn
    db.prepare('UPDATE branch_stock SET quantity=quantity-1 WHERE product_id=910001 AND branch_id=1').run()
    const before = metadata(), lines = lotLines()
    const response = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 3, 4)]), lotLine(910002, [lot(910002, 5, 5)])])
    assert.equal(response.status, 409); assert.equal(response.body.code, 'inventory_check_stock_changed')
    assert.deepEqual(response.body.productIds, [910001]); assert.deepEqual(response.body.current, [{ productId: 910001, batchId: 920001, scope: 'lot', quantity: 3 }])
    assert.deepEqual(metadata(), before, 'not even the matching product was recorded'); assert.deepEqual(lotLines(), lines)
    const recount = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 3, 3)])], { requestId: 'lot-request-002' })
    assert.equal(recount.status, 201, 'the same count against the figures of now is recorded'); assert.equal(itemOf(910001).state, 'done')
  })

  await check('N4/P1: a count that names some, not all, of the stocked dates of a product is refused with the dates of now, and nothing is written', async () => {
    reset(); twoLots(); on()
    const before = metadata(), stored = lotLines(), stock = physical()
    // probe P1: batch 910001 (5) named for a product that holds 9 (5 + 4) used to answer 201 Done
    const partial = await lotSubmit([lotLine(910002, [lot(910002, 5, 5)]), lotLine(910001, [lot(910001, 5, 5)])])
    assert.equal(partial.status, 409, JSON.stringify(partial.body)); assert.equal(partial.body.code, 'inventory_check_lots_incomplete')
    assert.deepEqual(partial.body.productIds, [910001], 'only the product that left a date out is named')
    assert.deepEqual(partial.body.lots.map(entry => [entry.productId, entry.lots.map(row => [row.batchId, row.quantity])]), [[910001, [[910001, 5], [920001, 4]]]], 'the dates it holds now, in shelf order')
    assert.ok(partial.body.lots[0].lots.every(row => !('cost' in row) && !('supplier' in row)), 'no cost or supplier')
    assert.deepEqual(metadata(), before, 'the complete product beside it was not recorded either'); assert.deepEqual(lotLines(), stored); assert.deepEqual(physical(), stock)
    const whole = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 4, 4)], { checked: true })], { requestId: 'lot-request-002' })
    assert.equal(whole.status, 201, JSON.stringify(whole.body)); assert.equal(itemOf(910001).state, 'done', 'naming every date is a count of the product')
  })

  await check('N4: a stock-in on another device after the screen was read is caught the same way (the new date is not on the screen that counted)', async () => {
    reset(); on()
    const before = metadata()
    twoLots(910002, 920002, 3) // received elsewhere after this page was read: 910002 now holds 5 + 3, the page still shows 5
    const response = await lotSubmit([lotLine(910002, [lot(910002, 5, 5)])])
    assert.equal(response.status, 409); assert.equal(response.body.code, 'inventory_check_lots_incomplete')
    assert.deepEqual(response.body.lots[0].lots.map(row => [row.batchId, row.quantity]), [[910002, 5], [920002, 3]]); assert.deepEqual(metadata(), before)
  })

  await check('N4: only STOCKED dates must be named: an empty or other-branch date is left out freely, a branch-total line and a plain line are complete by themselves', async () => {
    reset(); twoLots(); on()
    db.prepare('UPDATE branch_batch_stock SET quantity=0 WHERE batch_id=920001').run()                                   // empty here
    db.prepare('UPDATE branch_stock SET quantity=5 WHERE product_id=910001 AND branch_id=1').run()
    db.prepare("INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,is_active) VALUES(920003,910001,'b-920003','2026-10-27',1)").run()
    db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(920003,2,7)').run()       // 920003 is stocked only at branch 2 (a retired date cannot hold stock: the schema refuses it)
    const ok = await lotSubmit([lotLine(910001, [lot(910001, 5, 5)])])
    assert.equal(ok.status, 201, JSON.stringify(ok.body))
    reset(); twoLots(); on()
    const total = await lotSubmit([lotLine(910001, [{ scope: 'branch', counted: 8, seen: 9 }]), line(910002, 5, { seenQuantity: 5 })])
    assert.equal(total.status, 201, JSON.stringify(total.body))
  })

  await check('N4: a product stocked on more dates than one count may carry is counted as one total (it cannot name them all), one at the cap is not', async () => {
    reset(); twoLots(); on()
    db.prepare("INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,is_active) VALUES(920004,910001,'b-920004','2026-10-28',1)").run()
    db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(920004,1,2)').run() // 910001 now holds three stocked dates
    db.prepare('UPDATE branch_stock SET quantity=11 WHERE product_id=910001 AND branch_id=1').run()
    const { getDb } = load(path.join(__dirname, '../src/lib/db.ts'))
    const { createInventoryCheckLotSubmission, inventoryCheckDigest } = load(path.join(__dirname, '../src/lib/inventoryCheckSessions.ts'))
    const who = { id: COUNTER, tokenHash: await inventoryCheckDigest('token-' + COUNTER) }
    const run = (maxLinesPerProduct, lots, requestId) => createInventoryCheckLotSubmission(getDb({ DB: binding() }), who, explained({ branchId: 1, requestId, lines: [lotLine(910001, lots)] }), { maxLines: 500, maxProducts: 500, maxLinesPerProduct })
    await assert.rejects(() => run(3, [lot(910001, 5, 5), lot(920001, 4, 4)], 'cap-three-0001'), error => error.code === 'inventory_check_lots_incomplete', 'three stocked dates are within a cap of 3: all must be named')
    const before = metadata(), stock = physical()
    await assert.rejects(() => run(2, [lot(910001, 5, 5), lot(920001, 4, 4)], 'cap-two-00001'), error => error.code === 'inventory_check_total_only' && error.status === 409 && error.details.productIds.join() === '910001', 'three stocked dates are over a cap of 2: counted as one total')
    assert.deepEqual(metadata(), before); assert.deepEqual(physical(), stock)
    planTier.__resetPlanTierCacheForTests()
  })

  await check('a product whose dates do not add up to the branch is counted as one total: units on no date, or dates above the branch, refused with nothing written, sighted and blind', async () => {
    reset(); on()
    db.prepare('UPDATE branch_batch_stock SET quantity=6 WHERE batch_id=910001').run()
    db.prepare('UPDATE branch_stock SET quantity=16 WHERE product_id=910001 AND branch_id=1').run() // 6 on a date, 10 on none
    const before = metadata(), stored = lotLines(), stock = physical()
    for (const [actor, seen, requestId] of [[COUNTER, 6, 'total-only-000001'], [BLIND, undefined, 'total-only-000002']]) {
      const refused = await lotSubmit([lotLine(910002, [lot(910002, 5, seen === undefined ? undefined : 5)]), lotLine(910001, [lot(910001, 15, seen)])], { requestId }, actor)
      assert.equal(refused.status, 409, JSON.stringify(refused.body))
      assert.deepEqual([refused.body.code, refused.body.productIds], ['inventory_check_total_only', [910001]], 'only the product whose dates cannot tell the story is named')
      assert.deepEqual(metadata(), before); assert.deepEqual(lotLines(), stored); assert.deepEqual(physical(), stock)
    }
    const total = await lotSubmit([{ productId: 910001, countedQuantity: 15, seenQuantity: 16 }], { requestId: 'total-only-000003' })
    assert.equal(total.status, 201, JSON.stringify(total.body))
    assert.deepEqual(itemOf(910001), { state: 'issue', counted_quantity: 15, baseline_quantity: 16, reason: itemOf(910001).reason })

    reset(); twoLots(); twoLots(910002, 920002); on()
    db.prepare('UPDATE branch_stock SET quantity=7 WHERE product_id IN (910001,910002) AND branch_id=1').run() // the dates hold 9, the branch 7
    const above = metadata(), aboveStock = physical()
    const refused = await lotSubmit([lotLine(910002, [lot(910002, 5, 5), lot(920002, 4, 4)]), lotLine(910001, [lot(910001, 5, 5), lot(920001, 4, 4)])], { requestId: 'total-only-000004' })
    assert.deepEqual([refused.status, refused.body.code, refused.body.productIds], [409, 'inventory_check_total_only', [910001, 910002]])
    assert.deepEqual(metadata(), above); assert.deepEqual(physical(), aboveStock)
  })

  await check('a total-only refusal whose product ids cannot be read is a 503, never an empty list', async () => {
    reset(); on()
    db.prepare('UPDATE branch_stock SET quantity=16 WHERE product_id=910001 AND branch_id=1').run()
    const before = metadata(), stock = physical()
    const pattern = / p WHERE \(SELECT abs\([\s\S]* ORDER BY p\.value$/
    let hits = 0
    for (const [requestId, answer] of [['total-fault-00001', () => { hits++; throw new Error('D1 unavailable') }], ['total-fault-00002', () => { hits++; return { success: true, results: [], meta: {} } }]]) {
      readFault = { pattern, answer }
      const response = await lotSubmit([lotLine(910001, [lot(910001, 15, 5)])], { requestId })
      readFault = null
      assert.equal(response.status, 503, JSON.stringify(response.body)); assert.equal(response.body.productIds, undefined)
      assert.deepEqual(metadata(), before); assert.deepEqual(physical(), stock)
    }
    assert.equal(hits, 2,'the fault hit the read it names')
  })

  await check('refusal order: a moved figure is reported first, then dates that do not add up, before a date left out', async () => {
    reset(); twoLots(); on()
    db.prepare('UPDATE branch_stock SET quantity=19 WHERE product_id=910001 AND branch_id=1').run() // 9 on dates, 10 on none
    const before = metadata(), stock = physical()
    const moved = await lotSubmit([lotLine(910001, [lot(910001, 5, 4)])], { requestId: 'total-order-00001' })
    assert.equal(moved.body.code, 'inventory_check_stock_changed')
    assert.deepEqual(metadata(), before); assert.deepEqual(physical(), stock)
    const leftOut = await lotSubmit([lotLine(910001, [lot(910001, 5, 5)])], { requestId: 'total-order-00002' })
    assert.equal(leftOut.body.code, 'inventory_check_total_only', 'not asked to count more dates first')
    assert.deepEqual(metadata(), before); assert.deepEqual(physical(), stock)
  })

  await check('0.1 and 0.2 on two dates add up to a branch of 0.3: binary dust is not units on no date', async () => {
    reset(); twoLots(910001, 920001, 0.2); on()
    db.prepare('UPDATE branch_batch_stock SET quantity=0.1 WHERE batch_id=910001').run()
    db.prepare('UPDATE branch_stock SET quantity=0.3 WHERE product_id=910001 AND branch_id=1').run()
    const response = await lotSubmit([lotLine(910001, [lot(910001, 0.1, 0.1), lot(920001, 0.2, 0.2)])])
    assert.equal(response.status, 201, JSON.stringify(response.body))
  })

  await check('two branches: dates that miss the branch at branch 2 only are refused there and counted at branch 1', async () => {
    reset(); twoLots(); on()
    db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(910001,2,10)').run()
    db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(910001,2,6)').run() // 6 on a date at branch 2, 4 on none
    const before = metadata(), stock = physical()
    const refused = await lotSubmit([lotLine(910001, [lot(910001, 6, 6)])], { branchId: 2, requestId: 'two-branch-000001' })
    assert.deepEqual([refused.status, refused.body.code, refused.body.productIds], [409, 'inventory_check_total_only', [910001]], JSON.stringify(refused.body))
    assert.deepEqual(metadata(), before); assert.deepEqual(physical(), stock)
    const accepted = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 4, 4)])], { requestId: 'two-branch-000002' })
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body))
  })

  await check('a counter who may not see stock sends no figure: seen is read at write, inside the insert, and the difference is still reviewed', async () => {
    reset(); twoLots(); on()
    const response = await lotSubmit([lotLine(910001, [lot(910001, 4), lot(920001, 4)])], {}, BLIND)
    assert.equal(response.status, 201, JSON.stringify(response.body))
    assert.deepEqual(lotLines().map(row => [row.batch_id, row.seen_quantity, row.counted_quantity, row.seen_source]), [[910001, 5, 4, 'write'], [920001, 4, 4, 'write']])
    assert.deepEqual(itemOf(910001), { state: 'done', counted_quantity: 8, baseline_quantity: 9, reason: null }, 'a blind line is Done; its baseline is the stock of the write')
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inventory_check_approvals WHERE status='pending'").get().n, 1, 'the admin still reviews the difference')
    assert.equal(JSON.stringify(response.body).includes('baseline'), false)
    // a figure sent by a blind counter is ignored, not trusted
    const withSeen = await lotSubmit([lotLine(910002, [lot(910002, 5, 999)])], { requestId: 'lot-request-003' }, BLIND)
    assert.equal(withSeen.status, 201); assert.equal(lotLines().find(row => row.product_id === 910002).seen_quantity, 5)
  })

  await check('a branch-total line needs an active received date; a lot line must be a received date of that product here', async () => {
    reset(); twoLots(); on()
    const total = await lotSubmit([lotLine(910001, [{ scope: 'branch', counted: 8, seen: 9 }])])
    assert.equal(total.status, 201, JSON.stringify(total.body))
    assert.deepEqual(lotLines().map(row => [row.scope, row.batch_id, row.seen_quantity, row.counted_quantity]), [['branch', 0, 9, 8]])
    // another product's received date
    const before = metadata()
    const foreign = await lotSubmit([lotLine(910002, [lot(920001, 4, 4)])], { requestId: 'lot-request-004' })
    assert.equal(foreign.status, 409); assert.deepEqual(metadata(), before)
    // a product with no received date at all cannot be counted by branch total
    db.prepare('UPDATE branch_batch_stock SET quantity=0 WHERE batch_id IN (SELECT id FROM product_batches WHERE variant_product_id=910003)').run()
    db.prepare('UPDATE product_batches SET is_active=0 WHERE variant_product_id=910003').run()
    const none = await lotSubmit([lotLine(910003, [{ scope: 'branch', counted: 5, seen: 5 }])], { requestId: 'lot-request-005' })
    assert.equal(none.status, 409); assert.equal(none.body.code, 'inventory_check_no_lot'); assert.deepEqual(metadata(), before)
  })

  await check('the line shape is checked: both kinds on one product, a repeated date, a missing seen figure (sighted) and the per-submission ceiling are refused', async () => {
    reset(); twoLots(); on()
    const before = metadata()
    const bad = async (lines, code = 'inventory_check_invalid_request', status = 400, actor = COUNTER, env = {}) => {
      const response = await lotSubmit(lines, { requestId: `lot-bad-${Math.random().toString(36).slice(2, 10)}` }, actor, env)
      assert.equal(response.status, status, JSON.stringify(lines)); assert.equal(response.body.code, code); assert.deepEqual(metadata(), before)
    }
    await bad([lotLine(910001, [lot(910001, 5, 5), { scope: 'branch', counted: 1, seen: 9 }])])
    await bad([lotLine(910001, [lot(910001, 5, 5), lot(910001, 1, 5)])], 'inventory_check_invalid_id')
    await bad([lotLine(910001, [lot(910001, 5)])])
    await bad([lotLine(910001, [lot(910001, -1, 5)])], 'inventory_check_invalid_quantity')
    await bad([lotLine(910001, [])])
    await bad([lotLine(910001, [{ batchId: 910001, scope: 'branch', counted: 1, seen: 1 }])], 'inventory_check_invalid_id')
    await bad([lotLine(910001, [lot(910001, 5, 5)], { checked: true }), lotLine(910001, [lot(910001, 5, 5)])], 'inventory_check_invalid_id')
    await bad([lotLine(910001, [lot(910001, 5, 5)], { extra: 1 })])
    await bad([lotLine(910001, [lot(910001, 5, 4)], { checked: true })], 'inventory_check_stock_changed', 409)
  })

  await check('F1: the per-submission cap is the plan number and is sent to the page; what one full page needs fits on Free; one more is refused; a line costs no extra statement', async () => {
    reset(); twoLots(); setSwitch({ ic_simple: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on', ic_wired: 'on' })
    const free = { PLAN_TIER: 'free' }
    planTier.__resetPlanTierCacheForTests()
    const limits = planTier.getPlanLimits(free)
    planTier.__resetPlanTierCacheForTests()
    const cap = limits.inventoryCheckLotLinesPerSubmission, per = limits.inventoryCheckLotLinesPerProduct
    assert.ok(cap >= 20 * limits.productListLotsPerRow, 'a page of 20 rows with every date of every row listed fits one submission')
    // ceil(cap / per) products, each carrying 'per' dates, fill the cap exactly; one more date on a further product is over it.
    const fullProducts = Math.ceil(cap / per)
    const batchesOf = []
    for (let p = 0; p < fullProducts + 1; p++) {
      const productId = 950000 + p
      db.prepare('INSERT INTO products(id,name,stock_quantity) VALUES(?,?,?)').run(productId, `Many ${p}`, per)
      db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?)').run(productId, per)
      const ids = []
      for (let n = 0; n < per; n++) {
        const batchId = 960000 + p * 1000 + n
        db.prepare('INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,is_active) VALUES(?,?,?,?,1)').run(batchId, productId, `many-${batchId}`, '2026-10-26')
        db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,1,1)').run(batchId)
        ids.push(batchId)
      }
      batchesOf.push({ productId, ids })
    }
    const countLine = ({ productId, ids }, n = ids.length) => lotLine(productId, ids.slice(0, n).map(batchId => lot(batchId, 0, 1)))
    const before = metadata()
    const over = await lotSubmit([...batchesOf.slice(0, fullProducts).map(entry => countLine(entry)), countLine(batchesOf[fullProducts], 1)], { requestId: 'lot-over-cap-0001' }, COUNTER, free)
    assert.equal(over.status, 400); assert.equal(over.body.code, 'inventory_check_too_many_lines'); assert.deepEqual(metadata(), before, 'a refused submission writes nothing')
    const small = await lotSubmit([countLine(batchesOf[0])], { requestId: 'lot-small-0001' }, COUNTER, free)
    assert.equal(small.status, 201, JSON.stringify(small.body))
    // The page is told the number (overlay and list answer the same capabilities).
    const told = await send(sessionsRoute, 'GET', '/overlay?branchId=1&summary=0&ids=950000', undefined, COUNTER, { CACHE: (() => { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async k => { m.delete(k) }, list: async () => ({ keys: [] }) } })() })
    assert.equal(told.status, 200, JSON.stringify(told.body)); planTier.__resetPlanTierCacheForTests(); const ofThePlan = planTier.getPlanLimits({}).inventoryCheckLotLinesPerSubmission; planTier.__resetPlanTierCacheForTests()
    assert.equal(told.body.capabilities.lotLinesPerSubmission, ofThePlan, 'capabilities carry the plan number the writer enforces (this world plan)')
    const fits = await lotSubmit(batchesOf.slice(0, fullProducts).map(entry => countLine(entry)), { requestId: 'lot-fits-0001' }, COUNTER, free)
    assert.equal(fits.status, 201, JSON.stringify(fits.body))
    assert.equal(lotLines().filter(row => row.product_id >= 950000).length, per + cap, 'every line of the full submission is stored (and the one product the small count named)')
    assert.equal(fits.queries.length, small.queries.length, `1 line or ${cap}: the same number of D1 statements (one set-based INSERT ... SELECT over json_each per table)`)
  })

  await check('a replay is the same answer and writes nothing; the same request id with other figures is refused', async () => {
    reset(); twoLots(); on()
    const lines = [lotLine(910001, [lot(910001, 5, 5), lot(920001, 2, 4)])]
    const first = await lotSubmit(lines)
    const after = metadata(), written = lotLines()
    const replay = await lotSubmit(lines)
    assert.equal(replay.status, 200); assert.equal(replay.body.created, false); assert.equal(replay.body.item.id, first.body.item.id)
    assert.deepEqual(metadata(), after); assert.deepEqual(lotLines(), written)
    const other = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 3, 4)])])
    assert.equal(other.status, 409); assert.equal(other.body.code, 'inventory_check_request_reused')
  })

  await check('queue-first still holds: a newer count of the same product replaces the waiting one, and the direct Set stays held while any count waits', async () => {
    reset(); twoLots(); on()
    const first = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 2, 4)])])
    const second = await lotSubmit([lotLine(910001, [lot(910001, 4, 5), lot(920001, 4, 4)])], { requestId: 'lot-request-006' })
    assert.equal(second.status, 201)
    const approvals = db.prepare('SELECT session_id,status,superseded_json FROM inventory_check_approvals ORDER BY submitted_at,session_id').all().map(row => ({ ...row }))
    assert.equal(approvals.length, 2)
    const old = approvals.find(row => row.session_id === first.body.item.id)
    assert.equal(old.status, 'rejected', 'the first approval had nothing left to apply, so the system closed it'); assert.deepEqual(JSON.parse(old.superseded_json), { 910001: second.body.item.id })
    // the hold, through the library the stock route calls
    const { getDb } = load(path.join(__dirname, '../src/lib/db.ts'))
    const { fixStockHeldByApproval } = load(path.join(__dirname, '../src/lib/inventoryCheckFixStock.ts'))
    const handle = getDb({ DB: binding() })
    const named = `icfix_${first.body.item.id}_910001_abcdef12`
    assert.equal(await fixStockHeldByApproval(handle, named), false, 'the named count was superseded: the older hold lets go')
    assert.equal(await fixStockHeldByApproval(handle, named, { productId: 910001, branchId: 1 }), true, 'widened: the product still has a waiting count at this branch')
    assert.equal(await fixStockHeldByApproval(handle, named, { productId: 910002, branchId: 1 }), false, 'another product is not held')
    assert.equal(await fixStockHeldByApproval(handle, named, { productId: 910001, branchId: 2 }), false, 'another branch is not held')
    // G3: the hold is decided by what the server knows, not by the client's request id. A request that names no count is held all the same while a count of the product waits.
    assert.equal(await fixStockHeldByApproval(handle, 'not-a-fix-request', { productId: 910001, branchId: 1 }), true, 'a request that names no count is held while the product has a waiting count')
    assert.equal(await fixStockHeldByApproval(handle, 'inventory_set_abcdef12', { productId: 910001, branchId: 1 }), true, 'whatever the id is')
    assert.equal(await fixStockHeldByApproval(handle, 'inventory_set_abcdef12', { productId: 910002, branchId: 1 }), false, 'a product with no waiting count is not held')
    assert.equal(await fixStockHeldByApproval(handle, 'inventory_set_abcdef12'), false, 'without the product-wide ask only the count a request names is held')
    // the approval's own write steps over its own approval only
    const waiting = db.prepare("SELECT session_id FROM inventory_check_approvals WHERE status='pending'").get().session_id
    assert.equal(await fixStockHeldByApproval(handle, 'x-approval-write-1', { productId: 910001, branchId: 1, exceptSession: waiting }), false, 'the approval being applied is not held by itself')
    assert.equal(await fixStockHeldByApproval(handle, 'x-approval-write-1', { productId: 910001, branchId: 1, exceptSession: first.body.item.id }), true, 'a claim for another approval buys nothing')
  })

  await check('G1: one submission may mix a dated product and a plain product; the plain one is a branch-total item with no date lines, guarded against the figure it saw', async () => {
    reset(); twoLots(); on()
    const mixed = [lotLine(910001, [lot(910001, 5, 5), lot(920001, 3, 4)]), { productId: 910002, countedQuantity: 5, seenQuantity: 5, checked: true }]
    const before = physical()
    const first = await lotSubmit(mixed)
    assert.equal(first.status, 201, JSON.stringify(first.body))
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_check_items').get().n, 2, 'two items')
    assert.deepEqual(lotLines().map(row => row.product_id), [910001, 910001], 'one product has date lines, the plain one has none')
    assert.deepEqual(itemOf(910002), { state: 'done', counted_quantity: 5, baseline_quantity: 5, reason: null })
    assert.equal(itemOf(910001).state, 'issue')
    assert.deepEqual(physical(), before, 'a count writes no stock')
    // a plain figure that no longer matches what was seen is refused whole, with the product named
    reset(); twoLots(); on()
    const stale = await lotSubmit([lotLine(910001, [lot(910001, 5, 5)]), { productId: 910002, countedQuantity: 4, seenQuantity: 99 }], { requestId: 'lot-request-mixed-2' })
    assert.equal(stale.status, 409); assert.equal(stale.body.code, 'inventory_check_stock_changed'); assert.deepEqual(lotLines(), [], 'nothing written')
    assert.deepEqual(stale.body.productIds, [910002], 'only the stale plain product is named (the dated one still matched)')
    assert.deepEqual(stale.body.current, [{ productId: 910002, batchId: 0, scope: 'branch', quantity: 5 }], 'and the 409 carries the figure of now, like a dated line')
    // a plain line with an unknown key is still refused, and the ceiling counts a plain line as one
    const bad = await lotSubmit([{ productId: 910002, countedQuantity: 4, seenQuantity: 4, lots: [] }], { requestId: 'lot-request-mixed-3' })
    assert.equal(bad.status, 400)
  })

  globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false } }
  const kv = (() => { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async k => { m.delete(k) }, list: async () => ({ keys: [] }) } })()
  await check('N1: while the page is wired, a plain-only submission is judged against sellable stock (product 910003: 5 sellable + 2 held); the older writer still runs with ic_wired OFF', async () => {
    reset(); twoLots()
    setSwitch({ ic_simple: 'on', ic_wired: 'on' })
    const wired = await lotSubmit([{ productId: 910003, countedQuantity: 5, seenQuantity: 5, checked: true }], { requestId: 'n1-wired-0001' })
    assert.equal(wired.status, 201, JSON.stringify(wired.body))
    assert.deepEqual(itemOf(910003), { state: 'done', counted_quantity: 5, baseline_quantity: 5, reason: null }, 'held units are not part of the baseline')
    reset(); twoLots()
    setSwitch({ ic_simple: 'on' })
    const older = await lotSubmit([{ productId: 910003, countedQuantity: 5, seenQuantity: 5 }], { requestId: 'n1-older-0001' })
    assert.ok(older.status === 409 || (older.status === 201 && itemOf(910003).baseline_quantity === 7), 'the control: the older writer measures 5 + 2 held = 7 (a 409 or a baseline of 7), so the wired answer above is the routing, not the fixture ' + older.status)
  })

  await check('G4 remainder: the session view lists the per-date lines of each item (received date, counted, saw) while ic_lot_counts is ON, and nothing while OFF', async () => {
    reset(); twoLots(); on()
    const made = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 2, 4)])], { requestId: 'g4-session-0001' })
    const view = await send(sessionsRoute, 'GET', '/sessions/' + made.body.item.id, undefined, COUNTER)
    assert.equal(view.status, 200, JSON.stringify(view.body))
    const lines = view.body.items.find(item => item.product_id === 910001).lot_lines
    assert.deepEqual(lines.map(line => [line.batch_id, line.counted, line.seen]), [[910001, 5, 5], [920001, 2, 4]])
    assert.ok(lines.every(line => typeof line.received_at === 'string'), 'each date carries its received date')
    setSwitch({ ic_simple: 'on', ic_fix_stock: 'on' })
    const off = await send(sessionsRoute, 'GET', '/sessions/' + made.body.item.id, undefined, COUNTER)
    assert.equal(off.body.items.find(item => item.product_id === 910001).lot_lines, undefined, 'OFF: the item is exactly what it was')
    assert.ok(!off.queries.some(sql => /inventory_check_lot_lines/.test(sql.sql || sql)), 'and the table is not read')
  })

  await check('N3: offsetting date errors (A counted 6 of 5, B counted 3 of 4: the sums agree) are an Issue and reach the approval queue, not "done"', async () => {
    reset(); twoLots(); on()
    const made = await lotSubmit([lotLine(910001, [lot(910001, 6, 5), lot(920001, 3, 4)])], { requestId: 'n3-offset-0001' })
    assert.equal(made.status, 201, JSON.stringify(made.body))
    assert.equal(itemOf(910001).state, 'issue', 'two wrong figures are an Issue even though their sums agree')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_check_approvals').get().n, 1, 'and the approver is asked')
    reset(); twoLots(); on()
    const same = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 4, 4)])], { requestId: 'n3-same-00001' })
    assert.equal(same.status, 201); assert.equal(itemOf(910001).state, 'done', 'the control: every date equal is done')
  })

  await check('G4 + G4b: the overlay returns the latest session lines per received date (by key, one more statement, no ledger read); OFF sends none', async () => {
    reset(); twoLots(); setSwitch({ ic_simple: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on', ic_wired: 'on' })
    const made = await lotSubmit([lotLine(910001, [lot(910001, 5, 5), lot(920001, 2, 4)])])
    assert.equal(made.status, 201)
    const read = await send(sessionsRoute, 'GET', '/overlay?branchId=1&ids=910001', undefined, COUNTER, { CACHE: kv })
    assert.equal(read.status, 200, JSON.stringify(read.body))
    const entry = read.body.items.find(item => item.product_id === 910001)
    assert.deepEqual(entry.check.lots, [{ batch_id: 910001, scope: 'lot', counted: 5, seen: 5 }, { batch_id: 920001, scope: 'lot', counted: 2, seen: 4 }], 'both dates come back after a reload')
    assert.ok(read.queries.some(sql => /inventory_check_lot_lines/.test(sql.sql || sql)), 'read by the lot-lines table')
    assert.ok(!read.queries.some(sql => /recorded_ordinary|inventory_movements m WHERE m.product_id = wanted.value AND m.created_at >= newest/.test(sql.sql || sql) && /recorded_ordinary/.test(sql.sql || sql)), 'and no stock ledger')
    setSwitch({ ic_simple: 'on', ic_fix_stock: 'on', ic_wired: 'on' })
    const off = await send(sessionsRoute, 'GET', '/overlay?branchId=1&ids=910001', undefined, COUNTER, { CACHE: kv })
    assert.equal(off.body.items.find(item => item.product_id === 910001).check.lots, undefined, 'OFF: the entry is exactly what it was')
    // The overlay's own lot-lines statement (the join on the wanted ids) is not sent when OFF. The pending-lines statement names the table too, but only inside the fallback for an approval with no recorded
    // set (line_set_json NULL: made by a Worker that does not know the column), where the engine's own dated rule applies; SQLite evaluates that branch for such a row alone.
    assert.ok(!off.queries.some(sql => /JOIN inventory_check_lot_lines l ON l\.product_id = wanted\.value/.test(sql.sql || sql)), 'OFF: the lot-lines table is not read by the overlay')
    assert.ok(read.queries.some(sql => /JOIN inventory_check_lot_lines l ON l\.product_id = wanted\.value/.test(sql.sql || sql)), 'and ON reads it by that statement (the control: the pattern finds the statement)')
  })

  await check('alerts: a differing lot count tells the approvers once, a matching one tells nobody, a replaced approval is told as rejected, a replay announces nothing', async () => {
    reset(); twoLots(); on()
    const { getDb } = load(path.join(__dirname, '../src/lib/db.ts'))
    const { createInventoryCheckLotSubmission } = load(path.join(__dirname, '../src/lib/inventoryCheckSessions.ts'))
    const { inventoryCheckDigest } = load(path.join(__dirname, '../src/lib/inventoryCheckSessions.ts'))
    const handle = getDb({ DB: binding() })
    planTier.__resetPlanTierCacheForTests()
    const who = { id: COUNTER, tokenHash: await inventoryCheckDigest(`token-${COUNTER}`) }
    const told = []
    const options = { approvals: true, maxLines: 60, maxLinesPerProduct: 50, onApprovalCreated: async created => { told.push(['created', created.sessionId]) }, onApprovalsReplaced: async replaced => { told.push(['replaced', ...replaced.sessionIds]) } }
    const matching = await createInventoryCheckLotSubmission(handle, who, explained({ branchId: 1, requestId: 'alert-request-01', lines: [lotLine(910001, [lot(910001, 5, 5), lot(920001, 4, 4)])] }), options)
    assert.equal(matching.created, true); assert.deepEqual(told, [], 'counts that match stock queue nothing and tell nobody')
    const first = await createInventoryCheckLotSubmission(handle, who, explained({ branchId: 1, requestId: 'alert-request-02', lines: [lotLine(910001, [lot(910001, 4, 5), lot(920001, 4, 4)])] }), options)
    assert.deepEqual(told, [['created', first.item.id]], 'a differing count is announced once, by its session')
    const second = await createInventoryCheckLotSubmission(handle, who, explained({ branchId: 1, requestId: 'alert-request-03', lines: [lotLine(910001, [lot(910001, 3, 5), lot(920001, 4, 4)])] }), options)
    assert.ok(told.some(entry => entry[0] === 'replaced' && entry[1] === first.item.id), 'the replaced approval is announced as replaced')
    assert.ok(told.some(entry => entry[0] === 'created' && entry[1] === second.item.id), 'and the newer count as created')
    const size = told.length
    const replay = await createInventoryCheckLotSubmission(handle, who, explained({ branchId: 1, requestId: 'alert-request-03', lines: [lotLine(910001, [lot(910001, 3, 5), lot(920001, 4, 4)])] }), options)
    assert.equal(replay.created, false); assert.equal(told.length, size, 'a replay announces nothing')
    planTier.__resetPlanTierCacheForTests()
  })
  await check('N3 + N5: wired only (ic_lot_counts OFF) the caps are sent AND enforced: lines and products; 40 plain products go on Free, 41 are refused with their own code, Paid keeps 500; a plain line costs 1 against the line cap (M06)', async () => {
    reset(); setSwitch({ ic_simple: 'on', ic_fix_stock: 'on', ic_wired: 'on' })
    const free = { PLAN_TIER: 'free' }, paid = { PLAN_TIER: 'paid' }
    planTier.__resetPlanTierCacheForTests(); const freeLimits = planTier.getPlanLimits(free); planTier.__resetPlanTierCacheForTests(); const paidLimits = planTier.getPlanLimits(paid); planTier.__resetPlanTierCacheForTests()
    assert.equal(freeLimits.inventoryCheckProductsPerSubmission, 40); assert.equal(paidLimits.inventoryCheckProductsPerSubmission, 500)
    const cache = () => { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async k => { m.delete(k) }, list: async () => ({ keys: [] }) } }
    for (const [env, limits] of [[free, freeLimits], [paid, paidLimits]]) {
      planTier.__resetPlanTierCacheForTests()
      const told = await send(sessionsRoute, 'GET', '/overlay?branchId=1&summary=0&ids=910001', undefined, COUNTER, { ...env, CACHE: cache() })
      planTier.__resetPlanTierCacheForTests()
      assert.equal(told.status, 200, JSON.stringify(told.body))
      assert.equal(told.body.capabilities.lotLinesPerSubmission, limits.inventoryCheckLotLinesPerSubmission, 'wired only: the line cap is sent although the lot switch is off')
      assert.equal(told.body.capabilities.productsPerSubmission, limits.inventoryCheckProductsPerSubmission, 'and the product cap')
      assert.equal(told.body.capabilities.lotCounts, undefined, 'the lot switch is still off: no per-date capability')
    }
    const seed = count => { for (let n = 0; n < count; n++) { const id = 975000 + n; db.prepare('INSERT OR IGNORE INTO products(id,name,stock_quantity) VALUES(?,?,5)').run(id, 'Plain ' + n); db.prepare('INSERT OR IGNORE INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,5)').run(id); db.prepare('INSERT OR IGNORE INTO product_batches(id,variant_product_id,batch_key,received_at,is_active) VALUES(?,?,?,?,1)').run(id, id, 'plain-' + id, '2026-10-19'); db.prepare('INSERT OR IGNORE INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,1,5)').run(id) } }
    seed(41)
    const plain = count => Array.from({ length: count }, (_, n) => line(975000 + n, 5, { seenQuantity: 5, checked: true }))
    const before = metadata()
    const over = await lotSubmit(plain(41), { requestId: 'plain-over-cap-01' }, COUNTER, free)
    assert.equal(over.status, 400); assert.equal(over.body.code, 'inventory_check_too_many_products'); assert.deepEqual(metadata(), before, 'a refused submission writes nothing')
    assert.ok(over.queries.length <= 6, 'refused before any line is read (' + over.queries.length + ' statements)')
    assert.equal((await lotSubmit(plain(40), { requestId: 'plain-fits-cap-01' }, COUNTER, free)).status, 201, 'exactly the cap goes')
    assert.equal((await lotSubmit(plain(41), { requestId: 'plain-paid-cap-01' }, COUNTER, paid)).status, 201, 'Paid carries it')
    // M06: the writer counts a plain line as ONE against the line cap (the page counts it the same way): called with its own small limits, 3 plain lines are over a cap of 2.
    reset(); setSwitch({ ic_simple: 'on', ic_fix_stock: 'on', ic_wired: 'on' }); seed(3)
    const { getDb } = load(path.join(__dirname, '../src/lib/db.ts'))
    const { createInventoryCheckLotSubmission, inventoryCheckDigest } = load(path.join(__dirname, '../src/lib/inventoryCheckSessions.ts'))
    const handle = getDb({ DB: binding() })
    const who = { id: COUNTER, tokenHash: await inventoryCheckDigest('token-' + COUNTER) }
    const limits = { maxLines: 2, maxProducts: 500, maxLinesPerProduct: 50 }
    await assert.rejects(() => createInventoryCheckLotSubmission(handle, who, explained({ branchId: 1, requestId: 'plain-three-01', lines: plain(3) }), limits), error => error.code === 'inventory_check_too_many_lines' && error.status === 400, 'three plain lines cost 3 against a cap of 2')
    const two = await createInventoryCheckLotSubmission(handle, who, explained({ branchId: 1, requestId: 'plain-two-001', lines: plain(2) }), limits)
    assert.equal(two.created, true, 'two plain lines fit a cap of 2')
    await assert.rejects(() => createInventoryCheckLotSubmission(handle, who, explained({ branchId: 1, requestId: 'plain-prod-001', lines: plain(3) }), { ...limits, maxLines: 100, maxProducts: 2 }), error => error.code === 'inventory_check_too_many_products', 'the product cap is its own refusal')
    planTier.__resetPlanTierCacheForTests()
  })
}

// ---- a count is one total per product (owner A203): a line may carry the typed total AND its dates, which must add up to it -------------------------------------------------------
async function totalMain() {
  const on = () => setSwitch({ ic_simple: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on' })
  // 910001 holds 2 + 6 + 8 = 16 on three received dates.
  const A = 910001, B = 920001, C = 930001
  const shelf = () => {
    reset(); twoLots(910001, B, 6); twoLots(910001, C, 8)
    db.prepare('UPDATE branch_batch_stock SET quantity=2 WHERE batch_id=? AND branch_id=1').run(A)
    db.prepare('UPDATE branch_stock SET quantity=16 WHERE product_id=910001 AND branch_id=1').run()
    db.prepare('UPDATE products SET stock_quantity=16 WHERE id=910001').run()
    on()
  }
  const dates = (a, b, c) => [lot(A, a, 2), lot(B, b, 6), lot(C, c, 8)]
  const both = (total, lots, seen = 16) => lotLine(910001, lots, { countedQuantity: total, seenQuantity: seen })
  const counted = () => lotLines().map(row => row.counted_quantity)
  const refused = async (lines, status, code, over = {}) => {
    const before = metadata(), stock = physical(), written = lotLines()
    const response = await lotSubmit(lines, over)
    assert.equal(response.status, status, JSON.stringify(response.body)); assert.equal(response.body.code, code, JSON.stringify(response.body))
    assert.deepEqual(metadata(), before); assert.deepEqual(physical(), stock); assert.deepEqual(lotLines(), written)
    return response.body
  }

  await check('total + dates that add up: stored as the total against the branch, one row per date; no statement more than dates alone', async () => {
    shelf()
    const alone = await lotSubmit([lotLine(910001, dates(1, 6, 8))])
    assert.equal(alone.status, 201, 'dates only, as an open old page sends them')
    const statements = alone.queries.length
    shelf()
    const stock = physical()
    const response = await lotSubmit([both(15, dates(1, 6, 8))])
    assert.equal(response.status, 201, JSON.stringify(response.body))
    assert.deepEqual(itemOf(910001), { state: 'issue', counted_quantity: 15, baseline_quantity: 16, reason: itemOf(910001).reason })
    assert.deepEqual(counted(), [1, 6, 8]); assert.deepEqual(physical(), stock)
    assert.equal(response.queries.length, statements)
  })

  await check('dates that do not add up to the typed total: 400 naming the product, and nothing of the whole request is written', async () => {
    shelf()
    for (const lots of [dates(1, 6, 7), dates(2, 6, 8)]) {
      const body = await refused([both(15, lots), line(910002, 5, { seenQuantity: 5 })], 400, 'inventory_check_dates_not_total')
      assert.deepEqual(body.productIds, [910001])
    }
    await refused([both(15, [{ batchId: 0, scope: 'branch', counted: 15, seen: 16 }])], 400, 'inventory_check_invalid_request')
    await refused([both(15, [lot(A, 15, 2)])], 409, 'inventory_check_lots_incomplete')
    await refused([both(15, dates(1, 6, 8), 17)], 409, 'inventory_check_stock_changed')
    await refused([lotLine(910001, dates(1, 6, 8), { countedQuantity: 15 })], 400, 'inventory_check_invalid_request')
  })

  await check('a matching total with other dates is a difference; decimals add up; a repeat writes once and another total under the same id is refused', async () => {
    shelf()
    const differs = await lotSubmit([both(16, dates(3, 5, 8))])
    assert.equal(differs.status, 201, JSON.stringify(differs.body)); assert.equal(itemOf(910001).state, 'issue')
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inventory_check_approvals WHERE status='pending'").get().n, 1)
    const written = lotLines(), after = metadata()
    const replay = await lotSubmit([both(16, dates(3, 5, 8))])
    assert.equal(replay.status, 200); assert.equal(replay.body.created, false)
    assert.deepEqual(lotLines(), written); assert.deepEqual(metadata(), after)
    await refused([both(15, dates(2, 5, 8))], 409, 'inventory_check_request_reused')
    reset(); twoLots(); on()
    const small = await lotSubmit([lotLine(910001, [lot(910001, 0.1, 5), lot(920001, 0.2, 4)], { countedQuantity: 0.3, seenQuantity: 9 })])
    assert.equal(small.status, 201, JSON.stringify(small.body)); assert.equal(itemOf(910001).counted_quantity, 0.3)
  })

  await check('a counter who sees no stock: the total and its dates, the same rule, seen read at the write', async () => {
    shelf()
    const blind = total => lotLine(910001, [lot(A, 1), lot(B, 6), lot(C, 8)], { countedQuantity: total })
    const wrong = await lotSubmit([blind(14)], {}, BLIND)
    assert.equal(wrong.status, 400); assert.equal(wrong.body.code, 'inventory_check_dates_not_total'); assert.deepEqual(lotLines(), [])
    const right = await lotSubmit([blind(15)], {}, BLIND)
    assert.equal(right.status, 201, JSON.stringify(right.body))
    assert.equal(itemOf(910001).counted_quantity, 15); assert.equal(itemOf(910001).baseline_quantity, 16)
    assert.deepEqual(lotLines().map(row => row.seen_source), ['write', 'write', 'write'])
  })
}

lotMain().then(totalMain).then(() => { console.log(`PASS test-inventory-check-lot-counts-http: ${groups} groups`) }).catch(error => { console.error(error); process.exit(1) })
