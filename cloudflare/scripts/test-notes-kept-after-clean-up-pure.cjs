'use strict'
// Owner, 27 Dec 2026: a note or a reason that is replaced stays readable in past records. The clean-up of old history rows must not take it away: a contact's old note,
// phone and address, a removed contact, a rejection and its reason are still in the record's own history long after the retention period. Ordinary old rows still go.
// Whole Worker, full schema, no network (harness/exact-world.cjs).
// Run: node scripts/test-notes-kept-after-clean-up-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const { createExactShop, assert } = require('./harness/exact-shop.cjs')
const { ROWS } = require('./harness/audit_retention_classes.cjs')
const { ADMIN_PASSWORD } = require('./harness/exact-world.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createExactShop()
  const { world } = shop
  const ok = (answer, at) => { assert.ok(answer.status >= 200 && answer.status < 300, `${at}: ${answer.status} ${answer.text.slice(0, 300)}`); return answer.json }
  const call = async (method, url, body, at = `${method} ${url}`) => ok(await shop.call(method, url, body), at)
  /** What the Records window of one record reads (frontend/src/api/auditLogTransport.ts getEntityAuditRecords). */
  const records = async (entity, id) => (await call('GET', `/api/system/audit-logs?entity=${entity}&entityId=${id}&page=1&pageSize=100`)).items
  const cleanUp = async () => {
    world.exec("UPDATE audit_logs SET created_at='2026-01-05 03:00:00'")
    return call('DELETE', '/api/system/audit-logs/retention?olderThanDays=21', { confirm: true, currentPassword: ADMIN_PASSWORD }, 'clean-up')
  }
  const oldValues = (rows) => rows.map((row) => (row.old_value ? JSON.parse(row.old_value) : {}))

  for (const [entity, path] of [['customer', '/api/customers'], ['supplier', '/api/suppliers'], ['delivery_contact', '/api/delivery-contacts']]) await world.run(async () => {
    const contact = await call('POST', path, { name: 'Dara Shop', phone: '012 555 777', notes: 'Pays on Friday', address: 'Street 5' })
    await call('PUT', `${path}/${contact.id}`, { name: 'Dara Shop', notes: 'Pays on Monday' })
    await call('PUT', `${path}/${contact.id}`, { name: 'Dara Shop', phone: '012 999 888', address: 'Street 9' })
    await cleanUp()
    const kept = oldValues(await records(entity, contact.id))
    assert.ok(kept.some((old) => old.notes === 'Pays on Friday'), `${entity}: the replaced note is still in its records: ${JSON.stringify(kept)}`)
    assert.ok(kept.some((old) => /555 ?777/.test(String(old.phone))), `${entity}: so is the old phone`)
    assert.ok(kept.some((old) => String(old.address).includes('Street 5')), `${entity}: and the old address`)
    const edit = (await records(entity, contact.id)).find((row) => row.old_value && JSON.parse(row.old_value).notes)
    assert.equal(edit.user_name, 'admin', `${entity}: with the person who changed it`)
    assert.equal(JSON.parse(edit.new_value).notes, 'Pays on Monday', `${entity}: and the new text`)

    await call('DELETE', `${path}/${contact.id}`)
    await cleanUp()
    assert.ok(oldValues(await records(entity, contact.id)).some((old) => old.notes === 'Pays on Monday' && old.name === 'Dara Shop'), `${entity}: a removed contact is still in its records, note included`)
  })
  pass('the old note, phone and address of a customer, supplier or driver outlive the clean-up, also after the contact is removed')

  // Rows of the other places that hold a person's words, and controls that must still go.
  await world.run(async () => {
    const add = (action, entity, id, details, oldValue = null) => world.raw.prepare('INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,old_value,new_value) VALUES(1,?,?,?,?,?,?,?,?,NULL)')
      .run('admin', action, entity, id, JSON.stringify(details), entity, id, oldValue && JSON.stringify(oldValue))
    world.exec('DELETE FROM audit_logs')
    add('reject', 'pending_action', '1', { section: 'products', reject_reason: 'Wrong price' })
    add('resubmit', 'pending_action', '1', { section: 'products' })
    add('review', 'portal_submission', '2', { status: 'rejected' }, { review_note: 'Photo is not of our shop' })
    add('update', 'branch', '1', { name: 'Shop' }, { notes: 'Gate code changed' })
    add('delete', 'product', '101', { reason: 'Out of date' })
    add('rename', 'supplier_cascade', '3', { from: 'Old Co', to: 'New Co' })
    const kept = world.row('SELECT COUNT(*) AS n FROM audit_logs').n
    add('update', 'settings', null, { keys: ['tax_rate'] })
    add('login', 'user', '1', {})
    add('create', 'customer', '7', { name: 'A' })
    add('wire_images', 'product', '101', {})
    const answer = await cleanUp()
    const left = world.rows("SELECT entity,action FROM audit_logs WHERE entity<>'audit_log' ORDER BY id").map((row) => `${row.entity}/${row.action}`)
    assert.deepEqual(left, ['pending_action/reject', 'pending_action/resubmit', 'portal_submission/review', 'branch/update', 'product/delete', 'supplier_cascade/rename'])
    assert.deepEqual([kept, answer.deleted], [6, 4], 'and exactly the four ordinary rows went')
  })
  pass('a rejection, a photo review, a branch edit and a removed product keep their words; sign-ins and settings rows still expire')

  // The query that counts the kept rows on a live shop (ops/queries/postflight-audit-kept-class.sql) says the same as the clean-up, for every row the Worker writes.
  await world.run(async () => {
    world.exec('DELETE FROM audit_logs')
    const insert = world.raw.prepare("INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,created_at) VALUES(1,'admin',?,?,'1',?,?,'2026-01-05 03:00:00')")
    const query = fs.readFileSync(path.join(__dirname, '../../ops/queries/postflight-audit-kept-class.sql'), 'utf8')
    const wrong = []
    for (const [entity, action, kept, details] of ROWS) {
      insert.run(action, entity, details ?? '{}', entity)
      const [{ class: kind }] = world.rows(query)
      if ((kind !== 'follows_retention') !== kept) wrong.push(`${entity}/${action} ${details ?? ''} is ${kind}, the clean-up ${kept ? 'keeps' : 'deletes'} it`)
      world.exec('DELETE FROM audit_logs')
    }
    assert.deepEqual(wrong, [], 'the query and the clean-up differ')
    for (const [entity, action, , details] of ROWS) insert.run(action, entity, details ?? '{}', entity)
    const goes = ROWS.filter(([, , kept]) => !kept).length
    const counted = Object.fromEntries(world.rows(query).map((row) => [row.class, row.rows_older_than_21d]))
    assert.equal(counted.follows_retention, goes)
    assert.ok(counted.kept_words > 10, 'the rows kept for their words have their own count')
    const answer = await call('DELETE', '/api/system/audit-logs/retention?olderThanDays=21', { confirm: true, currentPassword: ADMIN_PASSWORD }, 'clean-up')
    assert.equal(answer.deleted, goes)
  })
  pass('the counting query and the clean-up agree on every kind of history row')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
