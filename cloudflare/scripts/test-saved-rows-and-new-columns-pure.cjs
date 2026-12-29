'use strict'
// Some undo records keep whole rows (SELECT *) and compare them with today's rows before they change anything. A column a later migration adds to such a table
// is not in the saved rows. Rule: a column the saved rows did not know is not compared; every column they know still is.
//   1. The guard: the tables whose rows are kept whole, by name. A migration that adds a column to one of them fails here until the column is listed in DECIDED,
//      so that somebody decided what it is.
//   2. A merge and a stock-in session saved before EVERY one of those tables got a new, filled column: undo, redo and undo again complete and give back the same.
//   3. A change in a column the saved rows know is still refused, and writes nothing.
// Run (from cloudflare/): node scripts/test-saved-rows-and-new-columns-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const w = require('./harness/merge-group-world.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { openDb } = require('./harness/d1compat.cjs')

// Every table whose whole rows an undo record keeps and compares: a merge (lib/undoAppliers.ts mergeFingerprintReads) and a stock-in session (lib/stockSession.ts
// REPLAY_WHOLE_ROW_KEYS). Not in the list, checked on 28 Dec 2026: returns (a revision and named values are compared), fees and the rows of a removed product
// (compared and written back by the columns that were saved), sales (a revision; only the added-items records of 4 and 5 Sep 2026 kept the whole sale, and
// migration 0263 already ended their undo).
const WHOLE_ROW_TABLES = [
  'branch_batch_stock', 'branch_stock', 'damaged_stock_lots', 'inventory_movements', 'product_batches', 'product_cost_entries', 'product_images', 'products',
  'promotion_rules', 'promotions', 'return_item_batch_allocations', 'return_items', 'return_replacement_items', 'rfid_events', 'rfid_session_items', 'rfid_tags',
  'sale_item_batch_allocations', 'sale_items', 'stock_session_members', 'stock_transfers',
]
// Every column added to these tables since records began to keep whole rows (5 Sep 2026, when 0118 was the newest migration), each a decision:
//   'described'  says something about a row; no undo or redo writes it, so it keeps its value. Nothing more to do.
//   'state'      a later action sets it and an undo must not run over it: list it in RECEIPT_STATE_COLUMNS (lib/undoAppliers.ts) and test the refusal.
// A column an undo has to put back needs more than this list: teach the undo, with a test of a record saved before the column.
// 0180 is the second start: by then the tables created after 0118 were there.
const STARTS = [118, 180]
const DECIDED = {
  'damaged_stock_lots.condition_tag': 'described', 'damaged_stock_lots.source': 'described', 'damaged_stock_lots.unit_cost_usd': 'described',
  'inventory_movements.free_quantity': 'described', 'inventory_movements.addressed_branch_name': 'described',
  // Why a removal happened (0343). A merge writes it only on rows it makes itself, a stock-in session never, and a person may sort an old removal later.
  'inventory_movements.removal_kind': 'described',
  'product_batches.received_branch_name': 'described', 'product_batches.merge_deactivated_at': 'state',
  'product_cost_entries.previous_cost_usd': 'described',
  // Whatever sets or clears this key also changes a column the saved rows know (updated_at, stock, lots or movements), so a later review still stops the undo.
  'products.cost_review_key': 'described',
  'return_items.refund_snapshot_json': 'described', 'sale_items.pricing_snapshot_json': 'described', 'sale_items.added_operation_id': 'described',
  'stock_session_members.branch_name': 'described',
  'stock_transfers.receipt_id': 'described', 'stock_transfers.member_ordinal': 'described', 'stock_transfers.generation': 'described',
  'stock_transfers.from_branch_name': 'described', 'stock_transfers.to_branch_name': 'described',
}

const all = (db, sql) => db.prepare(sql).all().map((row) => ({ ...row }))
const columnsOf = (db, table) => all(db, `SELECT name FROM pragma_table_info('${table}')`).map((row) => row.name)
const source = (name) => fs.readFileSync(path.join(__dirname, '../src/lib', name), 'utf8')

let failed = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`, error) }
}

// The whole point: each table gets a column no saved row knows, with a value in every row.
function addColumnEverywhere(db) {
  for (const table of WHOLE_ROW_TABLES) db.exec(`ALTER TABLE ${table} ADD COLUMN added_later TEXT DEFAULT 'set'`)
}

const LINKED = `
  INSERT INTO inventory_movements (id,product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,total_cost_usd,reason,created_at)
    VALUES (700,10001,'Alternate A',1,'Shop','remove',1,2,2,'missing','2026-09-02 03:00:00'),(701,10000,'Keeper',1,'Shop','add',1,1,1,'received','2026-09-01 03:00:00');
  INSERT INTO sales (id,receipt_number,sale_status,branch_id,total_usd,subtotal_usd) VALUES (800,'R800','completed',1,5,5);
  INSERT INTO sale_items (id,sale_id,product_id,product_name,quantity,applied_price_usd,total_usd,branch_id) VALUES (900,800,10001,'Alternate A',1,5,5,1);`
const complete = (steps) => steps.length > 0 && steps.every((step) => step.ok) && steps.at(-1).complete === true
const show = (steps) => JSON.stringify(steps.map((step) => (step.ok ? step.complete : `${step.code}: ${step.message}`)))
const linkedRows = (db) => JSON.stringify(all(db, 'SELECT id,product_id,quantity,reason FROM inventory_movements WHERE id IN (700,701) ORDER BY id').concat(all(db, 'SELECT id,product_id,quantity,total_usd FROM sale_items WHERE id=900')))
async function merged(label) {
  const { d1, ids } = w.seedWorld({ lots: [{ qty: 1, cost: 1, date: '2026-09-05' }, { qty: 2, cost: 2, date: '2026-09-05' }, { qty: 3, cost: 3, date: '2026-09-06' }], extra: LINKED })
  const f = { d1, ...w.loadRoute(d1, true) }
  const before = w.businessState(d1.db) + linkedRows(d1.db)
  await w.applyGroup(d1, f, ids, label)
  const after = w.businessState(d1.db) + linkedRows(d1.db)
  assert.notEqual(after, before)
  assert.equal(all(d1.db, 'SELECT COUNT(*) AS n FROM product_batches WHERE merge_deactivated_at IS NOT NULL')[0].n, 1, 'the two lots of one day joined')
  assert.equal(all(d1.db, 'SELECT product_id FROM inventory_movements WHERE id=700')[0].product_id, 10000, 'the merge moved the linked movement')
  return { d1, f, before, after, state: () => w.businessState(d1.db) + linkedRows(d1.db) }
}
const refusedMerge = async (label, sql) => {
  const world = await merged(label)
  addColumnEverywhere(world.d1.db)
  w.seedStockFixture(world.d1.db, () => world.d1.db.exec(sql))
  const before = world.state()
  const steps = await w.groupAll(world.f, world.d1, 'undo')
  assert.deepEqual([steps.at(-1).ok, steps.at(-1).code], [false, 'undo_record_changed'], `${label}: ${show(steps)}`)
  assert.equal(world.state(), before, `${label}: a refused undo writes nothing`)
}

async function main() {
  await check('the tables whose rows are kept whole are exactly the listed ones', async () => {
    const { d1 } = w.seedWorld({ lots: [{ qty: 1, cost: 1, date: '2026-09-05' }] })
    const { undo } = w.loadRoute(d1, true)
    const merge = [...(await undo.mergeReplayColumns({ prepare: (sql) => ({ all: async (params) => d1.db.prepare(sql).all(Object.fromEntries(Object.entries(params).map(([key, value]) => [`@${key}`, value]))) }) })).keys()]
    const session = source('stockSession.ts')
    const keys = /const REPLAY_WHOLE_ROW_KEYS = \[([^\]]+)\] as const/.exec(session)[1].match(/\w+/g)
    const pinned = /function pinnedReplayState[\s\S]+?\n\}/.exec(session)[0]
    assert.deepEqual([...pinned.matchAll(/json_extract\(\$\{x\},'\$\.(\w+)'\)/g)].map((hit) => hit[1]).sort(), [...keys].sort(), 'a session compares whole exactly the rows it lists')
    const tables = keys.map((key) => new RegExp(`\\n  ${key}: \\['(\\w+)'`).exec(session)[1])
    assert.deepEqual([...new Set([...merge, ...tables])].sort(), WHOLE_ROW_TABLES, 'a new table here also belongs into this list')
  })

  await check('every column added to them since then was decided on', () => {
    const now = openDb(loadAll()).db
    const added = [...new Set(STARTS.flatMap((through) => {
      const then = openDb(loadAll({ through })).db
      return WHOLE_ROW_TABLES.flatMap((table) => { const known = columnsOf(then, table); return known.length ? columnsOf(now, table).filter((column) => !known.includes(column)).map((column) => `${table}.${column}`) : [] })
    }))]
    const undecided = added.filter((name) => !Object.hasOwn(DECIDED, name))
    assert.deepEqual(undecided, [], `Undo records saved before this release keep whole rows without ${undecided.join(', ')}. Decide in DECIDED (top of this file) what each one is.`)
    assert.deepEqual(Object.keys(DECIDED).filter((name) => !added.includes(name)), [], 'a decision about a column that does not exist')
    const state = /const RECEIPT_STATE_COLUMNS: readonly string\[\] = \[([^\]]*)\]/.exec(source('undoAppliers.ts'))[1].match(/\w+/g)
    assert.deepEqual(Object.entries(DECIDED).filter(([name, what]) => (what === 'state') !== state.includes(name.split('.')[1])), [], 'a state column is listed in RECEIPT_STATE_COLUMNS, a described one is not')
  })

  await check('a merge saved before the new columns: undo, redo and undo again complete, and give everything back', async () => {
    const world = await merged('merge before new columns')
    addColumnEverywhere(world.d1.db)
    for (const [direction, expected] of [['undo', world.before], ['redo', world.after], ['undo', world.before]]) {
      const steps = await w.groupAll(world.f, world.d1, direction)
      assert.ok(complete(steps), `${direction}: ${show(steps)}`)
      assert.equal(world.state(), expected, direction)
    }
  })

  await check('a merge whose saved rows know removal_kind: an old loss sorted later is no later activity, undo, redo and undo again complete', async () => {
    const world = await merged('a loss sorted after the merge')
    const kind = () => all(world.d1.db, 'SELECT removal_kind FROM inventory_movements WHERE id = 700')[0].removal_kind
    assert.equal(kind(), null)
    world.d1.db.exec("UPDATE inventory_movements SET removal_kind = 'lost' WHERE id = 700")
    for (const [direction, expected] of [['undo', world.before], ['redo', world.after], ['undo', world.before]]) {
      const steps = await w.groupAll(world.f, world.d1, direction)
      assert.ok(complete(steps), `${direction}: ${show(steps)}`)
      assert.deepEqual([world.state(), kind()], [expected, 'lost'], direction)
    }
  })

  await check('a merge: a change in a column the saved rows know is still refused, in the product, the lot and the linked rows', async () => {
    await refusedMerge('a lot note changed', "UPDATE product_batches SET notes = 'edited after the merge' WHERE id = 99001")
    await refusedMerge('a linked movement changed', "UPDATE inventory_movements SET quantity = 5 WHERE id = 700")
    await refusedMerge('a linked sale line changed', "UPDATE sale_items SET quantity = 2 WHERE id = 900")
    await refusedMerge('a lot a later merge folded', "UPDATE product_batches SET merge_deactivated_at = '2026-12-28 00:00:00' WHERE id = 99001")
  })

  const { fixture, loadStockSession, user, receiveRequest } = require('./test-stock-session-atomic.cjs')
  const session = async (key) => {
    const f = fixture()
    const request = receiveRequest(key, 3.5)
    request.items.push({ line_id: 'new-line', kind: 'create_receive', quantity: 2.5, unit_cost_usd: 1.25, product: { name: 'New cream', barcode: 'CREAM', cost_price_usd: 1.25 } })
    const receipt = await loadStockSession().commitStockSession(f.env, user, request)
    const state = () => JSON.stringify([all(f.sql, 'SELECT id,stock_quantity,is_active FROM products ORDER BY id'), all(f.sql, 'SELECT id,is_active,received_quantity,unit_cost_usd FROM product_batches ORDER BY id'),
      all(f.sql, 'SELECT product_id,branch_id,quantity FROM branch_stock ORDER BY product_id,branch_id'), all(f.sql, 'SELECT batch_id,branch_id,quantity FROM branch_batch_stock ORDER BY batch_id,branch_id')])
    const received = state()
    addColumnEverywhere(f.sql)
    // The deploy starts a new Worker: a fresh module, so no column list is remembered.
    const later = loadStockSession()
    const press = (direction, generation) => later.replayStockSession(f.env, user, direction, receipt.actionHistoryId, generation, JSON.parse(f.sql.prepare('SELECT undo_payload FROM action_history WHERE id=?').get(receipt.actionHistoryId).undo_payload))
    return { f, state, received, press }
  }
  await check('a stock-in session saved before the new columns: undo, redo and undo again complete', async () => {
    const { state, received, press } = await session('new-columns-session-1')
    await press('undo', 0)
    const undone = state()
    assert.notEqual(undone, received)
    await press('redo', 1)
    assert.equal(state(), received)
    await press('undo', 2)
    assert.equal(state(), undone)
  })
  await check('a stock-in session: a change in a column the saved rows know is still refused', async () => {
    const { f, state, press } = await session('new-columns-session-2')
    f.sql.exec("UPDATE inventory_movements SET quantity = quantity + 1 WHERE id = (SELECT movement_id FROM stock_session_members ORDER BY line_id LIMIT 1)")
    const before = state()
    await assert.rejects(press('undo', 0))
    assert.equal(state(), before)
  })

  process.exitCode = failed ? 1 : 0
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
