'use strict'
// Companion for ops/queries/contact-empty-fields-history-20261228.sql and contact-empty-fields-stamps-20261228.sql: every section
// on a fixture on the real schema, and the two forms of updated_at the second one tells apart, taken from the writers themselves.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { loadAll } = require('./harness/load_migrations.cjs')
const { openDb } = require('./harness/d1compat.cjs')

const root = path.resolve(__dirname, '../..')
const option = (values) => ({ label: 'Default', name: null, phone: null, email: null, address: null, area: null, ...values })
const list = (...options) => JSON.stringify(options.map(option))

async function main() {
  const guard = await import(pathToFileURL(path.join(root, 'ops/scripts/ops-sql-guard.mjs')).href)
  const [historyQuery, stampQuery] = ['history', 'stamps'].map((name) => guard.loadQuery(`contact-empty-fields-${name}-20261228`))
  for (const query of [historyQuery, stampQuery]) assert.ok(query.maxRowsRead > 0, 'the read budget is stated')
  // The query tells an import from every other writer by the form of updated_at.
  const engine = fs.readFileSync(path.join(root, 'cloudflare/src/lib/importEngine.ts'), 'utf8')
  assert.match(engine, /UPDATE "\$\{table\}" SET \$\{assignments\}, updated_at=@updated_at WHERE id=@id`, params: \{ \.\.\.d, id: r\.existingId, updated_at: nowIso \}/)
  assert.match(engine, /const nowIso = new Date\(\)\.toISOString\(\)/)
  assert.match(fs.readFileSync(path.join(root, 'cloudflare/src/routes/contacts.ts'), 'utf8'), /updated_at = CURRENT_TIMESTAMP\s+WHERE id = @id/)

  const db = openDb(loadAll())
  const run = (sql, params = {}) => db.prepare(sql).run(params)
  const census = async (query = historyQuery) => (await db.prepare(query.sql).all({}))
    .map((row) => [row.section, row.month, row.kind, row.field, row.contacts, row.in_groups, row.largest_group].join(' | '))
  run('DELETE FROM audit_logs')
  run('DELETE FROM customers'); run('DELETE FROM suppliers'); run('DELETE FROM delivery_contacts')
  assert.deepEqual(await census(), ['reach |  | customer, supplier, delivery_contact | all | 0 | 0 | 0'], 'nothing yet')
  assert.deepEqual(await census(stampQuery), [])

  const change = (entity, id, at, before, after, person = 1) => run(`INSERT INTO audit_logs(user_id, action, entity, entity_id, old_value, new_value, created_at) VALUES(@person,'update',@entity,@id,@before,@after,@at)`,
    { person, entity, id: String(id), at, before: JSON.stringify(before), after: JSON.stringify(after) })
  // Three customers by one person within ten minutes, one by another person, one gained a value, one moved to a new address.
  for (const id of [1, 2, 3]) change('customer', id, `2026-11-03 02:1${id}:00`, { address: list({ phone: '1', address: 'Street 1' }), email: 'a@example.test' }, { address: list({ phone: '1' }), email: '' })
  change('customer', 4, '2026-11-03 02:12:00', { address: 'Street 4' }, { address: null }, 2)
  change('customer', 5, '2026-11-03 02:12:00', { address: null, gender: null }, { address: 'Street 5', gender: 'female' })
  change('customer', 6, '2026-11-03 02:12:00', { address: 'Street 6' }, { address: list({ address: 'Street 7' }) })
  change('supplier', 1, '2026-12-01 03:00:00', { address: list({ address: 'A' }, { label: 'Second', address: 'B' }), company: 'One' }, { address: list({ address: 'A' }), company: null })
  change('delivery_contact', 1, '2026-12-01 03:00:00', { address: list({ area: 'North' }), area: 'North' }, { address: list({ phone: '1' }), area: null })
  const history = [
    'history | 2026-11 | customer | address | 4 | 3 | 3', 'history | 2026-11 | customer | email | 3 | 3 | 3',
    'history | 2026-12 | delivery_contact | address | 1 | 0 | 1', 'history | 2026-12 | delivery_contact | area | 1 | 0 | 1',
    'history | 2026-12 | supplier | company | 1 | 0 | 1', 'history | 2026-12 | supplier | extra_option | 1 | 0 | 1',
  ]
  const reach = 'reach | 2026-11 | customer, supplier, delivery_contact | all | 8 | 0 | 0'
  assert.deepEqual(await census(), [...history, reach])

  const customer = (id, created, updated, address, phone = '012') => run('INSERT INTO customers(id, name, phone, address, created_at, updated_at) VALUES(@id, @name, @phone, @address, @created, @updated)', { id, name: `C${id}`, phone: `${phone}${id}`, address, created, updated })
  const HAND = '2026-01-05 04:00:00', FILE = '2026-10-07T04:05:06.007Z'
  for (const id of [11, 12, 13]) customer(id, HAND, FILE, list({ phone: '1' }))
  customer(14, HAND, FILE, list({ phone: '1', address: 'Kept' }))
  customer(15, HAND, '2026-10-08 01:00:00', null) // changed by hand since: no longer readable
  customer(16, FILE, FILE, null) // made by the file itself: nothing was there before
  customer(17, '2020-02-03T00:00:00.000Z', FILE, null)
  run('INSERT INTO suppliers(id, name, address, company, created_at, updated_at) VALUES(21, \'S\', \'Street\', NULL, @HAND, @FILE)', { HAND, FILE })
  run('INSERT INTO delivery_contacts(id, name, phone, area, address, created_at, updated_at) VALUES(31, \'D\', \'9\', NULL, @address, @HAND, @FILE)', { HAND, FILE, address: list({ phone: '9' }) })
  const sale = (id, customerId, created, address, courier = null, courierAddress = null) => run(`INSERT INTO sales(id, receipt_number, customer_id, customer_address, delivery_contact_id, delivery_contact_address, created_at)
    VALUES(@id, @number, @customerId, @address, @courier, @courierAddress, @created)`, { id, number: `R-${id}`, customerId, address, courier, courierAddress, created })
  sale(901, 11, '2026-09-01 01:00:00', 'Street 11')
  sale(902, 12, '2026-11-01 01:00:00', 'Street 12') // after the change: no hint
  sale(903, 13, '2026-09-01 01:00:00', '[]')
  sale(904, 14, '2026-09-01 01:00:00', 'Kept')
  sale(905, null, '2026-09-01 01:00:00', null, 31, list({ area: 'North' }))
  run(`INSERT INTO audit_logs(user_id, action, entity, entity_id, details, created_at) VALUES(1,'import_job_approve','import_job','x','{"jobType":"customers"}','2026-10-07 04:05:00'), (1,'import_job_approve','import_job','y','{"jobType":"products"}','2026-10-07 04:05:00')`)
  assert.deepEqual(await census(), [...history, 'imports | 2026-10 | customers | all | 1 | 0 | 0', reach])
  assert.deepEqual(await census(stampQuery), [
    'import_stamp | 2026-10 | customer | address | 3 | 3 | 5', 'import_stamp | 2026-10 | customer | all | 4 | 4 | 5',
    'import_stamp | 2026-10 | customer | email | 4 | 4 | 5', 'import_stamp | 2026-10 | customer | gender | 4 | 4 | 5',
    'import_stamp | 2026-10 | delivery_contact | address | 1 | 0 | 1', 'import_stamp | 2026-10 | delivery_contact | all | 1 | 0 | 1',
    'import_stamp | 2026-10 | delivery_contact | area | 1 | 0 | 1', 'import_stamp | 2026-10 | delivery_contact | gender | 1 | 0 | 1',
    'import_stamp | 2026-10 | supplier | all | 1 | 0 | 1', 'import_stamp | 2026-10 | supplier | company | 1 | 0 | 1', 'import_stamp | 2026-10 | supplier | contact_person | 1 | 0 | 1',
    'import_stamp | 2026-10 | supplier | email | 1 | 0 | 1', 'import_stamp | 2026-10 | supplier | gender | 1 | 0 | 1', 'import_stamp | 2026-10 | supplier | phone | 1 | 0 | 1',
    'import_stamp_2 | 2026-10 | customer | address | 1 | 1 | 5', 'import_stamp_2 | 2026-10 | customer | all | 1 | 1 | 5',
    'import_stamp_2 | 2026-10 | customer | email | 1 | 1 | 5', 'import_stamp_2 | 2026-10 | customer | gender | 1 | 1 | 5',
    'sale_address | 2026-10 | customer | address | 1 | 1 | 5', 'sale_address | 2026-10 | delivery_contact | address | 1 | 0 | 1',
  ])
  // Where the creation date of the second group comes from: typed in the file, or the moment of an earlier import.
  customer(18, '2026-09-01T08:09:10.011Z', FILE, null)
  const dates = guard.loadQuery('contact-import-dates-20261228')
  assert.deepEqual((await db.prepare(dates.sql).all({})).map((row) => ({ ...row })), [
    { kind: 'customer', written_at: FILE, contacts: 2, created_from_file: 1, created_by_import: 1, creation_moments: 2, first_created: '2020-02-03T00:00:00.000Z', last_created: '2026-09-01T08:09:10.011Z', notes_kept: 0 },
  ])
  console.log('PASS contact empty fields census query')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
