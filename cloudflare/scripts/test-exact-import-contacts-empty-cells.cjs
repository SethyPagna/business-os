'use strict'
// Contact files on the exact shop: "Overwrite" takes the file as it stands, so an empty cell empties the saved value. Before that
// the person reads how many saved values it would empty and says whether they stay; without a word they stay.
// (A column that is not in the file: test-exact-import-contacts-columns.cjs.)
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const HOME = { customers: 'address', suppliers: 'address', delivery_contacts: 'area' }
const options = (type, street) => JSON.stringify([
  { label: 'Default', name: null, phone: '012 700 001', email: type === 'delivery_contacts' ? null : 'mina@example.test', address: null, area: null, [HOME[type]]: street },
  { label: 'Office', name: 'Rith', phone: '012 700 002', email: null, address: null, area: null, [HOME[type]]: 'Office street 2' },
])
const SAVED = {
  customers: { email: 'mina@example.test', gender: 'female', notes: 'Old note' },
  suppliers: { email: 'mina@example.test', gender: 'female', notes: 'Old note', company: 'Old Trade', contact_person: 'Sok' },
  delivery_contacts: { area: 'Old street 1', gender: 'female', notes: 'Old note' },
}
const ID = 9001
function save(w, type, id = ID, name = 'Mina Kept', phone = '012 700 001') {
  const row = { name, phone, ...SAVED[type], address: options(type, 'Old street 1').replace('012 700 001', phone).replace('012 700 002', `012 800 ${phone.slice(-3)}`), created_at: '2026-01-05 04:00:00', updated_at: '2026-01-05 04:00:00', ...(type === 'customers' ? { phone_normalized: phone.replace(/\D/g, '') } : {}) }
  w.exec(`INSERT INTO ${type}(id, ${Object.keys(row).join(',')}) VALUES(${id}, ${Object.values(row).map((value) => `'${value}'`).join(',')})`)
}
const contact = (w, type, id = ID) => ({ ...w.row(`SELECT * FROM ${type} WHERE id=?`, id) })
const OVERWRITE = { source: 'contacts_modal', conflictMode: 'overwrite', fieldRules: {} }
const file = (type, rows, policy = OVERWRITE) => ({ type, policy, csv: `${Object.keys(rows[0]).join(',')}\n${rows.map((row) => Object.values(row).map((value) => `"${value}"`).join(',')).join('\n')}\n` })
// The row says the phone and a new gender; every other column is there and empty.
const row = (type) => ({ name: 'Mina Kept', phone: '012 700 001', gender: 'male', notes: '', ...(type === 'delivery_contacts' ? { area: '' } : { email: '', address: '' }), ...(type === 'suppliers' ? { company: '', contact_person: '' } : {}) })
const EMPTIES = { customers: ['email', 'address'], suppliers: ['email', 'company', 'contact_person', 'address'], delivery_contacts: ['area'] }
const reviewOf = async (s, id) => (await s.call('GET', `/api/import-jobs/${id}/review?warningKind=name_match&page=1`)).json
/** An answer about the list that is shown now, as the window sends it. */
const say = async (s, id, answer = 'empty') => ({ empty_cells: answer, empty_list: (await reviewOf(s, id)).emptied?.list })
const figure = (values, contacts) => `This file would empty ${values} saved ${values === 1 ? 'value' : 'values'} of ${contacts} ${contacts === 1 ? 'contact' : 'contacts'}. Nothing was changed.`
const asks = (answer, values, contacts, label) => {
  assert.deepEqual([answer.status, answer.json.code, answer.json.params], [409, 'import_contacts_emptied', { values, contacts }], `${label}: ${JSON.stringify(answer.json)}`)
  assert.ok(answer.json.error.startsWith(figure(values, contacts)), answer.json.error)
}

const cases = {}
for (const type of Object.keys(SAVED)) {
  const count = EMPTIES[type].length
  cases[`${type}: the saved values an empty cell would empty are counted and named, and nothing is written without a word`] = async (s, w) => {
    save(w, type)
    const before = contact(w, type)
    const id = await s.imports.prepare(file(type, [row(type)]))
    assert.equal(JSON.parse(s.imports.jobRow(id).summary_json).emptied_values, count, 'the page knows from the job that there is something to ask')
    const { emptied } = await reviewOf(s, id)
    assert.deepEqual([emptied.values, emptied.contacts, emptied.rows.map((line) => [line.row, line.name, [...line.fields].sort()])], [count, 1, [[2, 'Mina Kept', [...EMPTIES[type]].sort()]]])
    asks(await s.imports.approve(id), count, 1, 'an older page or a script')
    assert.deepEqual(contact(w, type), before)
    asks(await s.imports.approve(id, { empty_cells: 'empty' }), count, 1, 'a yes to no list')
    asks(await s.imports.approve(id, { empty_cells: 'empty', empty_list: 'another list' }), count, 1, 'a yes to another list')
    assert.equal(s.imports.jobRow(id).status, 'awaiting_review')
  }
  cases[`${type}: "Keep saved values" writes what the file says and empties nothing`] = async (s, w) => {
    save(w, type)
    const before = contact(w, type)
    const id = await s.imports.prepare(file(type, [row(type)]))
    // The window saves the answer first; its Confirm sends nothing about it.
    assert.equal((await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: {}, ...await say(s, id, 'keep') })).status, 200)
    assert.equal((await reviewOf(s, id)).emptied.answer, 'keep')
    assert.equal((await s.imports.approve(id)).status, 200)
    const after = contact(w, type)
    assert.deepEqual({ ...after, updated_at: 0 }, { ...before, gender: 'male', updated_at: 0 })
  }
  cases[`${type}: "Empty them" empties exactly the counted values, and the history keeps them`] = async (s, w) => {
    save(w, type)
    const before = contact(w, type)
    const id = await s.imports.prepare(file(type, [row(type)]))
    assert.equal((await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: {}, ...await say(s, id) })).status, 200)
    assert.equal((await s.imports.approve(id)).status, 200)
    const after = contact(w, type)
    const [own, office] = JSON.parse(after.address)
    for (const field of EMPTIES[type].filter((name) => name !== 'address')) assert.equal(after[field], null, field)
    assert.deepEqual([own[HOME[type]], own.phone, office[HOME[type]], after.notes, after.gender, after.phone], [null, '012 700 001', 'Office street 2', 'Old note', 'male', '012 700 001'])
    const old = JSON.parse(w.row("SELECT old_value FROM audit_logs WHERE action='update' AND entity_id=? ORDER BY id DESC LIMIT 1", String(ID)).old_value)
    for (const field of EMPTIES[type]) assert.equal(old[field], before[field], `the history has the old ${field}`)
  }
}
cases['nothing to ask: columns that are not there, cells that are empty on both sides, "Merge into empty fields", a new contact'] = async (s, w) => {
  save(w, 'customers')
  w.exec(`UPDATE customers SET email=NULL, address=NULL WHERE id=${ID}`)
  for (const [rows, policy] of [
    [[{ name: 'Mina Kept', phone: '012 700 001', gender: 'male' }], OVERWRITE], [[{ name: 'Mina Kept', phone: '012 700 001', email: '', address: '', notes: '' }], OVERWRITE],
    [[{ name: 'Mina Kept', phone: '012 700 001', gender: '' }], { conflictMode: 'merge', fieldRules: {} }], [[{ name: 'New Person', phone: '012 700 077', email: '', gender: '' }], OVERWRITE],
  ]) {
    const id = await s.imports.prepare(file('customers', rows, policy))
    assert.ok(!JSON.parse(s.imports.jobRow(id).summary_json).emptied_values, JSON.stringify(rows))
    assert.equal((await s.imports.approve(id)).status, 200, JSON.stringify(rows))
  }
}
cases['a yes counts for what was shown: not from the file itself, not for more rows, not for a value saved since'] = async (s, w) => {
  save(w, 'customers')
  save(w, 'customers', ID + 1, 'Vanna Kept', '012 700 011')
  const both = [row('customers'), { ...row('customers'), name: 'Vanna Kept', phone: '012 700 011' }]
  // A policy sent with the file is no answer to a question nobody saw.
  const id = await s.imports.prepare(file('customers', both, { ...OVERWRITE, empty_cells: { answer: 'empty', values: 99 } }))
  asks(await s.imports.approve(id), 4, 2, 'an answer inside the policy')
  // One row left out: two values are left to empty. Put back in, the yes to two does not cover four.
  const decide = (body) => s.call('PATCH', `/api/import-jobs/${id}/decisions`, body)
  await decide({ decisions: { 3: { action: 'skip' } } })
  assert.equal((await reviewOf(s, id)).emptied.values, 2)
  const one = await say(s, id)
  await decide({ decisions: { 3: { action: 'apply' } }, ...one })
  assert.equal((await reviewOf(s, id)).emptied.answer, null, 'the answer belongs to the other list')
  asks(await s.imports.approve(id), 4, 2, 'more rows than the yes')
  // The other row left out instead: as many values, but not the ones the person read.
  await decide({ decisions: { 2: { action: 'skip' } }, ...one })
  asks(await s.imports.approve(id), 2, 1, 'as many values, another row')
  await decide({ decisions: { 2: { action: 'apply' } } })
  // The first one had no email when the step was shown. One saved since is not in the yes, so it stays.
  w.exec(`UPDATE customers SET email=NULL, address=json_set(address,'$[0].email',NULL) WHERE id=${ID}`)
  assert.equal((await s.call('POST', `/api/import-jobs/${id}/cancel`, {})).status, 200)
  const next = await s.imports.prepare(file('customers', both))
  assert.equal((await reviewOf(s, next)).emptied.values, 3)
  w.exec(`UPDATE customers SET email='saved-since@example.test' WHERE id=${ID}`)
  assert.equal((await s.imports.approve(next, await say(s, next))).status, 200)
  assert.deepEqual([contact(w, 'customers').email, contact(w, 'customers', ID + 1).email], ['saved-since@example.test', null])
}
cases['a contact somebody changed after the list was made keeps its values, the other one is emptied as agreed'] = async (s, w) => {
  save(w, 'customers')
  save(w, 'customers', ID + 1, 'Vanna Kept', '012 700 011')
  const id = await s.imports.prepare(file('customers', [row('customers'), { ...row('customers'), name: 'Vanna Kept', phone: '012 700 011' }]))
  assert.equal((await reviewOf(s, id)).emptied.values, 4)
  const hand = await s.call('PUT', `/api/customers/${ID}`, { ...contact(w, 'customers'), email: 'by-hand@example.test' })
  assert.equal(hand.status, 200, JSON.stringify(hand.json))
  assert.equal((await s.imports.approve(id, await say(s, id))).status, 200)
  const [first, second] = [contact(w, 'customers'), contact(w, 'customers', ID + 1)]
  assert.deepEqual([first.email, JSON.parse(first.address)[0].address, first.gender], ['by-hand@example.test', 'Old street 1', 'male'])
  assert.deepEqual([second.email, JSON.parse(second.address)[0].address, second.gender], [null, null, 'male'])
}
cases['an import confirmed before this question existed goes on and empties nothing'] = async (s, w) => {
  save(w, 'customers')
  const before = contact(w, 'customers')
  const id = await s.imports.prepare(file('customers', [row('customers')]))
  assert.equal((await s.call('POST', `/api/import-jobs/${id}/approve`, await say(s, id))).status, 200)
  w.exec(`UPDATE import_jobs SET policy_json=json_remove(policy_json,'$.empty_cells') WHERE id='${id}'`)
  await s.imports.drain()
  const after = contact(w, 'customers')
  assert.deepEqual([after.email, after.address, after.gender], [before.email, before.address, 'male'])
}
cases['two rows of one contact: an empty cell of the later row does not undo the earlier one, and one contact is counted once'] = async (s, w) => {
  save(w, 'customers')
  const id = await s.imports.prepare(file('customers', [{ name: 'Mina Kept', phone: '012 700 001', email: 'new@example.test', address: '' }, { name: 'Mina Kept', phone: '012 700 001', email: '', address: '' }]))
  const { emptied } = await reviewOf(s, id)
  assert.deepEqual([emptied.values, emptied.contacts, emptied.rows[0].fields], [1, 1, ['address']])
  assert.equal((await s.imports.approve(id, await say(s, id))).status, 200)
  assert.deepEqual([contact(w, 'customers').email, JSON.parse(contact(w, 'customers').address)[0].address], ['new@example.test', null])
}
cases['a yes about one value is no yes about another value of the same contact, also when their names are equally long'] = async (s, w) => {
  save(w, 'suppliers')
  const street = (text) => JSON.stringify([{ label: 'Default', name: null, phone: '012 700 001', email: null, address: text, area: null }])
  w.exec(`UPDATE suppliers SET email=NULL, contact_person=NULL, address='${street(null)}' WHERE id=${ID}`)
  const id = await s.imports.prepare(file('suppliers', [{ name: 'Mina Kept', phone: '012 700 001', company: '', address: '' }]))
  assert.deepEqual((await reviewOf(s, id)).emptied.rows[0].fields, ['company'])
  const shown = await say(s, id)
  assert.equal((await s.imports.approve(id, { ...shown, empty_cells: 'keep' })).status, 200)
  // By hand, the company goes and a street comes. Retry reads the file again; the old window still has its list of the company.
  w.exec(`UPDATE suppliers SET company=NULL, address='${street('New street 5')}' WHERE id=${ID}`)
  assert.equal((await s.call('POST', `/api/import-jobs/${id}/retry`, {})).status, 200)
  await s.imports.drain()
  assert.deepEqual((await reviewOf(s, id)).emptied.rows[0].fields, ['address'])
  asks(await s.imports.approve(id, shown), 1, 1, 'the yes was about the company')
  assert.match(contact(w, 'suppliers').address, /New street 5/)
}
cases['empty columns of extra options, and Retry: the question comes again'] = async (s, w) => {
  save(w, 'customers')
  const extra = { name: 'Mina Kept', phone: '012 700 001', contact_label_1: '', contact_phone_1: '' }
  const id = await s.imports.prepare(file('customers', [extra]))
  assert.deepEqual((await reviewOf(s, id)).emptied.rows[0].fields, ['contact_options', 'contact_options'], 'its label and its number')
  w.exec("CREATE TRIGGER lost_line BEFORE UPDATE ON customers BEGIN SELECT RAISE(ABORT, 'D1_ERROR: Network connection lost.'); END")
  await s.imports.approve(id, await say(s, id)).catch(() => {})
  w.exec('DROP TRIGGER lost_line')
  s.imports.messages.length = 0
  w.exec(`UPDATE import_jobs SET status='failed', phase='failed', lease_token=NULL, lease_expires_at=NULL WHERE id='${id}'`)
  assert.equal((await s.call('POST', `/api/import-jobs/${id}/retry`, {})).status, 200)
  await s.imports.drain()
  if (s.imports.jobRow(id).status === 'awaiting_review') {
    asks(await s.imports.approve(id), 2, 1, 'after Retry')
    assert.equal((await s.imports.approve(id, await say(s, id))).status, 200)
  }
  // Its name and its street have no column in the file: they stay.
  const [, office] = JSON.parse(contact(w, 'customers').address)
  assert.deepEqual([office.label, office.phone, office.name, office.address], [null, null, 'Rith', 'Office street 2'])
}

runImportCases(cases).then(() => console.log('PASS exact import, empty cells of a contact file'), (error) => { console.error(error); process.exitCode = 1 })
