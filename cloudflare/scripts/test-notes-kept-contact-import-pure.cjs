'use strict'
// A contact file import that changes a customer, supplier or driver leaves the old note, phone and address in that contact's own history, with who, when and the new
// text, like an edit by hand does. It used to change them without any history row. Upload, check, approve and apply through the Worker's own routes, full schema,
// no network (harness/exact-world.cjs).
// Run: node scripts/test-notes-kept-contact-import-pure.cjs
const { createExactShop, assert } = require('./harness/exact-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createExactShop({ accounts: { keeper: { permissions: { contacts: true, audit_log: true } } } })
  const { world } = shop
  const ok = (answer, at) => { assert.ok(answer.status >= 200 && answer.status < 300, `${at}: ${answer.status} ${answer.text.slice(0, 400)}`); return answer.json }
  const call = async (method, url, body, options) => ok(await shop.call(method, url, body, options), `${method} ${url}`)
  const records = async (entity, id) => (await call('GET', `/api/system/audit-logs?entity=${entity}&entityId=${id}&page=1&pageSize=100`)).items
  const importFile = async (type, policy, csv, as = 'keeper', yes = {}) => {
    const { job } = await call('POST', '/api/import-jobs', { type, policy }, { as })
    const form = new FormData()
    form.append('file', new File([csv], `${type}.csv`, { type: 'text/csv' }))
    ok(await world.send('POST', `/api/import-jobs/${job.id}/csv`, undefined, { as, form }), 'upload')
    await call('POST', `/api/import-jobs/${job.id}/start`, {}, { as })
    const checked = (await call('GET', `/api/import-jobs/${job.id}`, undefined, { as })).job
    assert.equal(checked.status, 'awaiting_review', JSON.stringify(checked).slice(0, 400))
    // The yes to emptied values names the list the person read.
    const { emptied } = yes.empty_cells ? await call('GET', `/api/import-jobs/${job.id}/review?page=1`, undefined, { as }) : {}
    await call('POST', `/api/import-jobs/${job.id}/approve`, { ...yes, ...(emptied ? { empty_list: emptied.list } : {}) }, { as })
    const done = (await call('GET', `/api/import-jobs/${job.id}`, undefined, { as })).job
    assert.match(String(done.status), /^completed/, JSON.stringify(done).slice(0, 600))
    return job.id
  }

  const KINDS = [
    { type: 'customers', entity: 'customer' },
    { type: 'suppliers', entity: 'supplier' },
    { type: 'delivery_contacts', entity: 'delivery_contact' },
  ]
  for (const { type, entity } of KINDS) await world.run(async () => {
    await importFile(type, {}, 'name,phone,notes\nDara,012 555 777,Pays on Friday\nSok,012 555 888,Ring twice\nSame,012 555 999,Unchanged\n')
    const [dara, sok, same] = ['Dara', 'Sok', 'Same'].map((name) => world.row(`SELECT id,notes FROM ${type} WHERE name=?`, name))
    assert.deepEqual([dara.notes, sok.notes, same.notes], ['Pays on Friday', 'Ring twice', 'Unchanged'])
    const before = Number(world.row('SELECT MAX(id) AS id FROM audit_logs').id)
    const jobId = await importFile(type, { conflictMode: 'overwrite' }, 'name,phone,notes\nDara,012 555 777,Pays on Monday\nSok,012 555 888,\nSame,012 555 999,Unchanged\nNew One,012 555 111,First words\n')

    const edits = async (id) => (await records(entity, id)).filter((row) => row.action === 'update' && row.id > before)
    const [change, ...more] = await edits(dara.id)
    assert.ok(change, `${entity}: the import left a history row for the note it replaced`)
    assert.deepEqual(more, [], `${entity}: and only one`)
    assert.deepEqual([JSON.parse(change.old_value), JSON.parse(change.new_value)], [{ notes: 'Pays on Friday' }, { notes: 'Pays on Monday' }], `${entity}: old and new text, nothing that did not change`)
    assert.equal(change.user_name, 'keeper', `${entity}: the person who approved the file`)
    const details = JSON.parse(change.details)
    assert.deepEqual([details.source, details.importJobId, details.name], ['import', jobId, 'Dara'], `${entity}: it says that a file did it`)
    assert.equal(world.row(`SELECT notes FROM ${type} WHERE id=?`, dara.id).notes, 'Pays on Monday')

    // A cell without words is not a new note: the note stays.
    assert.equal(world.row(`SELECT notes FROM ${type} WHERE id=?`, sok.id).notes, 'Ring twice', `${entity}: an empty cell does not take the note away`)
    assert.deepEqual(await edits(same.id), [], `${entity}: a contact the file does not change gets no history row`)
    const created = world.row(`SELECT id,notes FROM ${type} WHERE name='New One'`)
    assert.equal(created.notes, 'First words')
    assert.deepEqual(await edits(created.id), [], `${entity}: a new contact replaced nothing`)
  })
  pass('an import that replaces a note, for customers, suppliers and drivers, records old and new text, who and which file')

  // Phone and address too, and a note emptied on purpose (the field rule "clear") is still in the history.
  await world.run(async () => {
    const dara = await call('POST', '/api/customers', { name: 'Dara', phone: '012 555 777', address: 'Street 5', notes: 'Pays on Friday' })
    const number = world.row('SELECT membership_number AS n FROM customers WHERE id=?', dara.id).n
    await importFile('customers', { conflictMode: 'overwrite', fieldRules: { notes: 'clear_value' } }, `name,phone,address,notes,membership_number\nDara,012 999 888,Street 9,,${number}\n`, 'keeper', { empty_cells: 'empty' })
    const row = world.row('SELECT phone,address,notes FROM customers WHERE id=?', dara.id)
    assert.match(row.phone, /999 ?888/); assert.match(row.address, /Street 9/); assert.equal(row.notes, null)
    const old = JSON.parse((await records('customer', dara.id)).find((entry) => JSON.parse(entry.details || '{}').source === 'import').old_value)
    assert.match(old.phone, /555 ?777/); assert.match(old.address, /Street 5/); assert.equal(old.notes, 'Pays on Friday')
    assert.equal('phone_normalized' in old, false, 'no lookup column in what a person reads')
  })
  pass('the old phone and address are kept as well, and a note cleared on purpose')

  // The history row and the change are one save: when the row cannot be written, the contact is not changed either.
  await world.run(async () => {
    const dara = await call('POST', '/api/customers', { name: 'Dara', phone: '012 555 777', notes: 'Pays on Friday' })
    world.exec("CREATE TRIGGER no_import_history BEFORE INSERT ON audit_logs WHEN NEW.entity='customer' AND NEW.action='update' BEGIN SELECT RAISE(ABORT,'history is closed'); END")
    await importFile('customers', { conflictMode: 'overwrite' }, 'name,phone,notes\nDara,012 555 777,Pays on Monday\n').then(() => null, () => null)
    assert.equal(world.row('SELECT notes FROM customers WHERE id=?', dara.id).notes, 'Pays on Friday', 'never a changed note without its history')
  })
  pass('a contact is never changed without its history row')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
