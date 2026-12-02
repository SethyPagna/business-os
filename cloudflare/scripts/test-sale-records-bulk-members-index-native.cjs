// F29 S3: the sale-records count finds bulk-action members through idx_sale_bulk_members_sale / idx_return_bulk_members_sale.
//
// Without a sale_id index the count scanned the members (or action_history, building automatic indexes) once per sale
// whenever table statistics existed. Migration 0324 adds both indexes and lib/saleRecords.ts pins them. Against every
// migration applied verbatim, with and without ANALYZE, this proves:
//   1. the new statement counts exactly what the old statement (same text, no INDEXED BY, plain JOIN) counts for
//      sales that sit in a sale bulk operation, in a return bulk operation, in both, in neither, and for a sale
//      whose only bulk member row belongs to another sale;
//   2. the plan seeks the member indexes, and neither scans a member table nor builds an automatic index;
//   3. as a control, the old statement on a schema without the indexes, under ANALYZE, does scan or build an automatic index, so the plan check can tell the two apart.
//
// Run: node scripts/test-sale-records-bulk-members-index-native.cjs

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { transformSync } = require('esbuild')
const Database = require('better-sqlite3')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.join(__dirname, '..')
const source = transformSync(fs.readFileSync(path.join(root, 'src/lib/saleRecords.ts'), 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
const mod = { exports: {} }
new Function('require', 'module', 'exports', source)((id) => {
  if (id.startsWith('.')) return new Proxy({}, { get: () => () => { throw new Error(`unused import ${id}`) } })
  return require(id)
}, mod, mod.exports)
const { buildSaleRecordsCountSql } = mod.exports

const newSql = buildSaleRecordsCountSql('?')
assert.match(newSql, /sale_bulk_members sbm INDEXED BY idx_sale_bulk_members_sale\s+CROSS JOIN sale_bulk_operations sbo/)
assert.match(newSql, /return_bulk_members m INDEXED BY idx_return_bulk_members_sale\s+CROSS JOIN return_bulk_operations ro[^\n]*\s+CROSS JOIN action_history rh/)
// The old statement is the real one from 32cbe34c0, frozen in a harness file, not derived from the new text.
const oldSql = require('./harness/sale_records_count_sql_base.cjs')('?')
assert.notEqual(oldSql, newSql)

function build({ extraHistory, extraMembers }) {
  const sql = new Database(':memory:')
  sql.pragma('foreign_keys = OFF')
  for (const migration of loadAll()) sql.exec(migration)
  const sale = sql.prepare(`INSERT INTO sales (id, receipt_number, created_at, sale_status, branch_id, subtotal_usd, total_usd, cashier_id, cashier_name, payment_method)
    VALUES (?, ?, '2026-07-01 03:00:00', 'cancelled', 1, 10, 10, 1, 'Cashier', 'Cash')`)
  for (let id = 1; id <= 12; id += 1) sale.run(id, `R${id}`)
  const history = sql.prepare("INSERT INTO action_history (id, scope, entity, entity_id, label, created_by_name, created_at) VALUES (?, 'global', 'sale', ?, 'x', 'admin', '2026-07-01 04:00:00')")
  const insertOp = sql.prepare("INSERT INTO sale_bulk_operations (id, actor_id, request_id, request_json, receipt_json, history_id, generation) VALUES (?, 1, ?, '{\"target_status\":\"cancelled\"}', '{}', ?, ?)")
  const insertMember = sql.prepare("INSERT INTO sale_bulk_members (operation_id, sale_id, revision, movement_fingerprint) VALUES (?, ?, 1, '[]')")
  const returnOp = sql.prepare("INSERT INTO return_bulk_operations (id, actor_id, request_id, request_json, receipt_json, history_id, generation) VALUES (?, 1, ?, '{\"field\":\"status\"}', ?, ?, ?)")
  const returnMember = sql.prepare('INSERT INTO return_bulk_members (operation_id, return_id, sale_id, stock_fingerprint, revision) VALUES (?, ?, ?, ?, 1)')
  const retRow = sql.prepare("INSERT INTO returns (id, sale_id, return_number, status, return_scope, total_refund_usd, created_at) VALUES (?, ?, ?, 'completed', 'customer', 1, '2026-07-01 05:00:00')")
  let historyId = 1
  // sale 1: sale bulk member only; sale 2: both; sale 3: return bulk member only; sale 4: another sale's operation only; sales 5 and 6: several memberships of one kind (below); the rest: none.
  history.run(historyId, 'op-1'); insertOp.run('op-1', 'r1', historyId, 1); historyId += 1
  insertMember.run('op-1', 1); insertMember.run('op-1', 2)
  retRow.run(21, 2, 'RT21'); retRow.run(23, 3, 'RT23')
  history.run(historyId, 'rop-1'); returnOp.run('rop-1', 'rr1', JSON.stringify({ items: [{ id: 21, changed: true, before: 'a', after: 'b' }, { id: 23, changed: true, before: 'a', after: 'b' }] }), historyId, 2); historyId += 1
  returnMember.run('rop-1', 21, 2, '[]'); returnMember.run('rop-1', 23, 3, '[]')
  history.run(historyId, 'op-2'); insertOp.run('op-2', 'r2', historyId, 0); historyId += 1
  insertMember.run('op-2', 40)
  // sale 5: a member of TWO sale bulk operations; sale 6: two returns, each in its own return bulk operation.
  for (const op of ['op-3', 'op-4']) { history.run(historyId, op); insertOp.run(op, `r-${op}`, historyId, 3); historyId += 1; insertMember.run(op, 5) }
  retRow.run(31, 6, 'RT31'); retRow.run(32, 6, 'RT32')
  for (const [op, returnId] of [['rop-2', 31], ['rop-3', 32]]) {
    history.run(historyId, op)
    returnOp.run(op, `r-${op}`, JSON.stringify({ items: [{ id: returnId, changed: true, before: 'a', after: 'b' }] }), historyId, 2); historyId += 1
    returnMember.run(op, returnId, 6, '[]')
  }
  for (let n = 0; n < extraHistory; n += 1) { history.run(historyId, `noise-${n}`); historyId += 1 }
  for (let n = 0; n < extraMembers; n += 1) {
    const id = `noise-op-${n}`
    insertOp.run(id, `nr${n}`, 1, 0)
    insertMember.run(id, 1000 + n)
    returnOp.run(`noise-rop-${n}`, `nrr${n}`, '{}', 1, 0)
    returnMember.run(`noise-rop-${n}`, 5000 + n, 2000 + n, '[]')
  }
  return sql
}

const ids = Array.from({ length: 12 }, (_, i) => i + 1)
const countSql = (sql) => (query) => sql.prepare(query.replace('IN (?)', `IN (${ids.map(() => '?').join(',')})`)).all(...ids)
const plan = (sql, query) => sql.prepare(`EXPLAIN QUERY PLAN ${query.replace('IN (?)', `IN (${ids.map(() => '?').join(',')})`)}`).all(...ids).map((r) => r.detail).join(' | ')

let passed = 0
const failures = []
function check(name, fn) {
  try { fn(); passed += 1; console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}`, error && error.message) }
}

for (const analyze of [false, true]) {
  const label = analyze ? 'with ANALYZE' : 'without ANALYZE'
  const sql = build({ extraHistory: 400, extraMembers: 150 })
  if (analyze) sql.exec('ANALYZE')
  const run = countSql(sql)
  const fresh = run(newSql)
  check(`${label}: counts equal the old statement for every sale`, () => {
    assert.equal(JSON.stringify(fresh), JSON.stringify(run(oldSql)))
    const byId = new Map(fresh.map((row) => [row.sale_id, Number(row.n)]))
    const plain = byId.get(12)
    assert.deepEqual([1, 2, 3].map((id) => byId.get(id) - plain), [2, 6, 4], 'sale bulk member, both kinds, return bulk member: what each adds over a sale with none (the old statement gives the same)')
    assert.equal(byId.get(4), plain, "another sale's bulk member must not count")
    assert.ok(byId.get(5) > plain && byId.get(6) > plain, 'a sale in two sale bulk operations and a sale with two returns in two return bulk operations each add to the count')
  })
  check(`${label}: the plan seeks both member indexes, no member scan, no automatic index`, () => {
    const text = plan(sql, newSql)
    assert.match(text, /idx_sale_bulk_members_sale/)
    assert.match(text, /idx_return_bulk_members_sale/)
    assert.doesNotMatch(text, /SCAN (sbm|m)\b/)
    assert.doesNotMatch(text, /AUTOMATIC/)
    assert.doesNotMatch(text, /SCAN rh/)
  })
}

check('control: without the indexes the old statement under ANALYZE scans a member table or action_history, or builds an automatic index', () => {
  const sql = build({ extraHistory: 400, extraMembers: 150 })
  sql.exec('DROP INDEX idx_sale_bulk_members_sale; DROP INDEX idx_return_bulk_members_sale; ANALYZE')
  const text = plan(sql, oldSql)
  assert.match(text, /SCAN (sbm|m|rh)|AUTOMATIC/, text)
})

check('a mutant without the indexes on a scratch schema is detected by the plan check', () => {
  const sql = build({ extraHistory: 5, extraMembers: 5 })
  sql.exec('DROP INDEX idx_sale_bulk_members_sale; DROP INDEX idx_return_bulk_members_sale')
  assert.throws(() => countSql(sql)(newSql), /no such index/)
})

console.log(`${passed} passed, ${failures.length} failed`)
process.exit(failures.length ? 1 : 0)
