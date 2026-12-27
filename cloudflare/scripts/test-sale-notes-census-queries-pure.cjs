'use strict'
// Two count queries on the full schema. ops/queries/sale-notes-census-20261227.sql: every sale whose note a status change emptied stands in exactly one place, the first that
// can give the earlier note back; sales with a note, or that never had one written, are not counted; broken stored JSON does not stop it; it gives counts and never a text.
// ops/queries/sale-contact-details-census-20261227.sql: the sales older than a change of their customer's phone or address, and the sales a merge moved.
// Run (from cloudflare/): node scripts/test-sale-notes-census-queries-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.resolve(__dirname, '../..')

;(async () => {
  const guard = await import(pathToFileURL(path.join(root, 'ops/scripts/ops-sql-guard.mjs')))
  const { db } = openDb(loadAll())
  const run = (text, ...values) => db.prepare(text).run(...values)
  const query = (name) => () => { const rows = db.prepare(guard.loadQuery(name).sql).all(); assert.equal(rows.length, 1); return { ...rows[0] } }
  const count = query('sale-notes-census-20261227')
  const details = query('sale-contact-details-census-20261227')
  for (const ask of [count, details]) assert.ok(Object.values(ask()).every((value) => value === 0), 'an empty shop answers with zeros')

  let id = 500
  const sale = (notes, { request = null, exchange = null, created = '2026-10-01 03:00:00' } = {}) => {
    id += 1
    run(`INSERT INTO sales(id,receipt_number,sale_status,total_usd,notes,client_request_id,source_return_id,created_at) VALUES(?,?,'completed',5,?,?,?,?)`, id, `S-${id}`, notes, request, exchange, created)
    return id
  }
  const event = (saleId, changes = [{ field: 'sale_status', before: { state: 'known_value', value: 'completed' }, after: { state: 'known_value', value: 'awaiting_payment' } }]) => run(
    `INSERT INTO sale_record_events(id,sale_id,source_kind,source_id,generation,kind,via,occurred_at,changes_json) VALUES(?,?,'sale_status',?,0,'status_changed','apply','2026-10-02T03:00:00.000Z',?)`,
    randomUUID(), saleId, randomUUID(), JSON.stringify(changes))
  const note = (before, after) => [{ field: 'notes', before: before ? { state: 'known_value', value: before } : { state: 'known_none' }, after: after ? { state: 'known_value', value: after } : { state: 'known_none' } }]
  const group = (members) => run("INSERT INTO undo_snapshots(kind,payload_json) VALUES('sale.status.bulk',?)", typeof members === 'string' ? members : JSON.stringify({ version: 1, members }))

  // Not counted: a note that stands, and a sale nobody ever wrote a note on.
  const kept = sale('SECRET kept')
  event(kept, note('SECRET older', 'SECRET kept'))
  sale(null)

  const grouped = sale('')
  group([{ id: grouped, before: { notes: 'SECRET group' }, after: { notes: '' } }, { id: kept, before: { notes: 'SECRET other' }, after: { notes: '' } }])
  const typedInGroup = sale('')
  group([{ id: typedInGroup, before: { notes: null }, after: { notes: 'SECRET typed' } }])
  group('not json')

  event(sale(''), note('SECRET history', null))
  const twoSteps = sale('Undo sale status update')
  event(twoSteps, note(null, 'SECRET first'))
  event(twoSteps, note('Redo sale status update', 'Undo sale status update'))

  run("INSERT INTO returns(id,return_number,total_refund_usd) VALUES(71,'RET-71',0)")
  sale('', { exchange: 71 })
  sale('', { request: 'stock-import-sale:job-1:abc' })
  sale('', { request: 'sales-import:job-2:14' })

  event(sale(''))
  sale('')
  const twice = sale('')
  event(twice)
  event(twice)
  sale('', { created: '2026-08-30 03:00:00' })
  const machine = sale('Redo sale status update', { created: '2026-08-30 03:00:00' })
  group([{ id: machine, before: { notes: 'Undo sale status update' }, after: { notes: 'Redo sale status update' } }])

  const counted = count()
  assert.deepEqual(counted, {
    sales_checked: 12, note_empty_now: 10, note_is_machine_text_now: 2, from_group_change: 2, from_sale_history: 2, from_repair_copy: 0,
    exchange_text: 1, stock_sheet_text: 1, sales_file: 1, nothing_was_lost: 2, not_known: 3,
  })
  const places = ['from_group_change', 'from_sale_history', 'from_repair_copy', 'exchange_text', 'stock_sheet_text', 'sales_file', 'nothing_was_lost', 'not_known']
  assert.equal(places.reduce((sum, place) => sum + counted[place], 0), counted.sales_checked, 'every sale stands in one place')
  assert.ok(!JSON.stringify(counted).includes('SECRET'), 'counts only')
  console.log('PASS the census puts every emptied note in the one place that can give it back')

  run("INSERT INTO customers(id,name) VALUES(1,'A'),(2,'B')")
  const of = (saleId, customer, created) => run('UPDATE sales SET customer_id=?, created_at=? WHERE id=?', customer, created, saleId)
  of(501, 1, '2026-10-01 03:00:00')
  of(502, 1, '2026-10-20 03:00:00')
  of(503, 2, '2026-10-01 03:00:00')
  const history = (action, entityId, before, extra = '{}') => run(`INSERT INTO audit_logs(action,entity,entity_id,details,old_value,created_at) VALUES(?,'customer',?,?,?,'2026-10-10 03:00:00')`, action, entityId, extra, before)
  history('update', '1.0', '{"phone":"SECRET"}')
  history('update', '1', '{"address":null}')
  history('update', '2', '{"phone":"SECRET"}', '{"source":"sale"}')
  history('update', '2', '{"notes":"SECRET"}')
  history('merge', '2', '{"moved":{"sales":[[7,3],[8,3]]}}')
  assert.deepEqual(details(), { edits_in_history: 2, customers_edited: 1, sales_older_than_an_edit: 1, merges: 1, sales_moved_by_a_merge: 2 })
  console.log('PASS the sales older than a change of phone or address, and the sales a merge moved, are counted')

  run("UPDATE sales SET notes=NULL WHERE notes=''")
  const changed = (created, updated, ...details) => {
    const saleId = sale('', { created })
    run('UPDATE sales SET updated_at=? WHERE id=?', updated, saleId)
    for (const [action, entityId, extra] of details) run("INSERT INTO audit_logs(action,entity,entity_id,details) VALUES(?,'sale',?,?)", action, `${saleId}${entityId}`, extra)
    return saleId
  }
  const recent = db.prepare("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day') AS at").get().at
  event(changed('2026-10-01 03:00:00', '2026-11-02T03:00:00.000Z', ['update', '.0', '{"newStatus":"completed"}'], ['update', '', '{"note":"SECRET"}'], ['update', '', 'not json']))
  changed('2026-08-30 03:00:00', '2026-08-30T03:00:30.000Z')
  const paid = changed('2026-10-01 04:00:00', recent, ['update', '', '{"newStatus":"awaiting_payment"}'], ['update', '', '{"newStatus":"completed"}'], ['sale_settlement', '', '{}'])
  run("INSERT INTO sale_bulk_operations(id,actor_id,request_id,request_json,receipt_json) VALUES('op',1,'r','{}','{}')")
  run("INSERT INTO sale_bulk_members(operation_id,sale_id,revision,movement_fingerprint) VALUES('op',?,1,'x')", paid)
  const rows = db.prepare(guard.loadQuery('sale-notes-changes-census-20261228').sql).all().map((row) => Object.values(row))
  assert.deepEqual(rows, [
    ['2026-08', '2026-08', 1, 0, 0, 0, 1, 0, 1],
    ['2026-10', '2026-11', 0, 1, 0, 0, 0, 0, 1],
    ['2026-10', recent.slice(0, 7), 0, 1, 1, 1, 0, 1, 1],
  ])
  console.log('PASS the known changes of the sales with an emptied note are counted by month')
})().catch((error) => { console.error(error); process.exitCode = 1 })
