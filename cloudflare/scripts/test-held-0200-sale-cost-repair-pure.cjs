// Companion for ops/scripts/migration/held/0314_sale_cost_on_hand_repair.sql and
// ops/scripts/audit/sale-cost-on-hand-audit.sql (U-cost Part B, owner decision
// 2026-09-26: past sale lines whose recorded cost came from the buggy catalog
// average get the cost of the stock on hand when they were sold).
//
// Real migrated SQLite (node:sqlite via harness/d1compat.cjs): the chain
// through 0194, a pre-0195 history seeded with the writers' statement shapes,
// then 0195 and the held 0200 exactly as written. Fixtures distinguish the method from
// the two plausible wrong ones -- today's corrected catalog average, and
// weighting by TODAY's on-hand quantities -- and each transition is checked
// for double-apply and reversal:
//   1. Text: LF-only; the plan is byte-identical in the migration and every
//      audit statement; the audit is SELECT-only and writes nothing.
//   2. Buckets: repair / already_correct / ledger_unverified, and the lines
//      that did not come from the buggy average (hand-typed, pre-era) are not
//      candidates at all.
//   3. Apply: backup first; ONLY sale_items.cost_price_usd and copied
//      return_items.cost_price_usd move; revenue, quantities, statuses,
//      receipts, movements, products byte-identical; the cost delta equals the
//      audit's D.
//   4. Double-apply: the plan finds nothing left to repair.
//   5. Recovery (the header's statements, verbatim): byte-identical cost
//      columns, and a line edited after 0200 is left alone.
//   6. Held: the file is NOT in cloudflare/migrations (a deploy applies every
//      waiting file there); its number sorts after every chain file that
//      touches a table it reads or writes (0195 among them), so moving it in
//      unchanged runs it after all of them. It need not be the last file: a
//      chain file numbered above it must preserve repair inputs and abort
//      guards; structurally independent additions also require both orders
//      to preserve the full populated schema, rows and repair outcomes.
//   7. Owner-run audit: every command in the header is --command (never
//      --file), and each one cut from the audit file is exactly that audit
//      statement and runs, returning the numbers the header says to read.
//
// Run (from cloudflare/): node scripts/test-held-0200-sale-cost-repair-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const migrationsDir = path.resolve(__dirname, '../migrations')
const heldDir = path.resolve(__dirname, '../../ops/scripts/migration/held')
const heldName = '0314_sale_cost_on_hand_repair.sql'
const migrationText = fs.readFileSync(path.join(heldDir, heldName), 'utf8')
const migration0195 = fs.readFileSync(path.join(migrationsDir, '0195_catalog_cost_on_hand.sql'), 'utf8')
const auditText = fs.readFileSync(path.resolve(__dirname, '../../ops/scripts/audit/sale-cost-on-hand-audit.sql'), 'utf8')
  // SELECT-only and outside the eol=lf rule: a fresh autocrlf checkout may give it CRLF.
  .replace(/\r\n/g, '\n')

let checks = 0
function check(name, fn) {
  try { fn(); checks++; console.log(`PASS ${name}`) }
  catch (error) { console.log(`FAIL ${name} - ${error.stack}`); process.exitCode = 1 }
}

const planOf = (text) => [...text.matchAll(/-- plan:begin\n([\s\S]*?)\n-- plan:stop\n/g)].map((m) => m[1])
// Audit statements: each "-- plan:begin ... ;" block, comments stripped.
const auditStatements = () => auditText.split(/\n(?=-- plan:begin\n)/).slice(1)
  .map((block) => block.slice(0, block.indexOf(';\n') + 1).trim())
const recoverySql = () => migrationText.split('\n-- Statements:\n')[1].split('\n-- The backup tables')[0]
  .split('\n').filter((l) => l.startsWith('--   ')).map((l) => l.slice(5)).join('\n')
const planSelect = (select) => `${planOf(migrationText)[0]}\n${select}`

function world() {
  const d1 = openDb(loadAll({ through: 194 }))
  const raw = d1.db
  for (const [id, name] of [[1, 'Shop'], [2, 'Warehouse']]) raw.prepare('INSERT OR IGNORE INTO branches(id, name) VALUES (?, ?)').run(id, name)
  let seq = 0
  const product = (stored) => Number(raw.prepare('INSERT INTO products(name, cost_price_usd, purchase_price_usd, cost_price_khr, is_active) VALUES (?, ?, ?, 0, 1)')
    .run(`P${++seq}`, stored, stored).lastInsertRowid)
  // A receipt: the lot and its batch-stamped stock_in movement (inventory.ts shape).
  const lot = (productId, cost, day, quantity, { movement = true } = {}) => {
    const at = `2026-09-${day} 08:00:00`
    const id = Number(raw.prepare(`INSERT INTO product_batches(variant_product_id, batch_key, is_active, unit_cost_usd, received_at, created_at, received_quantity, received_branch_id)
      VALUES (?, ?, 1, ?, ?, ?, ?, 1)`).run(productId, `k${++seq}`, cost, `2026-09-${day}`, at, quantity).lastInsertRowid)
    if (movement) raw.prepare(`INSERT INTO inventory_movements(product_id, branch_id, movement_type, quantity, unit_cost_usd, batch_id, created_at)
      VALUES (?, 1, 'stock_in', ?, ?, ?, ?)`).run(productId, quantity, cost, id, at)
    return id
  }
  const setStock = (lotId, quantity) => raw.prepare(`INSERT INTO branch_batch_stock(batch_id, branch_id, quantity) VALUES (?, 1, ?)
    ON CONFLICT(batch_id, branch_id) DO UPDATE SET quantity = excluded.quantity`).run(lotId, quantity)
  // A sale line as routes/sales.ts writes it: the line with its cost snapshot,
  // its 'sale' movement (reference_id = sale id; batch_id = the lot, or NULL on
  // a multi-lot line), and per-lot allocations for a multi-lot line.
  const sale = (productId, at, quantity, cost, { lotId = null, allocations = [], price = 20, status = 'completed', movement = true } = {}) => {
    const total = price * quantity
    const saleId = Number(raw.prepare(`INSERT INTO sales(receipt_number, created_at, subtotal_usd, total_usd, sale_status, branch_id)
      VALUES (?, ?, ?, ?, ?, 1)`).run(`R${++seq}`, at, total, total, status).lastInsertRowid)
    const lineId = Number(raw.prepare(`INSERT INTO sale_items(sale_id, product_id, product_name, quantity, applied_price_usd, applied_price_khr, cost_price_usd, cost_price_khr, total_usd, total_khr, branch_id, batch_id)
      VALUES (?, ?, 'x', ?, ?, 0, ?, 0, ?, 0, 1, ?)`).run(saleId, productId, quantity, price, cost, total, lotId).lastInsertRowid)
    if (movement) raw.prepare(`INSERT INTO inventory_movements(product_id, branch_id, movement_type, quantity, unit_cost_usd, unit_cost_khr, reference_id, batch_id, created_at)
      VALUES (?, 1, 'sale', ?, ?, 0, ?, ?, ?)`).run(productId, -quantity, cost, saleId, lotId, at)
    for (const [batchId, q] of allocations) raw.prepare(`INSERT INTO sale_item_batch_allocations(sale_item_id, batch_id, branch_id, quantity, released_quantity)
      VALUES (?, ?, 1, ?, 0)`).run(lineId, batchId, q)
    return { saleId, lineId }
  }
  return { d1, raw, product, lot, setStock, sale }
}

// Every column of every row, with each cost column's storage type.
function dump(raw, table, { without = [] } = {}) {
  return raw.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map((row) => {
    const out = {}
    for (const [key, value] of Object.entries(row)) if (!without.includes(key)) out[key] = value
    if ((table === 'sale_items' || table === 'return_items') && !without.includes('cost_type')) out.cost_type = raw.prepare(`SELECT typeof(cost_price_usd) t FROM ${table} WHERE id = ?`).get(row.id).t
    return out
  })
}
function assertIdentical(actual, expected, message) {
  assert.equal(actual.length, expected.length, `${message}: row count`)
  for (let i = 0; i < expected.length; i++) {
    for (const key of new Set([...Object.keys(expected[i]), ...Object.keys(actual[i])])) {
      assert.ok(Object.is(actual[i][key], expected[i][key]), `${message}: row ${expected[i].id} ${key} ${String(actual[i][key])} vs ${String(expected[i][key])}`)
    }
  }
}

function seed() {
  const w = world()
  const { raw, product, lot, setStock, sale } = w
  const ids = {}

  // P1, the owner's example. C (11.00) sold out before the line; 2 x 12.00 and
  // 8 x 12.50 on the shelf. Buggy: (11 + 12 + 12.5) / 3 = 11.8333. On hand:
  // 12.40. Today's corrected catalog figure (A 2, B 6 after later traffic,
  // what 0195 stores) is 12.375 -- not what the shelf held at the sale.
  const p1 = ids.p1 = product(11.8333)
  const c = lot(p1, 11, 17, 3), a = lot(p1, 12, 18, 2), b = lot(p1, 12.5, 19, 8)
  // s0 sells out C; it was recorded at the buggy figure too, and the shelf
  // then held 3 x 11 + 2 x 12 + 8 x 12.5 -> 12.0769.
  ids.s0 = sale(p1, '2026-09-20 09:00:00', 3, 11.8333, { lotId: c })
  ids.s1 = sale(p1, '2026-09-21 10:00:00', 1, 11.8333, { lotId: a })
  ids.s2 = sale(p1, '2026-09-22 10:00:00', 2, 11.8333, { lotId: b })
  // A restocking customer return of s1's line: return_items copies the line's cost.
  const retId = Number(raw.prepare(`INSERT INTO returns(return_number, sale_id, total_refund_usd, status, created_at) VALUES ('RT1', ?, 20, 'completed', '2026-09-23 09:00:00')`).run(ids.s1.saleId).lastInsertRowid)
  ids.returnCopied = Number(raw.prepare(`INSERT INTO return_items(return_id, sale_item_id, product_id, product_name, quantity, applied_price_usd, cost_price_usd, cost_price_khr, total_usd, return_to_stock, stock_action, branch_id, batch_id)
    VALUES (?, ?, ?, 'x', 1, 20, 11.8333, 0, 20, 1, 'restock', 1, ?)`).run(retId, ids.s1.lineId, p1, a).lastInsertRowid)
  raw.prepare(`INSERT INTO inventory_movements(product_id, branch_id, movement_type, quantity, unit_cost_usd, reference_id, batch_id, created_at)
    VALUES (?, 1, 'return', 1, 11.8333, ?, ?, '2026-09-23 09:00:00')`).run(p1, retId, a)
  // A return line whose cost was NOT copied from the line (typed): untouched.
  ids.returnTyped = Number(raw.prepare(`INSERT INTO return_items(return_id, sale_item_id, product_id, product_name, quantity, applied_price_usd, cost_price_usd, cost_price_khr, total_usd, return_to_stock, stock_action, branch_id)
    VALUES (?, ?, ?, 'x', 1, 20, 9.5, 0, 20, 0, 'none', 1)`).run(retId, ids.s2.lineId, p1).lastInsertRowid)
  setStock(c, 0); setStock(a, 2); setStock(b, 6)

  // P2, a multi-lot line (movement batch NULL, allocations 2 x D + 1 x E),
  // then a line after D sold out. s3: buggy (5 + 7) / 2 = 6 = on hand
  // (2 x 5 + 2 x 7) / 4 -> already correct. s4: buggy 6, on hand only E -> 7.
  const p2 = ids.p2 = product(6)
  const d = lot(p2, 5, 17, 2), e = lot(p2, 7, 18, 2)
  ids.s3 = sale(p2, '2026-09-20 11:00:00', 3, 6, { allocations: [[d, 2], [e, 1]] })
  ids.s4 = sale(p2, '2026-09-21 11:00:00', 1, 6, { lotId: e })
  setStock(d, 0); setStock(e, 0)

  // P3, a lot that holds stock but has no ledger event: its on-hand history
  // cannot be proven, so the line is reported, not repaired.
  const p3 = ids.p3 = product(3.5)
  const f = lot(p3, 3, 17, 4, { movement: false }), g = lot(p3, 4, 18, 4)
  sale(p3, '2026-09-19 09:00:00', 4, 3.5, { lotId: g })
  ids.s5 = sale(p3, '2026-09-20 09:00:00', 1, 3.5, { lotId: f })
  setStock(f, 3); setStock(g, 0)

  // P4, a hand-typed cost that is no formula's output: not a candidate.
  const p4 = ids.p4 = product(9.99)
  const h = lot(p4, 8, 17, 3); lot(p4, 10, 18, 3)
  ids.s6 = sale(p4, '2026-09-20 09:00:00', 1, 9.99, { lotId: h })
  raw.prepare('UPDATE branch_batch_stock SET quantity = 2 WHERE batch_id = ?').run(h)
  setStock(h, 2); setStock(h + 1, 3)

  // P5, the same buggy figure BEFORE a5a2169f went live: not a candidate.
  const p5 = ids.p5 = product(11.5)
  const i = lot(p5, 11, '09', 2); const j = lot(p5, 12, 10, 2)
  sale(p5, '2026-09-11 09:00:00', 2, 11.5, { lotId: i })
  ids.s7 = sale(p5, '2026-09-15 09:00:00', 1, 11.5, { lotId: j })
  setStock(i, 0); setStock(j, 1)

  // P6, a manual override (baseline = H6) then a later lot. Buggy set = the
  // later lot's 4 plus the override's 10 -> 7. On hand: the override prices
  // H6's 2 units at 10, I6's 1 unit at 4 -> (20 + 4) / 3 = 8.
  const p6 = ids.p6 = product(7)
  const h6 = lot(p6, 2, 17, 2)
  raw.prepare(`INSERT INTO product_cost_entries(product_id, cost_usd, source, baseline_batch_id, created_at) VALUES (?, 10, 'manual', ?, '2026-09-18 08:00:00')`).run(p6, h6)
  const i6 = lot(p6, 4, 19, 1)
  ids.s8 = sale(p6, '2026-09-20 09:00:00', 1, 7, { lotId: i6, movement: true })
  setStock(h6, 2); setStock(i6, 0)

  // P7, a lot whose ledger does not balance: an unstamped removal (no
  // batch_id) took one unit of L, so L holds 2 while its ledger says 3.
  const p7 = ids.p7 = product(9.5)
  const k = lot(p7, 9, 17, 3), l = lot(p7, 10, 18, 3)
  sale(p7, '2026-09-19 09:00:00', 3, 9.5, { lotId: k })
  raw.prepare(`INSERT INTO inventory_movements(product_id, branch_id, movement_type, quantity, unit_cost_usd, created_at) VALUES (?, 1, 'remove', -1, 10, '2026-09-19 12:00:00')`).run(p7)
  ids.s9 = sale(p7, '2026-09-20 09:00:00', 1, 9.5, { lotId: l })
  setStock(k, 0); setStock(l, 1)

  // P8, a received lot with no ledger event and nothing on hand today: it
  // balances (0 = 0) but its history is unknown -- it may have been on the
  // shelf at the sale -- so it is not proof.
  const p8 = ids.p8 = product(7)
  lot(p8, 6, 17, 2, { movement: false }); const o = lot(p8, 8, 18, 2)
  ids.s10 = sale(p8, '2026-09-20 09:00:00', 1, 7, { lotId: o })
  setStock(o, 1)

  // P9, a lot whose ledger balances but runs negative (its sale is ledgered
  // before its receipt): the timing is wrong somewhere, so it is not proof.
  const p9 = ids.p9 = product(4)
  const q = lot(p9, 3, 17, 2, { movement: false }); const r = lot(p9, 5, 17, 2)
  sale(p9, '2026-09-17 09:00:00', 2, 4, { lotId: q })
  raw.prepare(`INSERT INTO inventory_movements(product_id, branch_id, movement_type, quantity, unit_cost_usd, batch_id, created_at) VALUES (?, 1, 'stock_in', 2, 3, ?, '2026-09-17 10:00:00')`).run(p9, q)
  ids.s11 = sale(p9, '2026-09-20 09:00:00', 1, 4, { lotId: r })
  setStock(q, 0); setStock(r, 1)

  // 0195 as shipped; its apply time bounds the era.
  raw.exec(migration0195)
  raw.prepare("UPDATE catalog_cost_repair_0195_backup SET created_at = '2026-09-26 00:00:00'").run()
  return { ...w, ids, lots: { a, b } }
}

const buckets = (raw, kind = 'sale') => Object.fromEntries(raw.prepare(planSelect(`SELECT item_id, bucket, correct FROM classified WHERE kind = '${kind}'`)).all()
  .map((row) => [row.item_id, { bucket: row.bucket, correct: row.correct }]))

check('text: LF-only, one plan shared verbatim by the migration and every audit statement, audit SELECT-only', () => {
  assert.ok(!migrationText.includes('\r'), 'migration LF-only (held/*.sql is eol=lf)')
  const plans = [...planOf(migrationText), ...planOf(auditText)]
  assert.equal(planOf(migrationText).length, 1)
  assert.equal(planOf(auditText).length, 3, 'three audit statements')
  for (const plan of plans) assert.equal(plan, plans[0], 'plan text identical')
  const statements = auditStatements()
  assert.equal(statements.length, 3)
  for (const s of statements) {
    const body = s.replace(/--[^\n]*\n/g, '\n')
    assert.match(body.trim(), /^WITH\b/)
    assert.doesNotMatch(body, /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i, 'no writes')
  }
  const body = migrationText.split('\n').filter((l) => !l.startsWith('--')).join('\n')
  const at = (needle) => { const i = body.indexOf(needle); assert.ok(i > 0, needle); return i }
  const firstUpdate = at('\nUPDATE ')
  assert.ok(at('\nCREATE TABLE IF NOT EXISTS sale_cost_repair_0200 (') < at('\nINSERT OR IGNORE INTO sale_cost_repair_0200 (')
    && at('\nINSERT OR IGNORE INTO sale_cost_repair_0200 (') < firstUpdate
    && at('\nINSERT OR IGNORE INTO sale_cost_repair_0200_return_items (') < firstUpdate, 'backups before any UPDATE')
  const updates = [...body.matchAll(/\nUPDATE (\w+) SET (\w+) =/g)].map((m) => `${m[1]}.${m[2]}`)
  assert.deepEqual(updates, ['sale_items.cost_price_usd', 'return_items.cost_price_usd'], 'the only writes are the two cost columns')
  const writes = [...body.matchAll(/\n(INSERT(?: OR IGNORE)? INTO|UPDATE|DELETE FROM|REPLACE INTO|DROP \w+|ALTER TABLE) (\w+)/g)].map((m) => `${m[1]} ${m[2]}`)
  assert.deepEqual([...new Set(writes)], ['INSERT OR IGNORE INTO sale_cost_repair_0200_plan', 'INSERT OR IGNORE INTO sale_cost_repair_0200',
    'INSERT OR IGNORE INTO sale_cost_repair_0200_return_items', 'UPDATE sale_items', 'UPDATE return_items', 'INSERT INTO branches'], 'nothing else is written')
  const asserts = [...body.matchAll(/\nINSERT INTO branches\(name\) SELECT NULL WHERE /g)].map((m) => m.index)
  assert.ok(asserts.length >= 4 && asserts.every((i) => i > body.lastIndexOf('\nUPDATE ')), 'post assertions use the NOT NULL abort idiom, after the writes')
})

check('buckets: repair / already_correct / ledger_unverified; hand-typed and pre-era lines are not candidates; the audit writes nothing', () => {
  const { raw, ids } = seed()
  const before = raw.prepare('SELECT total_changes() n').get().n
  for (const s of auditStatements()) raw.prepare(s).all()
  assert.equal(raw.prepare('SELECT total_changes() n').get().n, before, 'audit statements change nothing')
  const got = buckets(raw)
  assert.deepEqual(got[ids.s0.lineId], { bucket: 'repair', correct: 12.0769 }, 'C still on hand: (3 x 11 + 2 x 12 + 8 x 12.5) / 13')
  assert.deepEqual(got[ids.s1.lineId], { bucket: 'repair', correct: 12.4 }, 'owner example: (2 x 12 + 8 x 12.5) / 10 on the shelf at the sale')
  assert.deepEqual(got[ids.s2.lineId], { bucket: 'repair', correct: 12.4444 }, 'next day: (1 x 12 + 8 x 12.5) / 9')
  assert.deepEqual(got[ids.s3.lineId], { bucket: 'already_correct', correct: 6 }, 'multi-lot line: the buggy mean equalled the shelf')
  assert.deepEqual(got[ids.s4.lineId], { bucket: 'repair', correct: 7 }, 'after the multi-lot line (allocations) D is empty')
  assert.deepEqual(got[ids.s5.lineId], { bucket: 'ledger_unverified', correct: 4 }, 'a lot with no ledger event (its fallback would be G at 4): reported, not repaired')
  assert.deepEqual(got[ids.s9.lineId], { bucket: 'ledger_unverified', correct: 10 }, 'a lot whose ledger does not sum to its stock: reported, not repaired')
  assert.deepEqual(got[ids.s10.lineId], { bucket: 'ledger_unverified', correct: 8 }, 'a received lot with no ledger event: not proof even when it balances')
  assert.deepEqual(got[ids.s11.lineId], { bucket: 'ledger_unverified', correct: 5 }, 'a ledger that runs negative: not proof even when it balances')
  assert.deepEqual(got[ids.s8.lineId], { bucket: 'repair', correct: 8 }, 'override prices the 2 units it re-priced: (2 x 10 + 1 x 4) / 3')
  assert.equal(got[ids.s6.lineId], undefined, 'hand-typed cost: not a candidate')
  assert.equal(got[ids.s7.lineId], undefined, 'before a5a2169f: not a candidate')
  // Discriminating controls: the plausible wrong methods give other figures.
  const today = raw.prepare('SELECT cost_price_usd c FROM products WHERE id = ?').get(ids.p1).c
  assert.equal(today, 12.375, "today's corrected catalog cost, today's quantities: (2 x 12 + 6 x 12.5) / 8")
  assert.ok(today !== 12.4 && today !== 12.4444, "today's corrected average is NOT the shelf at either sale")
  const summaryRows = raw.prepare(auditStatements()[0]).all()
  assert.deepEqual(summaryRows.map((r) => r.bucket), ['repair', 'window', 'returns_sale_linked', 'returns_walk_in', 'ledger_unverified',
    'needs_owner_review', 'after_window', 'already_correct'], 'every bucket listed, in order, even when empty')
  const summary = Object.fromEntries(summaryRows.map((r) => [r.bucket, r]))
  assert.equal(summary.repair.lines, 5)
  assert.equal(summary.ledger_unverified.lines, 7, 's5, s9, s10, s11, the two unnamed earlier sales of P3 and P9, and the earlier sale of P7 -- its estimate equals its recorded cost, but an unreconciled ledger proves neither')
  assert.equal(summary.returns_sale_linked.lines, 1, 'the copied return line')
  assert.equal(summary.window.lines + summary.returns_walk_in.lines + summary.needs_owner_review.lines + summary.after_window.lines, 0)
  assert.deepEqual(buckets(raw, 'return'), { [ids.returnCopied]: { bucket: 'returns_sale_linked', correct: 12.4 } }, 'the typed return line is not listed')
  assert.equal(summary.repair.cost_delta_usd, Math.round((3 * (12.0769 - 11.8333) + (12.4 - 11.8333) + 2 * (12.4444 - 11.8333) + (7 - 6) + (8 - 7)) * 10000) / 10000)
  const effect = raw.prepare(auditStatements()[2]).get()
  assert.equal(effect.return_lines, 1, 'one copied return line')
  assert.equal(effect.returned_cost_delta_usd, 0.5667)
})

check('apply: backup first, only the two cost columns move, revenue and everything else byte-identical, delta = D', () => {
  const { raw, ids } = seed()
  const D = raw.prepare(auditStatements()[0]).all().find((r) => r.bucket === 'repair').cost_delta_usd
  const tables = ['sales', 'returns', 'inventory_movements', 'products', 'product_batches', 'branch_batch_stock', 'sale_item_batch_allocations']
  const before = Object.fromEntries(tables.map((t) => [t, dump(raw, t)]))
  const itemsBefore = dump(raw, 'sale_items'), returnItemsBefore = dump(raw, 'return_items')
  const sums = () => raw.prepare(`SELECT COUNT(*) n, SUM(quantity) q, SUM(total_usd) t, SUM(applied_price_usd * quantity) p, SUM(cost_price_khr * quantity) k,
    ROUND(SUM(cost_price_usd * quantity), 4) c FROM sale_items`).get()
  const s0 = sums()
  raw.exec(migrationText)
  const s1 = sums()
  assert.deepEqual([s1.n, s1.q, s1.t, s1.p, s1.k], [s0.n, s0.q, s0.t, s0.p, s0.k], 'count, quantity, revenue, price, KHR cost unchanged')
  assert.equal(Math.round((s1.c - s0.c) * 10000) / 10000, D, 'the cost total moved by exactly D')
  assert.equal(raw.prepare('SELECT ROUND(SUM(quantity * (new_cost_price_usd - old_cost_price_usd)), 4) d FROM sale_cost_repair_0200').get().d, D)
  for (const t of tables) assertIdentical(dump(raw, t), before[t], `${t} byte-identical`)
  assertIdentical(dump(raw, 'sale_items', { without: ['cost_price_usd', 'cost_type'] }), itemsBefore.map(({ cost_price_usd, cost_type, ...r }) => r), 'sale_items: every other column identical')
  assertIdentical(dump(raw, 'return_items', { without: ['cost_price_usd', 'cost_type'] }), returnItemsBefore.map(({ cost_price_usd, cost_type, ...r }) => r), 'return_items: every other column identical')
  const cost = (table, id) => raw.prepare(`SELECT cost_price_usd c FROM ${table} WHERE id = ?`).get(id).c
  assert.deepEqual([ids.s0, ids.s1, ids.s2, ids.s3, ids.s4, ids.s5, ids.s6, ids.s7, ids.s8, ids.s9, ids.s10, ids.s11].map((s) => cost('sale_items', s.lineId)),
    [12.0769, 12.4, 12.4444, 6, 7, 3.5, 9.99, 11.5, 8, 9.5, 7, 4], 'only the repair bucket moved')
  assert.equal(cost('return_items', ids.returnCopied), 12.4, 'copied return line follows its sale line')
  assert.equal(cost('return_items', ids.returnTyped), 9.5, 'typed return cost untouched')
  assert.deepEqual(raw.prepare('SELECT sale_item_id, old_cost_price_usd o, new_cost_price_usd n FROM sale_cost_repair_0200 ORDER BY sale_item_id').all().map((r) => [r.sale_item_id, r.o, r.n]),
    [[ids.s0.lineId, 11.8333, 12.0769], [ids.s1.lineId, 11.8333, 12.4], [ids.s2.lineId, 11.8333, 12.4444], [ids.s4.lineId, 6, 7], [ids.s8.lineId, 7, 8]])
  // Double-apply: the plan finds nothing further to repair.
  assert.equal(Object.values(buckets(raw)).filter((b) => b.bucket === 'repair').length, 0, 'second run: nothing to repair')
  const after = Object.fromEntries(raw.prepare(auditStatements()[0]).all().map((r) => [r.bucket, r.lines]))
  assert.deepEqual([after.repair, after.window, after.returns_sale_linked, after.returns_walk_in], [0, 0, 0, 0], 'audit after: nothing left to rewrite')
  assert.equal(after.ledger_unverified, 7, 'review buckets unchanged')
  // Re-running the whole file changes nothing at all, backup tables included.
  const snap = () => Object.fromEntries([...['sale_items', 'return_items', ...tables].map((t) => [t, dump(raw, t)]),
    ...['sale_cost_repair_0200', 'sale_cost_repair_0200_return_items'].map((t) => [t, raw.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()]),
    ['plan', raw.prepare('SELECT * FROM sale_cost_repair_0200_plan ORDER BY kind, item_id').all()]])
  const once = snap()
  raw.exec(migrationText)
  assert.deepEqual(snap(), once, 'second exec of the file: every table identical')
})

check('recovery: the header statements restore both cost columns byte-identical; a line changed after 0200 is left alone', () => {
  const { raw, ids } = seed()
  const itemsBefore = dump(raw, 'sale_items'), returnItemsBefore = dump(raw, 'return_items')
  raw.exec(migrationText)
  raw.exec(recoverySql())
  assertIdentical(dump(raw, 'sale_items'), itemsBefore, 'sale_items restored exactly')
  assertIdentical(dump(raw, 'return_items'), returnItemsBefore, 'return_items restored exactly')
  raw.exec(recoverySql())
  assertIdentical(dump(raw, 'sale_items'), itemsBefore, 'recovery twice: still exact')

  const again = seed()
  again.raw.exec(migrationText)
  again.raw.prepare('UPDATE sale_items SET cost_price_usd = 99 WHERE id = ?').run(again.ids.s2.lineId)
  const preview = migrationText.split('Preview:\n')[1].split('\n-- Statements:')[0].split('\n').map((l) => l.replace(/^--\s+/, '')).join(' ')
  assert.equal(Object.values(again.raw.prepare(preview).get())[0], 1, 'preview names the line changed since')
  again.raw.exec(recoverySql())
  assert.equal(again.raw.prepare('SELECT cost_price_usd c FROM sale_items WHERE id = ?').get(again.ids.s2.lineId).c, 99, 'a later edit is not reverted')
  assert.equal(again.raw.prepare('SELECT cost_price_usd c FROM sale_items WHERE id = ?').get(again.ids.s1.lineId).c, 11.8333, 'the rest is restored')
})

// SQL with every comment outside a string literal blanked. Literals are kept
// whole, so a '--' inside a quoted value cannot hide the statement after it.
const sqlCode = (text) => text.replace(/('(?:[^']|'')*')|--[^\n]*|\/\*[\s\S]*?\*\//g, (comment, literal) => literal ?? ' ')

// The tables a migration names: its SQL with comments and string literals
// blanked (a quoted name is data, e.g. the merge payload's '$.table' values).
const namedIn = (text) => {
  const sql = text.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
  return (table) => new RegExp(`\\b${table}\\b`, 'i').test(sql)
}

// A file made only of CREATE INDEX statements adds seek paths and cannot change
// a row or a column, so its position relative to the repair cannot interact
// with it (0196, 0207). Anything else that names a table still counts.
const indexOnly = (text) => {
  const statements = sqlCode(text).split(';').map((s) => s.trim()).filter(Boolean)
  return statements.length > 0 && statements.every((s) => /^CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(s))
}

// A file of CREATE INDEX statements plus read-only SELECT CASE ... json_extract assertions (0267 fees/credit
// indexes): the assertions read schema only, the indexes add seek paths, so no row or column changes.
const indexWithAssertionsOnly = (text) => {
  const statements = sqlCode(text).split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const isAssertion = (statement) => /^SELECT CASE WHEN /i.test(statement)
    && /THEN 1 ELSE json_extract\('\[\]', ?'\$\[\w+\]'\) END$/i.test(statement)
    && !/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA)\b/i.test(statement.replace(/pragma_table_info/gi, ''))
  return statements.some((statement) => /^CREATE (UNIQUE )?INDEX /i.test(statement))
    && statements.every((statement) => /^CREATE (UNIQUE )?INDEX /i.test(statement) || isAssertion(statement))
}

// 0303 (11 Nov D1 audit): partial indexes plus the DROP of ONE duplicate index, with read-only assertions. An index changes no row or column, so creating
// one cannot change what the repair writes, in either order (the repair inserts audit_logs rows, which only maintain the new partial index; its predicate
// is a total expression, so no insert can fail on it). A DROP INDEX is different, because a unique index enforces a rule: it is independent only when the
// dropped index sits on a table the repair neither names nor writes, and an earlier chain file created it. Anything else in the file (a row change, a
// DROP of an index on a table the repair touches, an index created nowhere earlier) is still a dependency.
const indexChangesOnly = (text, repairText, earlierText) => {
  const statements = sqlCode(text).split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const isAssertion = (statement) => /^SELECT CASE WHEN /i.test(statement)
    && /THEN 1 ELSE json_extract\('\[\]', ?'\$\[\w+\]'\) END$/i.test(statement)
    && !/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA)\b/i.test(statement.replace(/pragma_index_list|pragma_index_xinfo/gi, ''))
  const droppedIsSafe = (name) => {
    const created = new RegExp('CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?' + name + ' ON (\\w+)', 'i').exec(sqlCode(earlierText))
    if (!created) return false
    // 0309: a NON-unique index enforces no rule and changes no row, so dropping one (to rebuild it with a new predicate) is independent even on a table the repair
    // writes (audit_logs: the repair inserts audit rows, which only maintain whichever index exists). A UNIQUE index stays under the stricter rule below.
    if (!created[1] && !namedIn(repairText)(name)) return true
    return !namedIn(repairText)(name) && !namedIn(repairText)(created[2]) && !repairWrites(repairText).includes(created[2].toLowerCase())
  }
  const create = /^CREATE (UNIQUE )?INDEX /i
  const drop = /^DROP INDEX (\w+)$/i
  return statements.some((statement) => create.test(statement) || drop.test(statement))
    && statements.every((statement) => create.test(statement) || isAssertion(statement) || (drop.test(statement) && droppedIsSafe(drop.exec(statement)[1])))
}

// A file made only of ALTER TABLE ... ADD COLUMN statements, none of whose new
// columns the repair names, adds a value the repair never reads or writes, so it
// cannot interact with it in either order (0208 free_quantity). A column the
// repair does name still counts.
const additiveUnread = (text, repairText) => {
  const statements = sqlCode(text).split(';').map((s) => s.trim()).filter(Boolean)
  if (!statements.length) return false
  const columns = []
  for (const statement of statements) {
    const match = /^ALTER\s+TABLE\s+\w+\s+ADD\s+COLUMN\s+(\w+)\b/i.exec(statement)
    if (!match) return false
    columns.push(match[1])
  }
  return columns.every((column) => !namedIn(repairText)(column))
}

const mixedAdditiveUnread = (text, repairText) => {
  let sql = sqlCode(text).replace(/\s+/g, ' ').trim()
  const columns = new Set()
  let indexes = 0, guards = 0
  while (sql) {
    let match = /^ALTER TABLE (\w+) ADD COLUMN (\w+) (TEXT|INTEGER)([^;]*);\s*/i.exec(sql)
    if (match) {
      const [, table, column, type, tail] = match
      if (namedIn(repairText)(column) || columns.has(`${table}.${column}`.toLowerCase())) return false
      const enumCheck = new RegExp(`^ CHECK \\(${column} IS NULL OR ${column} IN \\('[A-Za-z0-9_]+'(?:, '[A-Za-z0-9_]+')*\\)\\)$`, 'i')
      const jsonCheck = new RegExp(`^ CHECK \\(${column} IS NULL OR json_valid\\(${column}\\)\\)$`, 'i')
      const referenceCheck = new RegExp(`^ REFERENCES ${table}\\(id\\) CHECK \\(${column} IS NULL OR \\(typeof\\(${column}\\) = 'integer' AND ${column} > 0 AND ${column} <> id AND is_active IS 0 AND is_default IS 0\\)\\)$`, 'i')
      if (tail && !(type.toUpperCase() === 'TEXT' && (enumCheck.test(tail) || jsonCheck.test(tail)))
        && !(type.toUpperCase() === 'INTEGER' && referenceCheck.test(tail))) return false
      columns.add(`${table}.${column}`.toLowerCase())
    } else if ((match = /^CREATE UNIQUE INDEX \w+ ON (\w+)\((\w+)\) WHERE \2 IS NOT NULL;\s*/i.exec(sql))) {
      if (!columns.has(`${match[1]}.${match[2]}`.toLowerCase())) return false
      indexes++
    } else if ((match = /^CREATE TRIGGER \w+ BEFORE UPDATE OF (\w+) ON (\w+) WHEN OLD\.\1 IS NOT NULL AND NEW\.\1 IS NOT OLD\.\1 BEGIN SELECT RAISE\(ABORT, '[A-Za-z0-9_]+'\); END;\s*/i.exec(sql))) {
      if (!columns.has(`${match[2]}.${match[1]}`.toLowerCase())) return false
      guards++
    } else return false
    sql = sql.slice(match[0].length)
  }
  return columns.size > 0 && indexes > 0 && guards > 0
}

// A schema-only file (lane 6.0.890, 0263 sale tags): new columns the repair
// never names, indexes, new tables the repair never names, and read-only
// SELECT CASE ... json_extract assertions. It changes no row and no column the
// repair reads or writes, so both orders agree. Any other statement fails it.
// 0292 (lane 6.0.1053): a file that only creates NEW tables the repair never names (plus indexes and the read-only assertions) is the same
// shape without a column; it inserts no row, so nothing in it can interact with the repair in either order -- provided none of its
// statements, the assertions and indexes included, names a table the repair WRITES (an index on sale_items, or an assertion reading it, is
// not independent). A file that adds a column keeps the earlier rule above.
const schemaOnlyUnread = (text, repairText) => {
  const named = namedIn(repairText)
  // 0271 (lane 6.0.972): a NEW ledger table also carries guard triggers (append-only, revision bump). They are inert in both
  // orders: the file inserts no row, so no trigger fires inside it. Accepted only on a table this file creates and the repair never names.
  const created = new Set([...sqlCode(text).matchAll(/\bCREATE TABLE (?:IF NOT EXISTS )?(\w+) \(/gi)].map((m) => m[1].toLowerCase()))
  let triggersOk = true
  const withoutTriggers = sqlCode(text).replace(/\bCREATE TRIGGER \w+\s+(?:BEFORE|AFTER)\s+(?:INSERT|UPDATE|DELETE)\s+ON\s+(\w+)\b[\s\S]*?\bEND\s*;/gi, (_all, table) => {
    if (!created.has(table.toLowerCase()) || named(table)) triggersOk = false
    return ' '
  })
  if (!triggersOk) return false
  const statements = withoutTriggers.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  let added = 0
  for (const statement of statements) {
    let match
    if ((match = /^ALTER TABLE \w+ ADD COLUMN (\w+) /i.exec(`${statement} `))) {
      if (named(match[1])) return false
      added++
    } else if ((match = /^CREATE TABLE (?:IF NOT EXISTS )?(\w+) \(/i.exec(statement))) {
      if (named(match[1])) return false
    } else if (!/^CREATE (UNIQUE )?INDEX /i.test(statement)
      && !(/^SELECT CASE WHEN /i.test(statement) && /THEN 1 ELSE json_extract\('\[\]', ?'\$\[\w+\]'\) END$/i.test(statement)
        && !/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA)\b/i.test(statement.replace(/pragma_table_info/gi, '')))) return false
  }
  if (added > 0) return true
  if (created.size === 0) return false
  const written = repairWrites(repairText)
  return !statements.some((statement) => written.some((table) => namedIn(statement)(table)))
}

// ---- RET-B 0235 rule (begin) ------------------------------------------------
// Self-contained; the LA cutover lane adds its own rule elsewhere in this file.
//
// Tables the repair itself writes, read from its executed SQL.
const repairWrites = (repairText) => [...new Set([...sqlCode(repairText).matchAll(/\b(?:UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO)\s+(\w+)/gi)]
  .map((match) => match[1].toLowerCase()))]

// The only (table, column) pairs a mark-only file may set: explicit, non-key,
// and never named by the repair (checked again below). Nothing else -- in
// particular no rowid alias (rowid, oid, _rowid_) and no id/key column, whose
// change would break the repair's JOIN sales s ON s.id = si.sale_id
// (RET-B-VERIFY B2).
const FLAG_ONLY_COLUMNS = Object.freeze({ sales: Object.freeze(['stock_skipped', 'stock_skipped_at', 'stock_skipped_by_name']) })
const ROWID_OR_KEY = /^(rowid|oid|_rowid_|id|.*_id)$/i

// Top-level comma split of a SET clause (parentheses and quoted literals kept whole).
const setAssignments = (clause) => {
  const parts = []
  let depth = 0, quote = '', current = ''
  for (const ch of clause) {
    if (quote) { current += ch; if (ch === quote) quote = ''; continue }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { parts.push(current.trim()); current = ''; continue }
    current += ch
  }
  parts.push(current.trim())
  return parts
}

// A file that only MARKS rows (0235 stock_skipped backfill): its own work and
// guard tables (names the repair never uses), plus UPDATEs of an existing
// table that set only allowlisted columns, and not one mention of a table the
// repair writes. Its writes cannot change anything the repair reads, and the
// repair's writes cannot change anything it reads, so the two orders agree;
// assertPopulatedOrders then proves it on seeded imported sales.
// Statement split on ';' outside quoted literals (0235 compares keys against 'sales-import;').
const splitStatements = (code) => {
  const out = []
  let quote = '', current = ''
  for (const ch of code) {
    if (quote) { current += ch; if (ch === quote) quote = ''; continue }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    if (ch === ';') { out.push(current); current = ''; continue }
    current += ch
  }
  out.push(current)
  return out
}

// B2b (RET-B-VERIFY round 2): CREATE TABLE IF NOT EXISTS on a table that
// already exists is a no-op, and the INSERT after it fires that table's
// triggers (legacy_inventory_effects -> products, branch_stock, lots,
// inventory_movements). So a helper counts only when its name did NOT exist
// before this file ran (`priorTables`, from applying the chain file by file).
// And a table the repair writes INDIRECTLY -- through triggers on what it
// writes, to a fixed point (sale_items -> sale_write_revisions, 0120) -- is
// treated like a table it writes: naming one, even in a WHERE, makes the
// file's own result depend on the order. No context -> not independent.
const KEYWORD_TARGETS = new Set(['on', 'of', 'or', 'set']) // trigger headers, OR-clauses, DO UPDATE SET
function flagOnlyContext(chain, chainText, repairText) {
  const probe = openDb([]).db
  const names = () => new Set(probe.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").all()
    .map((row) => row.name.toLowerCase()))
  const priorTables = new Map()
  for (const file of chain) { priorTables.set(file, names()); probe.exec(chainText(file)) }
  const indirectWrites = new Set(repairWrites(repairText))
  const triggers = probe.prepare("SELECT lower(tbl_name) AS tbl, sql FROM sqlite_master WHERE type = 'trigger'").all()
    .map((row) => ({ tbl: row.tbl, writes: repairWrites(String(row.sql).slice(Math.max(0, String(row.sql).search(/\bBEGIN\b/i)))).filter((t) => !KEYWORD_TARGETS.has(t)) }))
  for (let grew = true; grew;) {
    grew = false
    for (const trigger of triggers) {
      if (!indirectWrites.has(trigger.tbl)) continue
      for (const table of trigger.writes) if (!indirectWrites.has(table)) { indirectWrites.add(table); grew = true }
    }
  }
  return { priorTables, indirectWrites, finalTables: names() }
}

const flagColumnsUnread = (text, repairText, context) => {
  if (!(context?.priorTables instanceof Set) || !(context?.indirectWrites instanceof Set)) return false
  const statements = splitStatements(sqlCode(text)).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (!statements.length) return false
  const named = namedIn(repairText)
  if ([...context.indirectWrites].some((table) => namedIn(text)(table))) return false
  const own = new Set()
  let flagged = 0
  for (const statement of statements) {
    let match
    if ((match = /^CREATE TABLE IF NOT EXISTS (\w+) \(/i.exec(statement))) {
      const name = match[1].toLowerCase()
      if (named(name) || context.priorTables.has(name) || own.has(name)) return false
      own.add(name)
    } else if ((match = /^(?:INSERT (?:OR IGNORE )?INTO|DELETE FROM) (\w+)\b/i.exec(statement))) {
      if (!own.has(match[1].toLowerCase())) return false
    } else if ((match = /^UPDATE (\w+) SET (.+?) WHERE /i.exec(statement))) {
      const table = match[1].toLowerCase()
      if (own.has(table)) continue
      const allowed = FLAG_ONLY_COLUMNS[table]
      if (!allowed) return false
      for (const assignment of setAssignments(match[2])) {
        const target = /^(\w+)\s*=/.exec(assignment)
        if (!target) return false
        const column = target[1].toLowerCase()
        if (ROWID_OR_KEY.test(column) || !allowed.includes(column) || named(column)) return false
      }
      flagged++
    } else return false
  }
  return flagged > 0
}
// ---- RET-B 0235 rule (end) --------------------------------------------------

// ---- BEGIN cutover lane LA (0229): bounded identity-backfill class ----------
// Explicit allowlist, no inference from what the repair happens to name: the
// only data write admitted is UPDATE branches assigning 'shop' / 'warehouse'
// to role and/or canonical_key (each column at most once, plain UPDATE, WHERE
// required). Everything else in the file must be a helper table it creates,
// fills (INSERT INTO <helper>) and drops itself. The held repair touches
// branches only through its abort sentinel INSERT INTO branches(name) SELECT
// NULL (0200 lines 677-690), which depends on name NOT NULL alone. rowid / oid
// / _rowid_ / id renumbering, any other column, any other table, OR-conflict
// clauses, quoted or schema-qualified names, triggers, indexes and views are
// all outside the shape (RET-B-VERIFY B2 attack family). Trigger effects of
// the UPDATE itself are covered by the populated both-orders run.
const IDENTITY_BACKFILL_UPDATE = /^UPDATE branches SET ((?:role|canonical_key) = '(?:shop|warehouse)'(?:, (?:role|canonical_key) = '(?:shop|warehouse)')?) WHERE \S/
const identityBackfillUnread = (text, repairText, schemaTables) => {
  const statements = sqlCode(text).split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const helpers = new Set(), dropped = new Set()
  let updates = 0
  for (const statement of statements) {
    let match
    if ((match = /^CREATE TABLE ([a-z_][a-z0-9_]*) \(/.exec(statement))) {
      const name = match[1]
      if (schemaTables.has(name) || helpers.has(name) || namedIn(repairText)(name)) return false
      helpers.add(name)
    } else if ((match = /^INSERT INTO ([a-z_][a-z0-9_]*) /.exec(statement))) {
      if (!helpers.has(match[1]) || dropped.has(match[1])) return false
    } else if ((match = IDENTITY_BACKFILL_UPDATE.exec(statement))) {
      const columns = match[1].split(', ').map((pair) => pair.split(' = ')[0])
      if (new Set(columns).size !== columns.length || columns.some((column) => namedIn(repairText)(column))) return false
      updates++
    } else if ((match = /^DROP TABLE ([a-z_][a-z0-9_]*)$/.exec(statement))) {
      if (!helpers.has(match[1]) || dropped.has(match[1])) return false
      dropped.add(match[1])
    } else return false
  }
  return updates > 0 && dropped.size === helpers.size
}
function assertIdentityBackfillStatic(backfills, chainText, repairText, schemaTables) {
  assert.ok(backfills.length > 0, 'control: the bounded-backfill scan proves at least one later file independent')
  for (const sql of ["UPDATE branches SET role = 'shop' WHERE id = 1;", "UPDATE branches SET role = 'warehouse', canonical_key = 'warehouse' WHERE id = 1;"]) {
    assert.ok(identityBackfillUnread(sql, repairText, schemaTables), `control: allowlisted shape accepted: ${sql}`)
  }
  const attacks = [
    "UPDATE branches SET rowid = '9' WHERE id = 1;", "UPDATE branches SET oid = '9' WHERE id = 1;",
    "UPDATE branches SET _rowid_ = '9' WHERE id = 1;", "UPDATE branches SET id = '9' WHERE id = 1;",
    'UPDATE branches SET rowid = rowid + 1000000 WHERE id = 1;', "UPDATE sales SET oid = '1000007' WHERE id = 7;",
    'UPDATE sales SET rowid = rowid + 1000000 WHERE id IN (SELECT id FROM sales);', "UPDATE sale_items SET _rowid_ = '1' WHERE id = 2;",
    "UPDATE product_batches SET rowid = '5' WHERE id = 1;", "UPDATE branches SET successor_branch_id = '1' WHERE id = 2;",
    "UPDATE branches SET is_active = '0' WHERE id = 2;", "UPDATE branches SET name = 'shop' WHERE id = 2;",
    "UPDATE users SET role = 'shop' WHERE id = 1;", "UPDATE sales SET search_normalized = 'x' WHERE id = 1;",
    "UPDATE branches SET role = 'shop', role = 'warehouse' WHERE id = 1;", "UPDATE branches SET role = 'x' WHERE id = 1;",
    "UPDATE branches SET role = 'shop', rowid = '9' WHERE id = 1;", "UPDATE OR REPLACE branches SET canonical_key = 'shop' WHERE id = 1;",
    "UPDATE \"branches\" SET \"rowid\" = '9' WHERE id = 1;", "UPDATE main.branches SET role = 'shop' WHERE id = 1;",
    "UPDATE branches SET role = 'shop';", "UPDATE sale_items SET cost_price_usd = '1' WHERE id = 1;",
    "INSERT INTO branches (name) SELECT 'x' WHERE 1;", 'DELETE FROM branches WHERE id = 3;',
    'UPDATE branches SET role = name WHERE id = 1;', 'UPDATE sale_items SET cost_price_usd=123 WHERE id=1;',
  ]
  for (const attack of attacks) {
    assert.equal(identityBackfillUnread(attack, repairText, schemaTables), false, `control: rejected standalone: ${attack}`)
    for (const file of backfills) assert.equal(identityBackfillUnread(`${chainText(file)}\n${attack}`, repairText, schemaTables), false, `control: rejected appended to ${file}: ${attack}`)
  }
  for (const file of backfills) {
    const original = chainText(file)
    for (const wrong of [
      `${original}\nCREATE TRIGGER wrong_ignore BEFORE INSERT ON branches WHEN NEW.name IS NULL BEGIN SELECT RAISE(IGNORE); END;`,
      `${original}\nCREATE TABLE zz_kept_helper (v);`,
      `${original}\nINSERT INTO sale_items (id) SELECT 1 WHERE 0;`,
      `${original}\nCREATE INDEX zz_index ON branches(role);`,
    ]) assert.equal(identityBackfillUnread(wrong, repairText, schemaTables), false, `control: unsafe SQL appended to ${file} remains a dependency`)
    assert.ok(identityBackfillUnread(`-- header: UPDATE sales SET rowid = rowid + 1000000;\n${original}`, repairText, schemaTables), `control: a comment header leaves ${file} a bounded backfill`)
  }
}
function assertIdentityBackfillPopulated(backfills, chainText, run, ids) {
  for (const file of backfills) {
    const original = chainText(file)
    const dml = `${original}\nUPDATE sale_items SET cost_price_usd=123 WHERE id=${ids.s0.lineId};`
    const ignore = `${original}\nCREATE TRIGGER wrong_ignore BEFORE INSERT ON branches WHEN NEW.name IS NULL BEGIN SELECT RAISE(IGNORE); END;`
    const oldField = `${original}\nCREATE TRIGGER wrong_old_field BEFORE UPDATE OF cost_price_usd ON sale_items WHEN OLD.cost_price_usd IS NOT NULL AND NEW.cost_price_usd IS NOT OLD.cost_price_usd BEGIN SELECT RAISE(ABORT, 'wrong_old_field'); END;`
    const renumber = `${original}\nUPDATE sales SET rowid = rowid + 1000000 WHERE id IN (SELECT id FROM sales);`
    assert.notDeepEqual(run(true, new Map([[file, dml]]), false).state, run(false, new Map([[file, dml]]), false).state, `${file}: later data mutation is order-dependent`)
    assert.notDeepEqual(run(true, new Map([[file, renumber]]), false).repaired, run(false, new Map([[file, renumber]]), false).repaired, `${file}: the B2 rowid renumber really changes the repair, so its static rejection is load-bearing`)
    assert.throws(() => run(true, new Map([[file, ignore]])), /Missing expected exception/, `${file}: INSERT-ignore control must lose the sentinel`)
    assert.throws(() => run(false, new Map([[file, oldField]])), /wrong_old_field/, `${file}: old-field update guard must affect the repair`)
  }
}
// ---- END cutover lane LA (0229) ----------------------------------------------

// ---- BEGIN cutover lane LD (0240): revision-trigger recreation class --------------
// Explicit allowlist, no inference from what the repair happens to name. The one admitted shape is the
// stock-session revision trigger on product_batches recreated with a narrower UPDATE OF column list: the
// file is exactly DROP TRIGGER IF EXISTS stock_revision_product_batches_update followed by CREATE TRIGGER
// of that name, AFTER UPDATE OF <plain column names> ON product_batches, the maintenance-restore WHEN clause
// and the two INSERT ... ON CONFLICT DO UPDATE statements into stock_session_revisions, verbatim. No data
// write, no other table, no other trigger, no RAISE. The held repair only READS product_batches (it never
// updates it, so the trigger cannot fire inside it) and never names stock_session_revisions; the checks
// below prove both against the repair text, and the populated both-orders run covers the trigger's effect.
const REVISION_TRIGGER_BODY = [
  "INSERT INTO stock_session_revisions(entity_type, entity_key, revision) SELECT 'batch', entity_key, 1 FROM (SELECT CAST(OLD.id AS TEXT) entity_key UNION SELECT CAST(NEW.id AS TEXT)) WHERE 1 ON CONFLICT(entity_type, entity_key) DO UPDATE SET revision = revision + 1;",
  "INSERT INTO stock_session_revisions(entity_type, entity_key, revision) SELECT 'batch_identity', entity_key, 1 FROM ( SELECT CAST(OLD.variant_product_id AS TEXT) || ':' || OLD.batch_key entity_key UNION SELECT CAST(NEW.variant_product_id AS TEXT) || ':' || NEW.batch_key ) WHERE 1 ON CONFLICT(entity_type, entity_key) DO UPDATE SET revision = revision + 1;",
].join(' ')
const REVISION_TRIGGER_WHEN = "WHEN NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND json_extract(value, '$.mode') = 'restore')"
const escapeRegExp = (text) => text.split('').map((ch) => ('.*+?^$|(){}[]' + String.fromCharCode(92)).includes(ch) ? String.fromCharCode(92) + ch : ch).join('')
const REVISION_TRIGGER_SHAPE = new RegExp('^DROP TRIGGER IF EXISTS stock_revision_product_batches_update; '
  + 'CREATE TRIGGER stock_revision_product_batches_update AFTER UPDATE OF ((?:[a-z_][a-z0-9_]*, )*[a-z_][a-z0-9_]*) ON product_batches '
  + escapeRegExp(REVISION_TRIGGER_WHEN) + ' BEGIN '
  + escapeRegExp(REVISION_TRIGGER_BODY) + ' END;$')
const revisionTriggerUnread = (text, repairText) => {
  const code = sqlCode(text).replace(/\s+/g, ' ').trim()
  const repairCode = sqlCode(repairText)
  return REVISION_TRIGGER_SHAPE.test(code)
    && !/\bUPDATE\s+(?:OR\s+\w+\s+)?product_batches\b/i.test(repairCode)
    && !/\bstock_session_revisions\b/i.test(repairCode)
}
function assertRevisionTriggerStatic(files, chainText, repairText) {
  assert.ok(files.length > 0, 'control: the revision-trigger scan proves at least one later file independent')
  for (const file of files) {
    const original = chainText(file)
    assert.ok(revisionTriggerUnread('-- header: UPDATE sales SET rowid = rowid + 1000000;\n' + original, repairText), 'control: a comment header leaves ' + file + ' a bounded trigger recreation')
    const body = original.slice(original.indexOf('DROP TRIGGER IF EXISTS'))
    const wrong = [
      ['an extra data write after it', body + "\nUPDATE sale_items SET cost_price_usd = 1 WHERE id = 1;"],
      ['an extra trigger', body + '\nCREATE TRIGGER zz_other AFTER UPDATE ON product_batches BEGIN SELECT 1; END;'],
      ['a second table in the body', body.replace(/ON CONFLICT\(entity_type, entity_key\) DO UPDATE SET revision = revision \+ 1;\nEND;/, "ON CONFLICT(entity_type, entity_key) DO UPDATE SET revision = revision + 1;\n  UPDATE sale_items SET cost_price_usd = 0;\nEND;")],
      ['a RAISE body', body.replace('BEGIN', "BEGIN SELECT RAISE(ABORT, 'x');")],
      ['the WHEN clause dropped', body.replace(/WHEN NOT EXISTS[^\n]*\n/, '')],
      ['another trigger name', body.replace(/CREATE TRIGGER stock_revision_product_batches_update/, 'CREATE TRIGGER stock_revision_product_batches_insert')],
      ['another table', body.replace(/ON\s+product_batches\s+WHEN/, 'ON sale_items WHEN')],
      ['BEFORE instead of AFTER', body.replace('AFTER UPDATE OF', 'BEFORE UPDATE OF')],
      ['a quoted column list', body.replace('batch_key,', '"batch_key",')],
      ['a different revision increment', body.replace('revision = revision + 1;\n  INSERT', 'revision = revision + 2;\n  INSERT')],
    ]
    for (const [name, text] of wrong) {
      assert.notEqual(text, body, 'control: the mutation changed the text (' + name + ')')
      assert.equal(revisionTriggerUnread(text, repairText), false, 'control: ' + name + ' remains a dependency')
    }
  }
  // The independence argument itself: a repair that updated product_batches or named the revision table would not qualify.
  const [file] = files
  assert.equal(revisionTriggerUnread(chainText(file), repairText + '\nUPDATE product_batches SET notes = NULL WHERE id = 0;'), false, 'control: a repair that writes product_batches loses the exemption')
  assert.equal(revisionTriggerUnread(chainText(file), repairText + '\nSELECT * FROM stock_session_revisions;'), false, 'control: a repair that reads the revision table loses the exemption')
}
// ---- END cutover lane LD (0240) ---------------------------------------------

function completeState(raw) {
  const quote = name => `"${name.replaceAll('"', '""')}"`
  const schema = raw.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all()
  const virtual = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE 'CREATE VIRTUAL TABLE%'").all().map(({ name }) => name)
  const shadow = new Set(virtual.flatMap(name => ['_data', '_idx', '_content', '_docsize', '_config'].map(suffix => name + suffix)))
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().filter(({ name }) => !shadow.has(name)).map(({ name }) => {
    const columns = raw.prepare(`PRAGMA table_info(${quote(name)})`).all().map(({ name: column }) => column)
    const fields = columns.map(column => `quote(${quote(column)}) AS ${quote(column)}`)
    try { raw.prepare(`SELECT rowid FROM ${quote(name)} LIMIT 0`); fields.unshift('quote(rowid) AS "__probe_rowid__"') }
    catch (error) { assert.match(error.message, /no such column/) }
    const rows = raw.prepare(`SELECT ${fields.join(',')} FROM ${quote(name)}`).all()
      .map(row => Object.fromEntries(Object.entries(row))).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    return { name, rows }
  })
  return { schema, tables }
}

const LOYALTY_RESET_FILE = '0251_loyalty_points_watermark.sql'
const executableHash = text => createHash('sha256').update(sqlCode(text).replace(/('(?:[^']|'')*')|\s+/g, (match, literal) => literal ?? ' ').trim()).digest('hex')
const loyaltyResetIndependent = (text, repairText, context) => {
  if (!(context?.indirectWrites instanceof Set)) return false
  if (executableHash(text) !== '827b1deb7f38e3d4863e92689ee75692a158c8474ca67873c302d3139cf0cbb7'
    || executableHash(repairText) !== 'edc19472b89441a9561781bb0471693b9f14003f8aaaead9bc9a42fa7861789d') return false
  const resetInputs = ['sales', 'returns', 'customer_share_submissions', 'loyalty_point_adjustments', 'settings', 'system_flags', 'audit_logs']
  return resetInputs.every(table => !context.indirectWrites.has(table))
    && !/\b(?:loyalty\w*|settings|system_flags)\b/i.test(sqlCode(repairText))
}

function assertLoyaltyResetStatic(text, repairText, context) {
  assert.ok(loyaltyResetIndependent(text, repairText, context), 'reviewed reset and repair are independent')
  assert.ok(loyaltyResetIndependent(`-- harmless header\n${text}`, repairText, context))
  assert.equal(loyaltyResetIndependent(text, repairText), false, 'trigger context is required')
  for (const wrong of [
    `${text}\nUPDATE sale_items SET cost_price_usd = 123;`,
    text.replace("SELECT 'reset_data', 'system'", "SELECT 'batch_update', 'product_batch'"),
    text.replace("'sales', (SELECT COALESCE(MAX(id), 0) FROM sales)", "'sales', (SELECT COALESCE(MAX(id), 0) FROM sale_items)"),
    text.replace('AFTER UPDATE OF sale_status ON sales', 'AFTER UPDATE ON sale_items'),
  ]) {
    assert.notEqual(wrong, text)
    assert.equal(loyaltyResetIndependent(wrong, repairText, context), false, 'changed reset SQL requires a new ordering proof')
  }
  for (const table of ['sales', 'returns', 'customer_share_submissions', 'loyalty_point_adjustments', 'settings', 'system_flags', 'audit_logs']) {
    assert.equal(loyaltyResetIndependent(text, repairText, { indirectWrites: new Set([...context.indirectWrites, table]) }), false, `indirect repair writes to ${table} invalidate independence`)
  }
  const repairCode = sqlCode(repairText)
  for (const wrong of [
    `${repairCode}\nSELECT * FROM settings;`,
    `${repairCode}\nDELETE FROM sales;`,
    repairCode.replace("a.action = 'batch_update'", "a.action = 'reset_data'"),
    repairCode.replace('2026-09-16 14:04:42', '2026-09-16\t14:04:42'),
  ]) {
    assert.notEqual(wrong, repairCode)
    assert.equal(loyaltyResetIndependent(text, wrong, context), false, 'changed repair inputs or writes require re-review')
  }
}

const fixedNow = '2026-10-03 10:00:00'
const clockSql = openDb([]).db
// The clock and the random source are the two inputs a migration can read that differ between two runs of the same SQL: both are pinned, so the
// two orders are compared on what the ORDER changes (0288 inserts a random data epoch; a fresh database and a populated one each get one).
const fixedRandom = size => Buffer.alloc(Math.max(0, Number(size) || 0), 0xab)
function freezeClock(raw) {
  raw.function('randomblob', fixedRandom)
  raw.function('current_timestamp', () => fixedNow)
  raw.function('strftime', { varargs: true }, (...args) => clockSql.prepare(`SELECT strftime(${args.map(() => '?').join(',')}) AS value`)
    .get(...args.map(arg => arg === 'now' ? fixedNow : arg)).value)
}
function fixedClockDb(sql) {
  const raw = openDb([]).db
  freezeClock(raw)
  for (const statement of sql) raw.exec(statement)
  return raw
}

function assertPopulatedOrders(chain, chainText, mixed, backfills = [], revisionTriggers = [], loyaltyResets = []) {
  const { raw, ids } = seed()
  raw.limits.exprDepth = 100
  freezeClock(raw)
  try {
    // The position the repair was written at (it was 0200; the file is 0314 now so the cost 4dp repair 0313 runs before it). Every migration written since is a "later" one,
    // and run(false), held after all of them, is the position the renumbered file really has.
    const heldNumber = 200
    for (const file of chain.filter(file => Number(file.slice(0, 4)) > 195 && Number(file.slice(0, 4)) < heldNumber)) raw.exec(chainText(file))
    raw.exec("INSERT INTO pending_actions(section,action_type,entity_type,entity_id,payload_json,status) VALUES('branches','update','branch',1,'{}','open')")
    // ---- RET-B 0235 seed (begin): two imported sales, so 0235 marks rows in
    // both orders -- one the repair also repairs (s1), one outside its window.
    raw.exec(`UPDATE sales SET client_request_id = 'sales-import:J:1' WHERE id = ${ids.s1.saleId}`)
    raw.exec("INSERT INTO sales(receipt_number, client_request_id, created_at, subtotal_usd, total_usd, sale_status, branch_id) VALUES ('IMP2', 'sales-import:J:2', '2026-08-01 09:00:00', 0, 0, 'completed', 1)")
    raw.exec("INSERT INTO customers(id,name) VALUES(901,'Loyalty ordering control'); INSERT INTO customer_share_submissions(id,customer_id,status,reward_points) VALUES(73,901,'pending',0),(89,901,'approved',7); INSERT INTO loyalty_point_adjustments(id,customer_id,points) VALUES(97,901,5); INSERT INTO settings(key,value) VALUES('loyalty_points_enabled','true') ON CONFLICT(key) DO UPDATE SET value='true'")
    const resetExpected = Object.fromEntries([['sales','sales'],['returns','returns'],['submissions','customer_share_submissions'],['adjustments','loyalty_point_adjustments']]
      .map(([key, table]) => [key, raw.prepare(`SELECT MAX(id) AS id FROM ${table}`).get().id]))
    assert.ok(Object.values(resetExpected).every(id => id > 0), 'all four checkpoint ledgers are populated')
    // ---- RET-B 0235 seed (end)
    const later = chain.filter(file => Number(file.slice(0, 4)) > heldNumber)
    const run = (before, override = new Map(), repeat = true) => {
      raw.exec('SAVEPOINT held_order_probe')
      try {
        for (const file of (before ? [heldName, ...later] : [...later, heldName])) raw.exec(file === heldName ? migrationText : override.get(file) ?? chainText(file))
        const state = completeState(raw)
        const audit = auditStatements().map(statement => raw.prepare(statement).all())
        const repaired = raw.prepare('SELECT sale_item_id,new_cost_price_usd FROM sale_cost_repair_0200 ORDER BY sale_item_id').all()
        const returned = raw.prepare('SELECT return_item_id,new_cost_price_usd FROM sale_cost_repair_0200_return_items ORDER BY return_item_id').all()
        if (repeat) {
          raw.exec(migrationText)
          assert.deepEqual(completeState(raw), state, 'populated second apply preserves complete state')
        }
        assert.throws(() => raw.exec('INSERT INTO branches(name) SELECT NULL WHERE 1'), /NOT NULL/, 'branch sentinel still aborts')
        raw.exec(recoverySql())
        const loyaltyReset = JSON.parse(raw.prepare("SELECT value FROM system_flags WHERE key='loyalty_points_reset'").get().value)
        const loyaltyEnabled = raw.prepare("SELECT value FROM settings WHERE key='loyalty_points_enabled'").get().value
        return { state, audit, repaired, returned, recovered: completeState(raw), loyaltyReset, loyaltyEnabled }
      } finally { raw.exec('ROLLBACK TO held_order_probe; RELEASE held_order_probe') }
    }
    const before = run(true), after = run(false)
    assert.deepEqual(before, after, 'populated full-chain orders preserve schema, all rows, audit, repair and recovery outcomes')
    assert.deepEqual(before.loyaltyReset, { version: 1, reset_at: '2026-10-03T10:00:00.000Z', ...resetExpected })
    assert.equal(before.loyaltyEnabled, 'false', 'both orders turn previously enabled loyalty OFF')
    // ---- RET-B 0235 (begin): the proof above really exercised 0235.
    if (later.includes('0235_imported_sales_stock_skipped.sql')) {
      const marked = before.state.tables.find((t) => t.name === 'sales').rows
        .filter((row) => row.stock_skipped_by_name === "'migration:0235_imported_sales_stock_skipped'").length
      assert.equal(marked, 2, '0235 marked both seeded imported sales in the order proof')
    }
    // ---- RET-B 0235 (end)
    assert.deepEqual(before.repaired.map(row => row.new_cost_price_usd), [12.0769, 12.4, 12.4444, 7, 8])
    assert.deepEqual(before.returned.map(row => row.new_cost_price_usd), [12.4])
    for (const file of mixed) {
      const original = chainText(file)
      const dml = `${original}\nUPDATE sale_items SET cost_price_usd=123 WHERE id=${ids.s0.lineId};`
      const ignore = `${original}\nCREATE TRIGGER wrong_ignore BEFORE INSERT ON branches WHEN NEW.name IS NULL BEGIN SELECT RAISE(IGNORE); END;`
      const oldField = `${original}\nCREATE TRIGGER wrong_old_field BEFORE UPDATE OF cost_price_usd ON sale_items WHEN OLD.cost_price_usd IS NOT NULL AND NEW.cost_price_usd IS NOT OLD.cost_price_usd BEGIN SELECT RAISE(ABORT, 'wrong_old_field'); END;`
      for (const wrong of [dml, ignore, oldField, original.replace('json_valid(expected_entity_state_json)', 'unknown_function(expected_entity_state_json)'), original.replace('role IS NULL OR role IN', 'is_active IS 0 AND role IN')]) {
        assert.notEqual(wrong, original)
        assert.equal(mixedAdditiveUnread(wrong, migrationText), false, 'unsafe mixed SQL remains a dependency')
      }
      assert.notDeepEqual(run(true, new Map([[file, dml]]), false).state, run(false, new Map([[file, dml]]), false).state, 'later data mutation is order-dependent')
      assert.throws(() => run(true, new Map([[file, ignore]])), /Missing expected exception/, 'INSERT-ignore control must lose the sentinel')
      assert.throws(() => run(false, new Map([[file, oldField]])), /wrong_old_field/, 'old-field update guard must affect the repair')
    }
    assertIdentityBackfillPopulated(backfills, chainText, run, ids) // cutover lane LA (0229)
    assertIdentityBackfillPopulated(revisionTriggers, chainText, run, ids) // cutover lane LD (0240): the same appended-SQL proofs
    assertIdentityBackfillPopulated(loyaltyResets, chainText, run, ids)
  } finally { raw.close() }
}

check('held: outside deploy chain, after dependencies including0195; independent additions preserve fresh and populated outcomes in both orders', () => {
  const chain = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
  const chainText = (f) => fs.readFileSync(path.join(migrationsDir, f), 'utf8')
  assert.ok(!chain.some((f) => /sale_cost_on_hand_repair/.test(f)), 'the repair must not sit in the deploy chain')
  assert.ok(!chain.some((f) => f.startsWith('0200_')), 'slot 0200 is this held file, not a chain file')
  assert.ok(chain.includes('0195_catalog_cost_on_hand.sql'), '0195 stays in the chain')
  assert.ok(!loadAll().some((sql) => /CREATE TABLE sale_cost_repair_/.test(sql)), 'the full chain creates no repair table')
  assert.match(heldName, /^\d{4}_[a-z0-9_]+\.sql$/, 'wrangler migration file name shape')
  // Moved in unchanged, it takes its place by number (wrangler orders
  // migration files by their leading number).
  const movedIn = [...chain, heldName].sort()
  assert.ok(movedIn.indexOf(heldName) > movedIn.indexOf('0195_catalog_cost_on_hand.sql'), 'it reads the backup 0195 creates, so it must sort after 0195')
  // What it depends on: every chain file that names a table the repair names,
  // the tables read from the migrated schema itself.
  const fresh = fixedClockDb(chain.map(chainText))
  const tables = fresh.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name)
  const touched = tables.filter(namedIn(migrationText))
  const mixed = chain.filter(file => mixedAdditiveUnread(chainText(file), migrationText))
  // ---- RET-B 0235 call (begin) ----
  const flagContext = flagOnlyContext(chain, chainText, migrationText)
  assertLoyaltyResetStatic(chainText(LOYALTY_RESET_FILE), migrationText, flagContext)
  const loyaltyResets = chain.filter(file => file === LOYALTY_RESET_FILE && loyaltyResetIndependent(chainText(file), migrationText, flagContext))
  assert.deepEqual(loyaltyResets, [LOYALTY_RESET_FILE])
  const flagOnly = chain.filter(file => flagColumnsUnread(chainText(file), migrationText, { priorTables: flagContext.priorTables.get(file), indirectWrites: flagContext.indirectWrites }))
  // ---- RET-B 0235 call (end) ----
  const schemaTables = new Set(tables.map((t) => t.toLowerCase()))
  const backfills = chain.filter(file => identityBackfillUnread(chainText(file), migrationText, schemaTables))
  const revisionTriggers = chain.filter(file => revisionTriggerUnread(chainText(file), migrationText))
  const costReviewDdlOnly = text => {
    let remaining = sqlCode(text).trim()
    const triggers = new Map(fresh.prepare("SELECT name,tbl_name FROM sqlite_master WHERE type='trigger'").all().map(row => [row.name, row.tbl_name]))
    while (remaining) {
      const column = /^ALTER TABLE (\w+) ADD COLUMN (\w+) [\s\S]*?;\s*/i.exec(remaining)
      const index = /^CREATE(?: UNIQUE)? INDEX (?:IF NOT EXISTS )?\w+ ON (\w+)[\s\S]*?;\s*/i.exec(remaining)
      const create = /^CREATE TRIGGER (\w+)\s+(?:BEFORE|AFTER)\s+(?:INSERT|DELETE|UPDATE(?: OF [\w,\s]+)?)\s+ON (\w+)\s+[\s\S]*?\bBEGIN\b[\s\S]*?\bEND\s*;\s*/i.exec(remaining)
      const drop = /^DROP TRIGGER (?:IF EXISTS )?(\w+);\s*/i.exec(remaining)
      const metadata = /^(?:INSERT INTO system_flags\(key,value,updated_at\)\s+SELECT|SELECT CASE WHEN)[\s\S]*?;\s*/i.exec(remaining)
      if (column) {
        if (column[1] !== 'products' || column[2] !== 'cost_review_key' || namedIn(migrationText)(column[2]) || flagContext.indirectWrites.has(column[1])) return false
        remaining = remaining.slice(column[0].length)
      } else if (index) {
        if (flagContext.indirectWrites.has(index[1])) return false
        remaining = remaining.slice(index[0].length)
      } else if (create) {
        if (flagContext.indirectWrites.has(create[2])) return false
        triggers.set(create[1], create[2])
        remaining = remaining.slice(create[0].length)
      } else if (drop) {
        if (!triggers.has(drop[1]) || flagContext.indirectWrites.has(triggers.get(drop[1]))) return false
        remaining = remaining.slice(drop[0].length)
      } else if (metadata) {
        if (namedIn(migrationText)('system_flags') || repairWrites(metadata[0]).some(table => table !== 'system_flags')
          || [...flagContext.indirectWrites].some(namedIn(metadata[0]))) return false
        remaining = remaining.slice(metadata[0].length)
      } else return false
      remaining = remaining.trim()
    }
    return true
  }
  const costReviewDdl = ['0243_stock_schema_epoch.sql', '0255_product_cost_review.sql', '0256_validated_catalog_cost.sql', '0257_product_cost_review_confirmation.sql', '0258_catalog_cost_admission.sql', '0261_trigger_index_plans.sql', '0312_catalog_cost_fallback_rounding.sql']
  for (const file of costReviewDdl) {
    assert.equal(costReviewDdlOnly(chainText(file)), true, `${file} changes only unread metadata and triggers on tables the repair never writes`)
    assert.equal(costReviewDdlOnly(chainText(file) + '\nUPDATE sale_items SET cost_price_usd=123;'), false)
    assert.equal(costReviewDdlOnly(chainText(file) + "\nCREATE TRIGGER bad_cost BEFORE UPDATE ON sale_items BEGIN SELECT RAISE(ABORT,'bad'); END;"), false)
  }
  const stockGuardOnly = text => {
    const statements = text.replace(/--[^\n]*/g, '').trim().split(/END\s*;/i).filter(v=>v.trim())
    return statements.length === 12 && statements.every(statement => /^CREATE TRIGGER [a-z_]+_0242\s+BEFORE (?:UPDATE(?: OF [a-z_,]+)?|INSERT|DELETE) ON (?:products|branch_stock|branch_batch_stock|product_batches|damaged_stock_lots)\s/i.test(statement.trim())
      && !/\b(?:INSERT|UPDATE|DELETE)\b/i.test(statement.slice(statement.indexOf('BEGIN')))
      && /SELECT RAISE\(ABORT,'product_has_stock'\);\s*$/i.test(statement.trim()))
  }
  const admissionGuards = chain.filter(file=>file==='0242_product_active_stock_invariant.sql' && stockGuardOnly(chainText(file)))
  assert.deepEqual(admissionGuards, ['0242_product_active_stock_invariant.sql'])
  // MULTILOT-REVERT 0250 writes one system_flags row from a read of inventory_movements and nothing else. The repair reads
  // inventory_movements but never writes it and never names system_flags, so the two orders cannot interact.
  const systemMarkFile = text => {
    const statements = sqlCode(text).split(';').map(v => v.trim()).filter(Boolean)
    return statements.length === 1
      && /^INSERT OR IGNORE INTO system_flags \(key, value, updated_at\) SELECT '[a-z_]+', CAST\(COALESCE\(MAX\(id\), 0\) AS TEXT\), CURRENT_TIMESTAMP FROM inventory_movements$/i.test(statements[0].replace(/\s+/g, ' '))
      && !namedIn(migrationText)('system_flags') && !repairWrites(migrationText).includes('inventory_movements')
  }
  const systemMark = chain.filter(file => file === '0250_multilot_revert_watermark.sql' && systemMarkFile(chainText(file)))
  assert.deepEqual(systemMark, ['0250_multilot_revert_watermark.sql'])
  assert.equal(systemMarkFile(chainText(systemMark[0]) + '\nUPDATE inventory_movements SET quantity = 0;'), false, 'control: a business mutation cannot masquerade as mark-only independence')
  assert.equal(systemMarkFile(chainText(systemMark[0]).replaceAll('FROM inventory_movements', 'FROM sale_items')), false, 'control: a mark read from a table the repair writes is a dependency')
  assert.equal(stockGuardOnly(chainText(admissionGuards[0])+'\nUPDATE sale_items SET cost_price_usd=123;'), false, 'a business mutation cannot masquerade as guard-only independence')
  // 0273 (lane 6.0.988): the Conflicts marks. One NEW table the repair never names, plain indexes (they change no row), read-only
  // assertions, and ONE system_flags mark read from products. It writes no sale, return, lot, stock or cost row, and the repair writes none of
  // the tables it reads, so both orders agree. Anything else in the file makes it a dependency.
  const conflictMarksFile = (text) => {
    const code = sqlCode(text)
    const statements = code.split(';').map((v) => v.replace(/\s+/g, ' ').trim()).filter(Boolean)
    const written = repairWrites(migrationText)
    if (written.some((table) => new RegExp('\\b' + table + '\\b', 'i').test(code))) return false
    if (namedIn(migrationText)('system_flags') || namedIn(migrationText)('product_conflict_marks') || written.includes('products')) return false
    return statements.length > 0 && statements.every((statement) => /^CREATE TABLE product_conflict_marks \(/i.test(statement)
      || /^CREATE INDEX \w+ ON \w+\([\w, ]+\) WHERE /i.test(statement)
      || /^INSERT INTO system_flags \(key, value, updated_at\) SELECT 'cost_zero_watermark', CAST\(COALESCE\(MAX\(id\), 0\) AS TEXT\), CURRENT_TIMESTAMP FROM products$/i.test(statement)
      || (/^SELECT CASE WHEN /i.test(statement) && /THEN 1 ELSE json_extract\('\[\]','\$\[\w+\]'\) END$/.test(statement)
        && !/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA)\b/i.test(statement)))
  }
  // 0308 (lane sales-daily-totals): the stored daily sales totals. A NEW derived table the repair never names, two indexes (one on that table, one a
  // partial index on customers), four MARK-ONLY triggers (their only statement is an upsert into the new table, and only on a state change), a seed of
  // that table from the DISTINCT business days of sales, one system_flags coverage row and a read-only assertion. The shape is matched statement by
  // statement; anything else in the file makes it a dependency. Why both orders agree: the table is a cache, and the file's own seed marks EVERY day
  // that has a sale dirty. Repair first (a fresh database): nothing to mark, then the seed marks every day. File first (production): the repair's cost
  // writes fire the 0120 revision triggers, which mark days that the seed already marked. Either way every day with a sale ends dirty, nothing else
  // changes, and the repair reads no table the file writes. The repair must not name the new table or the flag keys, must not write customers, and must
  // not move sales.created_at (the one write a mark trigger would key on differently).
  const DERIVED_GUARD = "NOT EXISTS (SELECT 1 FROM system_flags WHERE key='maintenance' AND json_extract(value,'$.mode')='restore')"
  // the revision triggers test 'is the sale's day already dirty?' first, then the restore guard (see the 0308 header): the WHEN text is matched exactly
  const DERIVED_WHEN_REVISION = "NOT EXISTS (SELECT 1 FROM sales s JOIN sales_daily_totals t ON t.business_date = COALESCE(date(s.created_at, '+7 hours'), '') WHERE s.id = NEW.sale_id AND t.state = 1) AND " + DERIVED_GUARD
  const DERIVED_MARK_REVISION = "INSERT INTO sales_daily_totals(business_date, state) SELECT COALESCE(date(created_at, '+7 hours'), ''), 1 FROM sales WHERE id = NEW.sale_id ON CONFLICT(business_date) DO UPDATE SET state = 1 WHERE state <> 1;"
  const DERIVED_MARK_OLD = "INSERT INTO sales_daily_totals(business_date, state) SELECT COALESCE(date(OLD.created_at, '+7 hours'), ''), 1 WHERE 1 ON CONFLICT(business_date) DO UPDATE SET state = 1 WHERE state <> 1;"
  const DERIVED_TRIGGERS = {
    sales_daily_mark_revision_insert: ['AFTER INSERT ON sale_write_revisions', DERIVED_WHEN_REVISION, DERIVED_MARK_REVISION],
    sales_daily_mark_revision_update: ['AFTER UPDATE ON sale_write_revisions', DERIVED_WHEN_REVISION, DERIVED_MARK_REVISION],
    sales_daily_mark_sale_delete: ['AFTER DELETE ON sales', DERIVED_GUARD, DERIVED_MARK_OLD],
    sales_daily_mark_sale_moved: ['AFTER UPDATE OF created_at ON sales', 'OLD.created_at IS NOT NEW.created_at AND ' + DERIVED_GUARD, DERIVED_MARK_OLD],
  }
  const DERIVED_STATEMENTS = [
    /^CREATE TABLE sales_daily_totals \( id INTEGER PRIMARY KEY, business_date TEXT NOT NULL UNIQUE, state INTEGER NOT NULL DEFAULT 1 CHECK \(state IN \(0, 1, 2\)\), claim_gen INTEGER NOT NULL DEFAULT 0, kernel_version INTEGER NOT NULL DEFAULT 0, data_epoch TEXT NOT NULL DEFAULT '', refusal TEXT, payload TEXT NOT NULL DEFAULT '\{\}', source_rows INTEGER NOT NULL DEFAULT 0, computed_at TEXT, fail_count INTEGER NOT NULL DEFAULT 0, retry_after TEXT \)$/,
    /^CREATE INDEX idx_sales_daily_totals_pending ON sales_daily_totals\(business_date\) WHERE state <> 0$/,
    /^CREATE INDEX idx_customers_anonymous ON customers\(id\) WHERE COALESCE\(is_anonymous, 0\) <> 0$/,
    /^INSERT INTO sales_daily_totals\(business_date, state\) SELECT DISTINCT COALESCE\(date\(created_at, '\+7 hours'\), ''\), 1 FROM sales WHERE 1 ON CONFLICT\(business_date\) DO NOTHING$/,
    /^INSERT INTO system_flags \(key, value, updated_at\) VALUES \('sales_daily_coverage', json_object\('epoch', \(SELECT value FROM system_flags WHERE key = 'data_epoch'\), 'kernel', \d+\), CURRENT_TIMESTAMP\) ON CONFLICT\(key\) DO UPDATE SET value = excluded\.value, updated_at = excluded\.updated_at$/,
  ]
  const derivedDailyTotalsFile = (text, repairText) => {
    const code = sqlCode(text)
    const seen = new Set()
    let triggersOk = true
    const rest = code.replace(/CREATE TRIGGER (\w+) ((?:AFTER|BEFORE) [A-Za-z_ ]+? ON \w+)\s+WHEN ([\s\S]*?)\s+BEGIN([\s\S]*?)\bEND\s*;/gi, (_all, name, event, when, body) => {
      const wanted = DERIVED_TRIGGERS[name]
      const clean = (value) => value.replace(/\s+/g, ' ').trim()
      if (!wanted || seen.has(name) || clean(event) !== wanted[0] || clean(when) !== wanted[1] || clean(body) !== wanted[2]) triggersOk = false
      seen.add(name)
      return ' '
    })
    if (!triggersOk || seen.size !== Object.keys(DERIVED_TRIGGERS).length) return false
    const statements = rest.split(';').map((v) => v.replace(/\s+/g, ' ').trim()).filter(Boolean)
    const matched = new Set()
    for (const statement of statements) {
      const index = DERIVED_STATEMENTS.findIndex((pattern) => pattern.test(statement))
      if (index >= 0) { if (matched.has(index)) return false; matched.add(index); continue }
      if (!(/^SELECT CASE WHEN /i.test(statement) && /THEN 1 ELSE json_extract\('\[\]','\$\[\w+\]'\) END$/.test(statement)
        && !/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA)\b/i.test(statement))) return false
    }
    if (matched.size !== DERIVED_STATEMENTS.length) return false
    const named = namedIn(repairText)
    const repairCode = sqlCode(repairText)
    return !named('sales_daily_totals') && !/sales_daily_(coverage|quarantine)|data_epoch/i.test(repairCode)
      && !repairWrites(repairText).includes('customers') && !repairWrites(repairText).includes('sales')
      && !/\bUPDATE\s+(?:OR\s+\w+\s+)?sales\b[^;]*\bcreated_at\b/i.test(repairCode)
  }
  const derivedDaily = chain.filter((file) => file === '0308_sales_daily_totals.sql' && derivedDailyTotalsFile(chainText(file), migrationText))
  assert.deepEqual(derivedDaily, ['0308_sales_daily_totals.sql'])
  {
    const text = chainText(derivedDaily[0])
    const wrongs = [
      ['a business write after it', text + '\nUPDATE sale_items SET cost_price_usd = 123;'],
      ['a trigger body that writes another table', text.replace("SELECT COALESCE(date(OLD.created_at, '+7 hours'), ''), 1 WHERE 1", "SELECT COALESCE(date(OLD.created_at, '+7 hours'), ''), 1 WHERE 1 AND (SELECT 1 FROM sale_items) IS NOT NULL")],
      ['a mark trigger on a table the repair writes', text.replace('AFTER INSERT ON sale_write_revisions', 'AFTER INSERT ON sale_items')],
      ['a mark that moves a state other than to dirty', text.split('SET state = 1 WHERE state <> 1').join('SET state = 0 WHERE state <> 0')],
      ['a seed read from a table the repair writes', text.replace('SELECT DISTINCT COALESCE(date(created_at, \'+7 hours\'), \'\'), 1 FROM sales WHERE 1', 'SELECT DISTINCT COALESCE(date(created_at, \'+7 hours\'), \'\'), 1 FROM sale_items WHERE 1')],
      ['a second seed', text + "\nINSERT INTO sales_daily_totals(business_date, state) SELECT DISTINCT COALESCE(date(created_at, '+7 hours'), ''), 1 FROM sales WHERE 1 ON CONFLICT(business_date) DO NOTHING;"],
      ['a revision trigger whose dirty probe asks for another state', text.replace('AND t.state = 1)', 'AND t.state = 0)')],
      ['a missing trigger', text.replace(/CREATE TRIGGER sales_daily_mark_sale_moved[\s\S]*?\nEND;/, '')],
    ]
    for (const [label, wrong] of wrongs) {
      assert.notEqual(wrong, text, label)
      assert.equal(derivedDailyTotalsFile(wrong, migrationText), false, 'control: still a dependency: ' + label)
    }
    assert.equal(derivedDailyTotalsFile(text, migrationText + '\nUPDATE sales SET created_at = created_at;'), false, 'control: a repair that moves created_at is a dependency')
    assert.equal(derivedDailyTotalsFile(text, migrationText + '\nINSERT INTO sales_daily_totals(business_date) VALUES (\'x\');'), false, 'control: a repair that names the derived table is a dependency')
    assert.equal(derivedDailyTotalsFile('-- header: UPDATE sale_items SET cost_price_usd = 1;\n' + text, migrationText), true, 'control: a comment header changes nothing')
  }
  // 0337: one UPDATE that marks old-system sales (the flag-only columns of sales) and one read-only assertion. It READS sale_items, movements and
  // allocations; the repair writes only cost columns of sale_items and return_items (plus its own tables and the branches sentinel), none of which the
  // file names, so neither order changes what the other sees. assertPopulatedOrders then runs both orders with this file in the chain.
  const oldSalesMarkFile = (text, repairText) => {
    const statements = splitStatements(sqlCode(text)).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
    if (statements.length !== 2) return false
    const update = /^UPDATE sales SET (.+?) WHERE /i.exec(statements[0])
    if (!update || !setAssignments(update[1]).every((a) => { const column = /^(\w+)\s*=/.exec(a)?.[1]; return column && FLAG_ONLY_COLUMNS.sales.includes(column) && !namedIn(repairText)(column) })) return false
    if (!/^SELECT CASE WHEN NOT EXISTS \(.+THEN 1 ELSE json_extract\('\[\]','\$\[\w+\]'\) END$/.test(statements[1])) return false
    if (statements.some((s, i) => /\b(INSERT|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA)\b/i.test(s) || (i && /\bUPDATE\b/i.test(s)))) return false
    const writtenColumns = [...sqlCode(repairText).matchAll(/\bUPDATE\s+(\w+)\s+SET\s+([^;]+)/gi)].flatMap((m) => setAssignments(m[2]).map((a) => `${m[1]}.${/^(\w+)\s*=/.exec(a)?.[1]}`.toLowerCase()))
    if (!writtenColumns.length || !writtenColumns.every((w) => ['sale_items.cost_price_usd', 'return_items.cost_price_usd'].includes(w))) return false
    if (repairWrites(repairText).some((table) => !['sale_items', 'return_items', 'branches'].includes(table) && !table.startsWith('sale_cost_repair_'))) return false
    return !/\b(cost_price_usd|return_items|branches|sale_write_revisions|sale_cost_repair\w*)\b/i.test(sqlCode(text))
  }
  const oldSalesMark = chain.filter((file) => file === '0337_old_sales_stock_skipped.sql' && oldSalesMarkFile(chainText(file), migrationText))
  if (chain.includes('0337_old_sales_stock_skipped.sql')) {
    assert.deepEqual(oldSalesMark, ['0337_old_sales_stock_skipped.sql'])
    const text = chainText(oldSalesMark[0])
    assert.equal(oldSalesMarkFile(text, migrationText.replace(/(\bUPDATE\s+sale_items\s+SET\s+)/gi, '$1cost_price_usd = 1, product_id = ')), false, 'control: a repair that sets a second column is a dependency')
    for (const [label, wrong] of [
      ['a business write after it', text + '\nUPDATE sale_items SET cost_price_usd = 1;'],
      ['a column the repair writes is read', text.replace('si.damaged_lot_id IS NOT NULL', 'si.cost_price_usd IS NOT NULL')],
      ['another column is set', text.replace('stock_skipped = 1,', "stock_skipped = 1, notes = 'x',")],
      ['a return line is read', text.replace('sale_item_batch_allocations', 'return_items')],
    ]) {
      assert.notEqual(wrong, text, label)
      assert.equal(oldSalesMarkFile(wrong, migrationText), false, 'control: still a dependency: ' + label)
    }
    assert.equal(oldSalesMarkFile(text, migrationText + '\nUPDATE inventory_movements SET quantity = 0;'), false, 'control: a repair that writes movements is a dependency')
    assert.equal(oldSalesMarkFile(text, migrationText + '\nUPDATE sale_items SET product_id = 1;'), false, 'control: a repair that moves a product is a dependency')
  }
  // 0343: two new nullable columns, one UPDATE that fills only the new inventory_movements.removal_kind from the row's own reason, one index of the rows it
  // leaves empty, and two read-only assertions. The repair never names the new columns and never writes a movement, so neither order changes what the other sees.
  const removalKindFile = (text, repairText) => {
    const statements = splitStatements(sqlCode(text)).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
    const assertion = /^SELECT CASE WHEN .+ THEN 1 ELSE json_extract\('\[\]','\$\[\w+\]'\) END$/
    const added = statements.slice(1, 3).map((s) => /^ALTER TABLE (inventory_movements|inventory_check_items) ADD COLUMN (\w+) (TEXT|INTEGER)$/.exec(s)?.[2])
    const [index] = statements.splice(4, 1)
    return statements.length === 5 && assertion.test(statements[0]) && assertion.test(statements[4])
      && index === "CREATE INDEX IF NOT EXISTS idx_inventory_movements_unsorted_loss ON inventory_movements (id) WHERE removal_kind IS NULL AND movement_type IN ('remove', 'write_off', 'delete') AND quantity > 0"
      && added.every((column) => column && !namedIn(repairText)(column))
      && /^UPDATE inventory_movements SET removal_kind = sorted\.kind FROM \(.+\) AS sorted WHERE sorted\.id = inventory_movements\.id AND sorted\.kind IS NOT NULL$/.test(statements[3])
      && !/\b(INSERT|DELETE FROM|REPLACE INTO|DROP|CREATE|PRAGMA)\b/i.test(statements.join(' ')) && (statements.join(' ').match(/\bUPDATE\b/gi) || []).length === 1
      && !/\b(sales|sale_items|return_items|branches|products|product_batches|audit_logs|sale_cost_repair\w*)\b/i.test(statements.join(' '))
      && !repairWrites(repairText).includes('inventory_movements')
  }
  const removalKind = chain.filter((file) => file === '0343_removal_kind.sql' && removalKindFile(chainText(file), migrationText))
  if (chain.includes('0343_removal_kind.sql')) {
    assert.deepEqual(removalKind, ['0343_removal_kind.sql'])
    const text = chainText(removalKind[0])
    for (const [label, wrong] of [
      ['a business write after it', text + '\nUPDATE sale_items SET cost_price_usd = 1;'],
      ['a second column is written', text.replace('SET removal_kind = sorted.kind', 'SET removal_kind = sorted.kind, unit_cost_usd = 0')],
      ['a table the repair writes is read', text.replace('SELECT id, CASE', 'SELECT id, (SELECT MAX(cost_price_usd) FROM sale_items) AS c, CASE')],
      ['a new column with a name the repair reads', text.replace('ADD COLUMN found_batch_id INTEGER', 'ADD COLUMN cost_price_usd INTEGER')],
      ['another index', text.replace('ON inventory_movements (id) WHERE', 'ON inventory_movements (id, unit_cost_usd) WHERE')],
    ]) {
      assert.notEqual(wrong, text, label)
      assert.equal(removalKindFile(wrong, migrationText), false, 'control: still a dependency: ' + label)
    }
    assert.equal(removalKindFile(text, migrationText + '\nUPDATE inventory_movements SET quantity = 0;'), false, 'control: a repair that writes movements is a dependency')
  }
  // 0350: one UPDATE of inventory_movements.removal_kind between two read-only assertions, reading that table alone. The repair writes no movement and never
  // names the column, so neither order changes what the other sees.
  const testersLostFile = (text, repairText) => {
    const statements = splitStatements(sqlCode(text)).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
    const assertion = /^SELECT CASE WHEN .+ THEN 1 ELSE json_extract\('\[\]','\$\[\w+\]'\) END$/
    return statements.length === 3 && assertion.test(statements[0]) && assertion.test(statements[2])
      && /^UPDATE inventory_movements SET removal_kind = 'lost' WHERE id IN \( SELECT id FROM \( .+ \) WHERE used AND NOT \([^)]+\) \)$/.test(statements[1])
      && !/\b(INSERT|DELETE FROM|REPLACE INTO|DROP|CREATE|ALTER|PRAGMA)\b/i.test(statements.join(' ')) && (statements.join(' ').match(/\bUPDATE\b/gi) || []).length === 1
      && !/\b(sales|sale_items|return_items|returns|branches|products|product_batches|audit_logs|undo_snapshots|sale_cost_repair\w*)\b/i.test(statements.join(' '))
      && !repairWrites(repairText).includes('inventory_movements') && !namedIn(repairText)('removal_kind')
  }
  const testersLost = chain.filter((file) => file === '0350_testers_gifts_are_lost.sql' && testersLostFile(chainText(file), migrationText))
  if (chain.includes('0350_testers_gifts_are_lost.sql')) {
    assert.deepEqual(testersLost, ['0350_testers_gifts_are_lost.sql'])
    const text = chainText(testersLost[0])
    for (const [label, wrong] of [
      ['a business write after it', text + '\nUPDATE sale_items SET cost_price_usd = 1;'],
      ['a second column is written', text.replace("SET removal_kind = 'lost'", "SET removal_kind = 'lost', unit_cost_usd = 0")],
      ['a table the repair writes is read', text.replace('WHERE used AND NOT', 'WHERE id IN (SELECT id FROM sale_items) AND used AND NOT')],
    ]) {
      assert.notEqual(wrong, text, label)
      assert.equal(testersLostFile(wrong, migrationText), false, 'control: still a dependency: ' + label)
    }
    assert.equal(testersLostFile(text, migrationText + '\nUPDATE inventory_movements SET quantity = 0;'), false, 'control: a repair that writes movements is a dependency')
  }
  // 0340: one flag of its own, three triggers on products that write only that flag, and two indexes. The repair writes neither products nor received dates nor flags and never names
  // the flag, so no trigger fires in it, nothing it reads is changed, and neither order changes what the other sees.
  const listStampFile = (text, repairText) => {
    const statements = splitStatements(sqlCode(text)).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
    const flag = "UPDATE system_flags SET value = lower(hex(randomblob(8))) WHERE key = 'product_list_stamp'"
    const kinds = statements.map((s) => s === "INSERT OR IGNORE INTO system_flags (key, value) VALUES ('product_list_stamp', lower(hex(randomblob(8))))" ? 'flag'
      : /^CREATE TRIGGER IF NOT EXISTS product_list_stamp_\w+ AFTER (INSERT|DELETE|UPDATE OF [\w, ]+) ON products WHEN /.test(s) && s.endsWith(` BEGIN ${flag}`) && !/\b(INSERT INTO|REPLACE|DELETE FROM|UPDATE \w+ SET)\b/i.test(s.slice(0, s.indexOf(' BEGIN '))) ? 'trigger' : s === 'END' ? 'end'
        : /^CREATE INDEX IF NOT EXISTS \w+ ON (products|product_batches) \(/.test(s) ? 'index' : 'other')
    if (kinds.join() !== 'flag,trigger,end,trigger,end,trigger,end,index,index') return false
    return !/\b(UPDATE|INTO|FROM|TABLE|ON)\s+system_flags\b|\b(UPDATE( OR \w+)?|INTO|DELETE FROM|TABLE)\s+(products|product_batches)\b|product_list_stamp/i.test(sqlCode(repairText))
  }
  const listStamp = chain.filter((file) => file === '0340_product_list_stamp.sql' && listStampFile(chainText(file), migrationText))
  if (chain.includes('0340_product_list_stamp.sql')) {
    assert.deepEqual(listStamp, ['0340_product_list_stamp.sql'])
    const text = chainText(listStamp[0])
    for (const [label, wrong] of [
      ['a business write after it', text + '\nUPDATE sale_items SET cost_price_usd = 1;'],
      ['a trigger on a table the repair writes', text.replace('AFTER INSERT ON products', 'AFTER INSERT ON sale_items')],
      ['a trigger that writes another table', text.replace("WHERE key = 'product_list_stamp';\nEND", "WHERE key = 'product_list_stamp'; UPDATE sale_items SET cost_price_usd = 1;\nEND")],
      ['another flag', text.replace("VALUES ('product_list_stamp'", "VALUES ('maintenance'")],
      ['an index on a table the repair writes', text.replace('ON product_batches (', 'ON sale_items (')],
      ['a missing trigger', text.replace(/CREATE TRIGGER IF NOT EXISTS product_list_stamp_delete[\s\S]*?\nEND;/, '')],
    ]) {
      assert.notEqual(wrong, text, label)
      assert.equal(listStampFile(wrong, migrationText), false, 'control: still a dependency: ' + label)
    }
    for (const write of ['UPDATE products SET name = name', "UPDATE system_flags SET value = 'x'", 'DELETE FROM product_batches']) assert.equal(listStampFile(text, migrationText + '\n' + write + ';'), false, 'control: a repair that writes what it touches is a dependency: ' + write)
  }
  // 0348: three insert guards are made again under their own names, with one more condition (they rest while a restore holds the shop). A guard only refuses; it writes nothing.
  // The repair inserts no sale, no return and no product, so none of them ever fires in it and neither order changes what the other sees.
  const insertGuardsFile = (text, repairText) => {
    const statements = splitStatements(sqlCode(text)).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
    if (statements.length !== 9) return false
    for (let i = 0; i < 9; i += 3) {
      const name = /^DROP TRIGGER IF EXISTS (\w+)$/.exec(statements[i])?.[1], made = /^CREATE TRIGGER (\w+) BEFORE INSERT ON (sales|returns|products) WHEN (.+) BEGIN SELECT RAISE\(ABORT, '\w+'\)$/.exec(statements[i + 1])
      if (!name || made?.[1] !== name || statements[i + 2] !== 'END' || /\b(INSERT|UPDATE|DELETE|REPLACE INTO)\b/i.test(made[3])) return false
    }
    return !/\bINTO\s+(sales|returns|products)\b/i.test(sqlCode(repairText))
  }
  const insertGuards = chain.filter((file) => file === '0348_insert_guards_rest_in_a_restore.sql' && insertGuardsFile(chainText(file), migrationText))
  if (chain.includes('0348_insert_guards_rest_in_a_restore.sql')) {
    assert.deepEqual(insertGuards, ['0348_insert_guards_rest_in_a_restore.sql'])
    const text = chainText(insertGuards[0])
    for (const [label, wrong] of [
      ['a business write after it', text + '\nUPDATE sale_items SET cost_price_usd = 1;'],
      ['a guard of a table the repair writes', text.replace('BEFORE INSERT ON returns', 'BEFORE INSERT ON sale_items')],
      ['a guard of a change instead of an insert', text.replace('BEFORE INSERT ON sales', 'BEFORE UPDATE ON sales')],
      ['a guard that writes', text.replace("SELECT RAISE(ABORT, 'product_cost_review_write_refused');", "UPDATE sale_items SET cost_price_usd = 1;")],
      ['another guard dropped', text.replace('DROP TRIGGER IF EXISTS returns_money_precision_insert', 'DROP TRIGGER IF EXISTS returns_money_precision_update')],
    ]) {
      assert.notEqual(wrong, text, label)
      assert.equal(insertGuardsFile(wrong, migrationText), false, 'control: still a dependency: ' + label)
    }
    for (const table of ['sales', 'returns', 'products']) assert.equal(insertGuardsFile(text, migrationText + '\nINSERT INTO ' + table + '(id) VALUES (1);'), false, 'control: a repair that inserts into it is a dependency: ' + table)
  }
  const dependencies = chain.filter((f) => !testersLost.includes(f) && !removalKind.includes(f) &&!insertGuards.includes(f) && !listStamp.includes(f) &&!oldSalesMark.includes(f) && !costReviewDdl.includes(f)&& !(f === '0273_conflict_marks_and_indexes.sql' && conflictMarksFile(chainText(f))) && !admissionGuards.includes(f) && !indexOnly(chainText(f)) && !indexWithAssertionsOnly(chainText(f)) && !indexChangesOnly(chainText(f), migrationText, chain.filter((g) => g < f).map(chainText).join('\n')) && !additiveUnread(chainText(f), migrationText) && !schemaOnlyUnread(chainText(f), migrationText) && !mixed.includes(f) && !flagOnly.includes(f) && !backfills.includes(f) && !revisionTriggers.includes(f) && !systemMark.includes(f) && !loyaltyResets.includes(f) && !derivedDaily.includes(f) && touched.some(namedIn(chainText(f))))
  assert.ok(['sale_items', 'return_items', 'catalog_cost_repair_0195_backup'].every((t) => touched.includes(t)), 'control: the scan sees the two tables it writes and the 0195 backup it reads')
  assert.ok(dependencies.includes('0195_catalog_cost_on_hand.sql'), 'control: the scan finds 0195')
  assert.ok(indexOnly('-- x\nCREATE INDEX IF NOT EXISTS i ON sale_items(id);\nCREATE UNIQUE INDEX j ON sale_items(id);'), 'control: an index-only file is skipped')
  assert.ok(!indexOnly('CREATE INDEX i ON sale_items(id); UPDATE sale_items SET cost_price_usd = 0;') && !indexOnly('ALTER TABLE sale_items ADD COLUMN z INTEGER;'), 'control: a file that also changes rows or columns is still a dependency')
  assert.ok(additiveUnread('ALTER TABLE sale_items ADD COLUMN zzz_unread INTEGER NOT NULL DEFAULT 0;', migrationText), 'control: a new column the repair never names is skipped')
  if (chain.includes('0263_sale_return_tags.sql')) {
    const tags = chainText('0263_sale_return_tags.sql')
    assert.ok(schemaOnlyUnread(tags, migrationText), 'control: the schema-only 0263 is independent')
    for (const wrong of [`${tags}\nUPDATE sales SET return_state = 'full';`, `${tags}\nALTER TABLE sale_items ADD COLUMN cost_price_usd REAL;`,
      `${tags}\nCREATE TABLE IF NOT EXISTS sale_items (id INTEGER);`, `${tags}\nSELECT CASE WHEN (SELECT 1) THEN 1 ELSE json_extract('[]','$[x]') END; DELETE FROM sale_items;`,
      'CREATE INDEX i ON sale_items(id);']) assert.equal(schemaOnlyUnread(wrong, migrationText), false, `control: still a dependency: ${wrong.split('\n').pop()}`)
  }
  if (chain.includes('0271_sale_payment_events.sql')) {
    const events = chainText('0271_sale_payment_events.sql')
    assert.ok(schemaOnlyUnread(events, migrationText), 'control: the schema-only 0271 (new ledger table, its guard triggers) is independent')
    for (const wrong of [`${events}
UPDATE sales SET payments_version = 1;`, `${events}
INSERT INTO sale_payment_events(event_id) VALUES('x');`,
      `${events}
CREATE TRIGGER sale_items_t AFTER INSERT ON sale_items BEGIN SELECT 1; END;`,
      `${events}
CREATE TRIGGER sales_t AFTER UPDATE ON sales BEGIN SELECT 1; END;`, `${events}
ALTER TABLE sale_items ADD COLUMN cost_price_usd REAL;`])
      assert.equal(schemaOnlyUnread(wrong, migrationText), false, `control: still a dependency: ${wrong.split('\n').pop()}`)
  }
  if (chain.includes('0292_expense_label_type_catalogs.sql')) {
    const catalogs = chainText('0292_expense_label_type_catalogs.sql')
    assert.ok(schemaOnlyUnread(catalogs, migrationText), 'control: the new-tables-and-index 0292 (expense label and type catalogs) is independent')
    // The rule as first written (b90dbca6d): any file of new tables, indexes and assertions, whatever table they name.
    const widenedNewTablesRule = (text, repair) => {
      const named = namedIn(repair)
      const parts = sqlCode(text).split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
      const made = parts.map((s) => /^CREATE TABLE (?:IF NOT EXISTS )?(\w+) \(/i.exec(s)?.[1]).filter(Boolean)
      return made.length > 0 && !made.some(named) && parts.every((s) => /^CREATE (TABLE|UNIQUE INDEX|INDEX) /i.test(s) || /^SELECT CASE WHEN /i.test(s))
    }
    assert.ok(widenedNewTablesRule(catalogs, migrationText), 'control: the widened rule admits 0292 as well')
    const written = repairWrites(migrationText)
    assert.ok(written.includes('sale_items') && !namedIn(catalogs)('sale_items'), 'control: the repair writes sale_items and 0292 never names it')
    // The three below pass the widened rule ("new tables only") and fail the tightened one: each names a table the repair writes.
    for (const wrong of [`${catalogs}\nSELECT CASE WHEN (SELECT COUNT(*) FROM sale_items) >= 0 THEN 1 ELSE json_extract('[]','$[zz_after]') END;`,
      `${catalogs}\nCREATE UNIQUE INDEX zz_sale_items_unique ON sale_items (id);`,
      'CREATE TABLE IF NOT EXISTS zz_new (id INTEGER PRIMARY KEY);\nCREATE INDEX zz_new_on_lines ON sale_items (id);']) {
      assert.equal(schemaOnlyUnread(wrong, migrationText), false, `control: reads or indexes a table the repair writes: ${wrong.split('\n').pop()}`)
      assert.equal(widenedNewTablesRule(wrong, migrationText), true, `control: the widened rule would have admitted it: ${wrong.split('\n').pop()}`)
    }
    assert.ok(schemaOnlyUnread('CREATE TABLE IF NOT EXISTS zz_new (id INTEGER PRIMARY KEY);\nCREATE INDEX zz_new_idx ON zz_new (id);', migrationText), 'control: new tables and an index on them stay independent')
    for (const wrong of [`${catalogs}\nINSERT INTO fee_types (name, name_key) VALUES ('x', 'x');`, `${catalogs}\nUPDATE sales SET delivery_actual_cost_usd = 0;`,
      `${catalogs}\nCREATE TABLE IF NOT EXISTS sale_items (id INTEGER);`, `${catalogs}\nCREATE TRIGGER sales_t AFTER UPDATE ON sales BEGIN SELECT 1; END;`,
      `${catalogs}\nALTER TABLE sale_items ADD COLUMN cost_price_usd REAL;`, 'CREATE INDEX i ON sale_items(id);'])
      assert.equal(schemaOnlyUnread(wrong, migrationText), false, `control: still a dependency: ${wrong.split('\n').pop()}`)
  }
  if (chain.includes('0273_conflict_marks_and_indexes.sql')) {
    const marks = chainText('0273_conflict_marks_and_indexes.sql')
    assert.ok(conflictMarksFile(marks), 'control: the schema-and-mark-only 0273 is independent')
    for (const extra of ['UPDATE sale_items SET cost_price_usd = 0;', 'UPDATE products SET cost_price_usd = 0;',
      "INSERT INTO product_conflict_marks(product_id, mark) VALUES (1, 'no_barcode');", 'DELETE FROM sales;',
      'CREATE TRIGGER t AFTER INSERT ON sale_items BEGIN SELECT 1; END;', 'ALTER TABLE products ADD COLUMN z INTEGER;']) {
      assert.equal(conflictMarksFile(marks + '\n' + extra), false, 'control: still a dependency: ' + extra)
    }
    assert.equal(conflictMarksFile(marks.replace('CURRENT_TIMESTAMP FROM products;', 'CURRENT_TIMESTAMP FROM sale_items;')), false, 'control: a mark read from a table the repair writes is a dependency')
    // A PRE/POST assertion that reads a table the repair writes is a dependency too (this one is only caught by the word-boundary match).
    assert.equal(conflictMarksFile(marks + '\nSELECT CASE WHEN (SELECT COUNT(*) FROM sale_items) >= 0 THEN 1 ELSE json_extract(\'[]\',\'$[conflict_marks_x]\') END;'), false, 'control: an assertion reading sale_items is a dependency')
  }
  const queryIndexes = '0303_d1_query_indexes.sql'
  if (chain.includes(queryIndexes)) {
    const before = chain.filter((g) => g < queryIndexes).map(chainText).join('\n')
    const text = chainText(queryIndexes)
    assert.ok(indexChangesOnly(text, migrationText, before), 'control: the index-only 0303 (two partial indexes, one duplicate dropped) is independent')
    assert.ok(!indexWithAssertionsOnly(text), 'control: the existing rule alone rejects it (the DROP), so the new rule is what admits it')
    for (const wrong of [`${text}\nUPDATE sale_items SET cost_price_usd = 0;`, `${text}\nDELETE FROM settings;`, `${text}\nALTER TABLE settings ADD COLUMN z INTEGER;`,
      `${text}\nDROP INDEX idx_sale_items_sale_id;`, `${text}\nDROP INDEX idx_never_created_anywhere;`, 'CREATE INDEX i ON sale_items(id); UPDATE sale_items SET cost_price_usd = 0;'])
      assert.equal(indexChangesOnly(wrong, migrationText, before), false, `control: still a dependency: ${wrong.split('\n').pop()}`)
    // A unique index on a table the repair writes is not droppable under this rule, however it is named.
    assert.equal(indexChangesOnly('DROP INDEX zz_sale_items_unique', migrationText, 'CREATE UNIQUE INDEX zz_sale_items_unique ON sale_items (id);'), false, 'control: dropping an index on a table the repair writes is a dependency')
    assert.ok(indexChangesOnly('DROP INDEX zz_settings_unique', migrationText, 'CREATE UNIQUE INDEX zz_settings_unique ON settings (key);'), 'control: dropping an index on a table the repair never names is independent')
    assert.ok(indexChangesOnly('DROP INDEX zz_sale_items_plain', migrationText, 'CREATE INDEX zz_sale_items_plain ON sale_items (id);'), 'control (0309): dropping a NON-unique index enforces no rule, so it is independent even on a table the repair writes')
    assert.equal(indexChangesOnly('DROP INDEX zz_sale_items_plain', migrationText, 'CREATE UNIQUE INDEX zz_sale_items_plain ON sale_items (id);'), false, 'control (0309): the same drop of a UNIQUE index is still a dependency')
    assert.equal(indexChangesOnly('DROP INDEX zz_missing', migrationText, 'CREATE INDEX other ON sale_items (id);'), false, 'control (0309): an index no earlier file created is still a dependency')
  }
  const feeIndexes = '0267_fees_created_dt_and_credit_due_indexes.sql'
  if (chain.includes(feeIndexes)) {
    const indexes = chainText(feeIndexes)
    assert.ok(indexWithAssertionsOnly(indexes), 'control: the index-only 0267 with its assertions is independent')
    for (const wrong of [`${indexes}\nUPDATE product_batches SET payment_status = 'paid';`, `${indexes}\nDELETE FROM fees;`,
      `${indexes}\nALTER TABLE product_batches ADD COLUMN cost_price_usd REAL;`, 'SELECT CASE WHEN 1 THEN 1 ELSE json_extract(\'[]\',\'$[x]\') END;',
      'CREATE INDEX i ON sale_items(id); UPDATE sale_items SET cost_price_usd = 0;'])
      assert.equal(indexWithAssertionsOnly(wrong), false, `control: still a dependency: ${wrong.split('\n').pop()}`)
  }
  assert.ok(!additiveUnread('ALTER TABLE sale_items ADD COLUMN cost_price_usd REAL;', migrationText) && !additiveUnread('ALTER TABLE sale_items ADD COLUMN zzz INTEGER; UPDATE sale_items SET zzz = 1;', migrationText), 'control: a column the repair names, or any row change, is still a dependency')
  assert.ok(indexOnly('-- UPDATE sale_items SET cost_price_usd = 0;\n/* DELETE FROM sale_items; */\nCREATE INDEX i ON sale_items(id);'), 'control: SQL inside a comment never executes, so it is not a statement')
  assert.ok(!indexOnly("CREATE INDEX i ON sale_items(id) WHERE '--' <> ''; UPDATE sale_items SET cost_price_usd = 0;")
    && !additiveUnread("ALTER TABLE sale_items ADD COLUMN zzz_unread TEXT DEFAULT '/*'; UPDATE sale_items SET cost_price_usd = 0; -- */", migrationText), 'control: a comment marker inside a string literal cannot hide the statement after it')
  assert.ok(mixed.length > 0, 'control: the mixed additive scan proves at least one later file independent')
  // ---- RET-B 0235 rule controls (begin) ----
  assert.deepEqual(repairWrites(migrationText).filter((t) => ['sale_items', 'return_items'].includes(t)).sort(), ['return_items', 'sale_items'], 'control: the repair writes sale_items and return_items')
  const flagFile = 'CREATE TABLE IF NOT EXISTS zz_mark (id INTEGER PRIMARY KEY);\nINSERT OR IGNORE INTO zz_mark (id) SELECT id FROM sales;\nUPDATE sales SET stock_skipped = 1, stock_skipped_by_name = \'m\' WHERE id IN (SELECT id FROM zz_mark);'
  const atEnd = { priorTables: flagContext.finalTables, indirectWrites: flagContext.indirectWrites }
  assert.ok(flagColumnsUnread(flagFile, migrationText, atEnd), 'control: a mark-only file on allowlisted columns is independent')
  assert.equal(flagColumnsUnread(flagFile, migrationText), false, 'control: without the chain context nothing is independent (fail closed)')
  assert.ok(flagContext.indirectWrites.has('sale_write_revisions'), 'control: the repair writes sale_write_revisions through the 0120 trigger')
  assert.ok(!flagContext.priorTables.get('0235_imported_sales_stock_skipped.sql').has('imported_sale_stock_skip_0235'), 'control: 0235 creates its work table fresh')
  // B2b: an "own" helper that already exists fires its triggers. The same
  // file with no prior tables would pass, so the rejection is the new check.
  const existingHelper = "CREATE TABLE IF NOT EXISTS legacy_inventory_effects (source_key TEXT PRIMARY KEY, product_id INTEGER NOT NULL, branch_id INTEGER NOT NULL, batch_id INTEGER, quantity_delta REAL NOT NULL DEFAULT 0, movement_quantity REAL NOT NULL, movement_type TEXT NOT NULL, reason TEXT, reference_id INTEGER, occurred_at TEXT NOT NULL);\nINSERT INTO legacy_inventory_effects (source_key, product_id, branch_id, quantity_delta, movement_quantity, movement_type, occurred_at) VALUES ('b2b', 10, 1, 5, 5, 'adjustment', '2026-10-06');\nUPDATE sales SET stock_skipped = 1 WHERE id = 1;"
  assert.ok(flagContext.finalTables.has('legacy_inventory_effects'), 'control: legacy_inventory_effects exists in the chain')
  assert.ok(flagColumnsUnread(existingHelper, migrationText, { priorTables: new Set(), indirectWrites: flagContext.indirectWrites }), 'control: only the prior-table check stands between this file and acceptance')
  assert.equal(flagColumnsUnread(existingHelper, migrationText, atEnd), false, 'B2b: CREATE IF NOT EXISTS on an existing trigger-bearing table is not a helper')
  const revisionRead = 'UPDATE sales SET stock_skipped = 1 WHERE id IN (SELECT sale_id FROM sale_write_revisions WHERE revision > 1);'
  assert.ok(flagColumnsUnread(revisionRead, migrationText, { priorTables: flagContext.finalTables, indirectWrites: new Set(repairWrites(migrationText)) }), 'control: only the indirect-write check rejects the revision read')
  assert.equal(flagColumnsUnread(revisionRead, migrationText, atEnd), false, 'B2b: a WHERE reading a table the repair writes through a trigger is order-dependent')
  assert.ok(flagOnly.includes('0235_imported_sales_stock_skipped.sql'), 'the 0235 stock_skipped backfill is admitted by this rule, then proven by assertPopulatedOrders')
  const markOnly = (table, set) => `CREATE TABLE IF NOT EXISTS zz_mark (id INTEGER PRIMARY KEY);\nINSERT OR IGNORE INTO zz_mark (id) SELECT id FROM ${table};\nUPDATE ${table} SET ${set} WHERE id IN (SELECT id FROM zz_mark);`
  for (const wrong of [
    flagFile.replace('stock_skipped = 1', 'created_at = 1'),
    `${flagFile}\nUPDATE sale_items SET quantity = 1 WHERE id = 1;`,
    `${flagFile}\nINSERT INTO audit_logs (action) VALUES ('x');`,
    flagFile.replace('SELECT id FROM sales', 'SELECT sale_id FROM sale_items'),
    `${flagFile}\nCREATE TRIGGER t AFTER UPDATE ON sales BEGIN SELECT 1; END;`,
    flagFile.replace(/UPDATE sales[^;]*;/, ''),
    // RET-B-VERIFY B2: rowid aliases and keys renumber what the repair joins on.
    markOnly('sales', 'rowid = rowid + 1000000'),
    markOnly('sales', 'oid = -oid'),
    markOnly('sales', '_rowid_ = _rowid_ + 1'),
    markOnly('sales', 'id = id + 1'),
    markOnly('sales', 'branch_id = 2'),
    markOnly('product_batches', 'rowid = rowid + 1000000'),
    markOnly('sales', 'stock_skipped = 1, rowid = rowid + 1000000'),
    markOnly('sales', 'stock_skipped = 1, (rowid) = (rowid + 1000000)'),
    markOnly('sales', '(stock_skipped, rowid) = (1, rowid + 1000000)'),
    markOnly('sales', "notes = 'x'"),
    markOnly('sales', 'stock_skipped = 1').replace('UPDATE sales', 'UPDATE OR REPLACE sales'),
    // RET-B-VERIFY round 2 (B2b)
    'CREATE TABLE IF NOT EXISTS sale_write_revisions (sale_id INTEGER PRIMARY KEY, revision INTEGER);\nUPDATE sale_write_revisions SET revision = 0 WHERE sale_id > 0;\nUPDATE sales SET stock_skipped = 1 WHERE id = 1;',
    'CREATE TABLE IF NOT EXISTS zz_mark (id INTEGER PRIMARY KEY);\nCREATE TABLE IF NOT EXISTS zz_mark (id INTEGER PRIMARY KEY);\nUPDATE sales SET stock_skipped = 1 WHERE id IN (SELECT id FROM zz_mark);',
  ]) assert.equal(flagColumnsUnread(wrong, migrationText, atEnd), false, `control: still a dependency: ${wrong.split('\n').pop()}`)
  // ---- RET-B 0235 rule controls (end) ----
  for (const file of mixed) {
    assert.ok(mixedAdditiveUnread(`-- header: UPDATE sale_items SET cost_price_usd = 1;\n/* DROP TABLE sale_items; */\n${chainText(file)}`, migrationText), `control: a comment header leaves ${file} independent`)
    assert.ok(!mixedAdditiveUnread(`${chainText(file)}\n-- trailing note\nUPDATE sale_items SET cost_price_usd = 1;`, migrationText), `control: a real statement after a comment in ${file} is still a dependency`)
  }
  assertIdentityBackfillStatic(backfills, chainText, migrationText, schemaTables) // cutover lane LA (0229)
  assertRevisionTriggerStatic(revisionTriggers, chainText, migrationText) // cutover lane LD (0240)
  const later = chain.filter((f) => movedIn.indexOf(f) > movedIn.indexOf(heldName))
  assert.deepEqual(later.filter((f) => dependencies.includes(f)), [],
    `these chain files sort after ${heldName} yet touch a table it reads or writes (${touched.join(', ')}). ` +
    'A later file must have proven structural independence: wrangler applies whatever is ' +
    'unapplied in file-number order, so where that file is already applied (production) the repair runs after it, and on a ' +
    'fresh database it runs before it -- the two orders agree only when they cannot interact. Otherwise number the repair ' +
    'above that file in the owner-approved move.')
  // The chain plus it: production's order (every chain file already applied) ...
  fresh.exec(migrationText)
  assert.equal(fresh.prepare('SELECT COUNT(*) n FROM sale_cost_repair_0200').get().n, 0, 'fresh database: nothing to repair')
  // ... and a fresh database's once it is moved in (file-number order).
  const byNumber = fixedClockDb(movedIn.map((f) => (f === heldName ? migrationText : chainText(f))))
  assert.deepEqual(completeState(byNumber), completeState(fresh), `before or after ${later.join(', ') || 'no later file'}: identical full fresh state`)
  fresh.close()
  byNumber.close()
  assert.throws(() => openDb(loadAll({ through: 194 })).db.exec(migrationText), /catalog_cost_repair_0195_backup/, 'without 0195 it refuses to run')
  assertPopulatedOrders(chain, chainText, mixed, backfills, revisionTriggers, loyaltyResets)
})

check('owner-run audit: every header command is --command (never --file); the cut statements are the audit verbatim and run', () => {
  const header = migrationText.split('\n-- ============================== OWNER-RUN AUDIT')[1].split('\n-- Owner decision')[0]
  const commands = header.split('\n').filter((l) => /^--\s+node .*wrangler d1 execute/.test(l)).map((l) => l.replace(/^--\s+/, ''))
  assert.equal(commands.length, 5, 'A (two), B, C, D')
  for (const c of commands) {
    assert.match(c, /^node scripts\/with-wrangler-auth\.cjs wrangler d1 execute business-os --remote --command "/)
    assert.doesNotMatch(c, /--file/)
  }
  for (const read of ["bucket 'repair' -> lines = R", "bucket 'window' -> lines = W", "'returns_sale_linked' and 'returns_walk_in'", 'cost_delta_usd = D',
    "bucket 'ledger_unverified' -> lines", "bucket 'needs_owner_review' -> lines", "bucket 'after_window'"]) {
    assert.ok(header.includes(read), `header says to read ${read}`)
  }
  const { raw } = seed()
  // A: the literal SELECT (d1_migrations is wrangler's own table, absent here).
  const eraEnd = commands.map((c) => c.match(/--command "(SELECT [^"]*catalog_cost_repair_0195_backup)"/)).find(Boolean)
  assert.ok(eraEnd, 'A names the 0195 backup')
  const eraRow = raw.prepare(eraEnd[1]).get()
  assert.deepEqual([eraRow.fix_at, eraRow.era_end], ['2026-09-26 00:00:00', '2026-09-26 02:00:00'], 'A reads fix_at and the window end')
  // B, C, D: emulate  sed -n '/^-- N\. /,/;$/p' <audit> | grep -v '^--'
  const auditLines = auditText.split('\n')
  const cut = (n) => {
    const start = auditLines.findIndex((l) => l.startsWith(`-- ${n}. `))
    const end = auditLines.findIndex((l, i) => i > start && /;$/.test(l))
    return auditLines.slice(start, end + 1).filter((l) => !l.startsWith('--')).join('\n')
  }
  const sedCut = /sed -n '\/\^-- (\d)\\\. \/,\/;\$\/p' \.\.\/ops\/scripts\/audit\/sale-cost-on-hand-audit\.sql \| grep -v '\^--'\)" --json$/
  const cuts = commands.map((c) => c.match(sedCut)).filter(Boolean).map((m) => Number(m[1]))
  assert.deepEqual(cuts, [1, 2, 3], 'B, C, D cut statements 1, 2, 3 from the audit file')
  const strip = (s) => s.split('\n').filter((l) => !l.startsWith('--')).join('\n')
  for (const n of cuts) {
    assert.equal(cut(n), strip(auditStatements()[n - 1]), `statement ${n} cut verbatim`)
    // Survives a shell that flattens newlines: no comment left to swallow the rest.
    assert.doesNotMatch(cut(n), /--/, `statement ${n} carries no comment`)
  }
  const summary = Object.fromEntries(raw.prepare(cut(1).replace(/\n/g, ' ')).all().map((r) => [r.bucket, r]))
  assert.equal(summary.repair.lines, 5, 'R')
  assert.equal(summary.ledger_unverified.lines, Object.values(buckets(raw)).filter((b) => b.bucket === 'ledger_unverified').length, 'ledger_unverified count')
  assert.ok(summary.ledger_unverified.lines >= 4, 'the four seeded unverified lines at least')
  assert.equal(typeof summary.repair.cost_delta_usd, 'number', 'D')
  assert.equal(raw.prepare(cut(2)).all().length, Object.values(summary).reduce((n, r) => n + r.lines, 0), 'C lists every line B counts')
  assert.deepEqual(Object.keys(raw.prepare(cut(3)).get()), ['sold_cost_delta_usd', 'returned_cost_delta_usd', 'return_lines'])
  // Logs get counts and sums only: statements 1 and 3 print no id, number or name.
  for (const n of [1, 3]) for (const row of raw.prepare(cut(n)).all()) for (const [k, v] of Object.entries(row)) {
    assert.ok(k === 'bucket' || typeof v === 'number', `statement ${n} prints only aggregates (${k})`)
  }
})

clockSql.close()
console.log(`${checks} checks passed`)
