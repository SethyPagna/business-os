const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
function seedFixture(raw, seed) {
  const value = seedStockFixture(raw, seed)
  assert.throws(() => raw.exec("INSERT INTO products(name) VALUES('unadmitted fixture probe')"), /stock_transaction_required/)
  return value
}
function seedMarker(raw, key, seed) {
  const value = seedFixture(raw, seed)
  assert.ok(raw.prepare('SELECT value FROM system_flags WHERE key=?').get(key))
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM system_flags WHERE key='stock_transaction_permit'").get().n, 0)
  return value
}
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Database = require('better-sqlite3')
const { loadAll } = require('./harness/load_migrations.cjs')

const migrationPath = path.join(__dirname, '../migrations/0140_sale_record_events.sql')
const migration = fs.readFileSync(migrationPath, 'utf8')
assert(!migration.includes('\r'), '0140 trigger SQL must remain LF-only')

const db = new Database(':memory:')
for (const sql of loadAll()) db.exec(sql)
db.pragma('foreign_keys = ON')
db.prepare("INSERT INTO sales(id,receipt_number) VALUES(1,'S-1'),(2,'S-2')").run()

const change = JSON.stringify([{
  field: 'sale_status',
  before: { state: 'known_value', value: 'completed' },
  after: { state: 'known_value', value: 'returned' },
}])
const insert = db.prepare(`INSERT INTO sale_record_events(
  id,sale_id,source_kind,source_id,generation,kind,via,actor_id,actor_username,occurred_at,changes_json,request_digest,response_json
) VALUES(@id,@sale_id,@source_kind,@source_id,@generation,@kind,@via,1,'admin','2026-09-08T00:00:00.000Z',@changes_json,@request_digest,@response_json)`)
const valid = (overrides = {}) => ({
  id: crypto.randomUUID(), sale_id: 1, source_kind: 'sale_status',
  source_id: `actor:1:request:${crypto.randomUUID()}`, generation: 0,
  kind: 'status_changed', via: 'apply', changes_json: change,
  request_digest: 'a'.repeat(64), response_json: '{"success":true}',
  ...overrides,
})

insert.run(valid())
assert.equal(db.prepare('SELECT COUNT(*) n FROM sale_record_events').get().n, 1)
for (const [label, overrides] of [
  ['id', { id: 'not-a-uuid' }],
  ['source', { source_kind: 'other' }],
  ['kind', { kind: 'legacy_sale_change' }],
  ['via', { via: 'amend' }],
  ['generation', { generation: 1.5 }],
  ['json', { changes_json: '{bad' }],
  ['empty changes', { changes_json: '[]' }],
  ['too many changes', { changes_json: JSON.stringify(Array.from({ length: 13 }, () => JSON.parse(change)[0])) }],
  ['digest', { request_digest: 'G'.repeat(64) }],
  ['response shape', { response_json: '[]' }],
  ['source kind pair', { kind: 'item_added' }],
  ['direct replay generation', { generation: 1, via: 'undo' }],
]) assert.throws(() => insert.run(valid(overrides)), /constraint|malformed JSON/i, label)

insert.run(valid({ source_kind: 'sale_settlement', source_id: crypto.randomUUID(), kind: 'payment_settled', generation: 1, via: 'undo' }))
assert.throws(() => insert.run(valid({ source_kind: 'sale_settlement', source_id: crypto.randomUUID(), kind: 'payment_settled', generation: 2, via: 'undo' })), /constraint/i)

const oversized = JSON.stringify([{ field: 'sale_status', before: { state: 'known_value', value: 'ក'.repeat(22000) }, after: { state: 'known_none' } }])
assert(Buffer.byteLength(oversized, 'utf8') > 65536 && oversized.length < 65536, 'fixture distinguishes UTF-8 bytes from JS characters')
assert.throws(() => insert.run(valid({ changes_json: oversized })), /constraint/i)

const shared = `actor:1:request:${crypto.randomUUID()}`
insert.run(valid({ source_id: shared }))
assert.throws(() => insert.run(valid({ source_id: shared, sale_id: 2, kind: 'cancelled' })), /unique/i, 'direct request cannot target a second sale')
const bulkSource = crypto.randomUUID()
insert.run(valid({ source_kind: 'sale_bulk_status', source_id: bulkSource }))
insert.run(valid({ source_kind: 'sale_bulk_status', source_id: bulkSource, sale_id: 2 }))
assert.throws(() => insert.run(valid({ source_kind: 'sale_bulk_status', source_id: bulkSource, kind: 'cancelled' })), /unique/i, 'kind cannot duplicate one source generation and sale')

const immutableId = valid()
insert.run(immutableId)
assert.throws(() => db.prepare('UPDATE sale_record_events SET subject=? WHERE id=?').run('rewrite', immutableId.id), /immutable/i)
assert.throws(() => db.prepare('DELETE FROM sale_record_events WHERE id=?').run(immutableId.id), /immutable/i)
seedMarker(db, "maintenance", () => db.prepare("INSERT INTO system_flags(key,value) VALUES('maintenance','{" + '"mode":"backup"' + "}') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run())
assert.throws(() => db.prepare('DELETE FROM sale_record_events WHERE id=?').run(immutableId.id), /immutable/i)
seedMarker(db, "maintenance", () => db.prepare("UPDATE system_flags SET value='{" + '"mode":"restore"' + "}' WHERE key='maintenance'").run())
db.prepare('DELETE FROM sale_record_events WHERE id=?').run(immutableId.id)

const resetId = valid()
insert.run(resetId)
db.prepare("DELETE FROM system_flags WHERE key='maintenance'").run()
seedMarker(db, "sale_record_events_reset_guard", () => db.prepare("INSERT INTO system_flags(key,value) VALUES('sale_record_events_reset_guard','{" + '"mode":"reset","token":""' + "}')").run())
assert.throws(() => db.prepare('DELETE FROM sale_record_events WHERE id=?').run(resetId.id), /immutable/i)
seedMarker(db, "sale_record_events_reset_guard", () => db.prepare("UPDATE system_flags SET value='{" + '"mode":"reset","token":"test-reset"' + "}' WHERE key='sale_record_events_reset_guard'").run())
db.prepare('DELETE FROM sale_record_events WHERE id=?').run(resetId.id)
db.prepare("DELETE FROM system_flags WHERE key='sale_record_events_reset_guard'").run()

const fkId = valid()
insert.run(fkId)
assert.throws(() => db.prepare('DELETE FROM sales WHERE id=1').run(), /foreign key/i)

db.prepare("INSERT INTO returns(id,return_number,sale_id) VALUES(1,'R-1',1)").run()
const receiptInsert = db.prepare(`INSERT INTO return_mutation_receipts(
  id,actor_id,return_id,sale_id,mutation_kind,request_id,request_digest,
  request_json,response_json,occurred_at
) VALUES(@id,@actor_id,@return_id,@sale_id,@mutation_kind,@request_id,@request_digest,
  @request_json,@response_json,@occurred_at)`)
const validReceipt = (overrides = {}) => ({
  id: crypto.randomUUID(), actor_id: 1, return_id: 1, sale_id: 1,
  mutation_kind: 'edit', request_id: `return-edit-${crypto.randomUUID()}`,
  request_digest: 'b'.repeat(64), request_json: '{"return_id":1}',
  response_json: '{"id":1,"updated_at":"2026-09-08T00:00:00.000Z"}',
  occurred_at: '2026-09-08T00:00:00.000Z', ...overrides,
})
const receipt = validReceipt()
receiptInsert.run(receipt)
for (const [label, overrides] of [
  ['receipt id', { id: 'not-a-uuid' }],
  ['receipt actor', { actor_id: 0 }],
  ['receipt return', { return_id: 0 }],
  ['receipt sale', { sale_id: 0 }],
  ['receipt kind', { mutation_kind: 'create' }],
  ['receipt request blank', { request_id: '   ' }],
  ['receipt request long', { request_id: 'r'.repeat(121) }],
  ['receipt digest', { request_digest: 'G'.repeat(64) }],
  ['receipt request array', { request_json: '[]' }],
  ['receipt response array', { response_json: '[]' }],
  ['receipt response id', { response_json: '{"id":"1","updated_at":"2026-09-08T00:00:00.000Z"}' }],
  ['receipt response stamp', { response_json: '{"id":1,"updated_at":1}' }],
  ['receipt response extra', { response_json: '{"id":1,"updated_at":"2026-09-08T00:00:00.000Z","private":true}' }],
]) assert.throws(() => receiptInsert.run(validReceipt(overrides)), /constraint|malformed JSON/i, label)

const oversizedRequest = JSON.stringify({ note: 'ក'.repeat(44000) })
assert(Buffer.byteLength(oversizedRequest, 'utf8') > 131072 && oversizedRequest.length < 131072)
assert.throws(() => receiptInsert.run(validReceipt({ request_json: oversizedRequest })), /constraint/i)
const oversizedResponse = JSON.stringify({ id: 1, updated_at: 'ក'.repeat(22000) })
assert(Buffer.byteLength(oversizedResponse, 'utf8') > 65536 && oversizedResponse.length < 65536)
assert.throws(() => receiptInsert.run(validReceipt({ response_json: oversizedResponse })), /constraint/i)

const sharedReceiptRequest = `shared-${crypto.randomUUID()}`
receiptInsert.run(validReceipt({ request_id: sharedReceiptRequest }))
assert.throws(() => receiptInsert.run(validReceipt({ request_id: sharedReceiptRequest })), /unique/i)
receiptInsert.run(validReceipt({ actor_id: 2, request_id: sharedReceiptRequest }))

assert.throws(() => db.prepare('UPDATE return_mutation_receipts SET occurred_at=? WHERE id=?')
  .run('2026-09-09T00:00:00.000Z', receipt.id), /immutable/i)
assert.throws(() => db.prepare('DELETE FROM return_mutation_receipts WHERE id=?').run(receipt.id), /immutable/i)
seedMarker(db, "maintenance", () => db.prepare("INSERT INTO system_flags(key,value) VALUES('maintenance','{\"mode\":\"backup\"}') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run())
assert.throws(() => db.prepare('DELETE FROM return_mutation_receipts WHERE id=?').run(receipt.id), /immutable/i)
seedMarker(db, "maintenance", () => db.prepare("UPDATE system_flags SET value='{\"mode\":\"restore\"}' WHERE key='maintenance'").run())
db.prepare('DELETE FROM return_mutation_receipts WHERE id=?').run(receipt.id)

const resetReceipt = validReceipt()
receiptInsert.run(resetReceipt)
db.prepare("DELETE FROM system_flags WHERE key='maintenance'").run()
seedMarker(db, "sale_record_events_reset_guard", () => db.prepare("INSERT INTO system_flags(key,value) VALUES('sale_record_events_reset_guard','{\"mode\":\"reset\",\"token\":\"\"}') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run())
assert.throws(() => db.prepare('DELETE FROM return_mutation_receipts WHERE id=?').run(resetReceipt.id), /immutable/i)
seedMarker(db, "sale_record_events_reset_guard", () => db.prepare("UPDATE system_flags SET value='{\"mode\":\"reset\",\"token\":\"receipt-reset\"}' WHERE key='sale_record_events_reset_guard'").run())
db.prepare('DELETE FROM return_mutation_receipts WHERE id=?').run(resetReceipt.id)
db.prepare("DELETE FROM system_flags WHERE key='sale_record_events_reset_guard'").run()
assert.throws(() => db.prepare('DELETE FROM returns WHERE id=1').run(), /foreign key/i)
assert.throws(() => db.prepare('DELETE FROM sales WHERE id=1').run(), /foreign key/i)

const backupSource = fs.readFileSync(path.join(__dirname, '../src/lib/backup.ts'), 'utf8')
const coreSource = fs.readFileSync(path.join(__dirname, '../src/lib/coreDataInvariants.ts'), 'utf8')
const systemSource = fs.readFileSync(path.join(__dirname, '../src/routes/system.ts'), 'utf8')
assert.match(backupSource, /BACKUP_TABLES = \[[\s\S]*?'sales'[\s\S]*?'sale_record_events'/)
assert.match(backupSource, /BACKUP_TABLES = \[[\s\S]*?'returns'[\s\S]*?'return_mutation_receipts'[\s\S]*?'return_items'/)
assert.match(backupSource, /SALE_REPLAY_RESTORE_BUNDLE = \[[\s\S]*?'return_mutation_receipts'[\s\S]*?'sale_record_events'/)
assert.match(backupSource, /createSectionBackup[\s\S]*?BACKUP_TABLES\.filter/)
assert.match(coreSource, /FACTORY_RESET_TABLES = \[[\s\S]*?'sale_record_events'[\s\S]*?'return_mutation_receipts'[\s\S]*?'sales'/)
assert.match(systemSource, /tablesToClear\.unshift\(\.\.\.RESET_LOCKED_SALE_TABLES, 'sale_record_events', 'return_mutation_receipts'/)
assert.match(coreSource, /SALES_RESET_TABLES = \[[^\]]*?'sale_record_events',[^\]]*?'return_mutation_receipts',[^\]]*?'returns',[^\]]*?'sales',/)
assert.match(systemSource, /const tables = await presentResetTables\(db, mode === 'all' \? \[\.\.\.SALES_RESET_TABLES, \.\.\.FULL_RESET_EXTRA_TABLES\] : SALES_RESET_TABLES\)[\s\S]*?resetDeleteStatements\(tables\)/)
// The factory list passes through presentResetTables (a migration-gated table
// such as 0193's is skipped only while absent) and stays inside the guard.
assert.match(systemSource, /await runReset\(db, resetDeleteStatements\(await presentResetTables\(db, FACTORY_RESET_TABLES\)\), user, seen\.still\)/)
assert.match(systemSource, /executeStockTransaction\(db, guardSaleRecordReset\(\[\.\.\.statements, mark\], actor, seen, token\), 'retry'\)/)

db.close()
console.log('PASS 0140 event/return receipt schema, byte bounds, identity, immutability, restore/reset guards, FK order, and lifecycle coverage')
