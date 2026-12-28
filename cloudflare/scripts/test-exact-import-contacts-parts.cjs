'use strict'
// Contact files on the exact shop: a saved contact holds several numbers, names and places, and a file changes only the one it means.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const OVERWRITE = { source: 'contacts_modal', conflictMode: 'overwrite', fieldRules: {} }
const MERGE = { source: 'contacts_modal', conflictMode: 'merge', fieldRules: {} }
const HOME = { customers: 'address', suppliers: 'address', delivery_contacts: 'area' }
const TYPES = Object.keys(HOME)
const cell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`
const file = (type, rows, policy = OVERWRITE) => ({ type, policy, csv: `${Object.keys(rows[0]).join(',')}\n${rows.map((row) => Object.values(row).map(cell).join(',')).join('\n')}\n` })
const option = (type, label, name, phone, place, email = null) => ({ label, name, phone, email: type === 'delivery_contacts' ? null : email, address: null, area: null, [HOME[type]]: place })
function save(w, type, values, options) {
  const row = { name: 'Mina Kept', phone: '012 700 001', gender: 'female', notes: 'Old note', address: options === undefined ? null : typeof options === 'string' ? options : JSON.stringify(options), created_at: '2026-01-05 04:00:00', updated_at: '2026-01-05 04:00:00', ...values }
  if (type === 'customers') row.phone_normalized = String(row.phone ?? '').replace(/\D/g, '') || null
  w.exec(`INSERT INTO ${type}(${Object.keys(row).join(',')}) VALUES(${Object.values(row).map((value) => (value === null ? 'NULL' : typeof value === 'number' ? value : `'${String(value).replace(/'/g, "''")}'`)).join(',')})`)
}
const contact = (w, type, id = 9001) => ({ ...w.row(`SELECT * FROM ${type} WHERE id=?`, id) })
const optionsOf = (row, type) => JSON.parse(row.address).map((entry) => [entry.label, entry.name, entry.phone, entry[HOME[type]]])
/** The whole road; a row that matches by its name alone is confirmed as the same person. */
async function run(s, job, body = {}) {
  const id = await s.imports.prepare(job)
  const matched = s.world.rows("SELECT row_number, json_extract(result_json,'$.existingId') AS target FROM import_job_rows WHERE job_id=? AND phase='analyze' AND action='update'", id)
  await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: Object.fromEntries(matched.map((row) => [row.row_number, { action: 'apply', target_existing_id: row.target }])) })
  let answer = await s.imports.approve(id, body)
  if (answer.status === 409 && answer.json.confirm) answer = await s.imports.approve(id, { ...body, ...answer.json.confirm })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  assert.match(s.imports.jobRow(id).status, /^completed/, s.imports.jobRow(id).last_error)
  return id
}
const rowsOf = (s, id) => s.imports.rowsOf(id, 'apply').map((row) => [row.action, row.code ?? null])

const cases = {}
for (const type of TYPES) {
  const office = option(type, 'Office', 'Rith', '012 700 002', 'Office street 2', 'office@example.test')
  const second = option(type, 'Second', null, '012 700 003', null)
  const own = option(type, 'Default', null, '012 700 001', 'Old street 1', 'mina@example.test')
  const person = { id: 9001, ...(type === 'delivery_contacts' ? { area: 'Old street 1' } : { email: 'mina@example.test' }) }
  cases[`${type}: a number of somebody else in the first option stays when the file brings the contact's own number again`] = async (s, w) => {
    save(w, type, person, [office, second])
    const before = contact(w, type)
    const own = { name: 'Mina Kept', phone: '012 700 001', ...(type === 'delivery_contacts' ? {} : { email: 'mina@example.test' }) }
    await run(s, file(type, [{ ...own, notes: 'New note' }]))
    assert.deepEqual({ ...contact(w, type), updated_at: 0 }, { ...before, notes: 'New note', updated_at: 0 })
    // A new number of the contact is not the number of the office either.
    await run(s, file(type, [{ ...own, phone: '012 700 099', notes: 'New note' }]))
    assert.deepEqual([contact(w, type).phone, contact(w, type).address], ['012 700 099', before.address])
  }
  cases[`${type}: the contact's own option goes along with a new number, however the old one was typed`] = async (s, w) => {
    save(w, type, person, [{ ...own, phone: '012700001' }, office])
    await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 099' }]))
    assert.deepEqual([contact(w, type).phone, optionsOf(contact(w, type), type)], ['012 700 099', [['Default', null, '012 700 099', 'Old street 1'], ['Office', 'Rith', '012 700 002', 'Office street 2']]])
  }
  cases[`${type}: the columns of extra options change the parts they name, by position`] = async (s, w) => {
    save(w, type, person, [own, office, second])
    await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 001', contact_phone_1: '012 700 002' }]))
    assert.deepEqual(optionsOf(contact(w, type), type), [['Default', null, '012 700 001', 'Old street 1'], ['Office', 'Rith', '012 700 002', 'Office street 2'], ['Second', null, '012 700 003', null]])
    await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 001', contact_label_1: 'Depot', [`contact_${HOME[type]}_1`]: 'Depot street 8' }]))
    assert.deepEqual(optionsOf(contact(w, type), type).slice(1), [['Depot', 'Rith', '012 700 002', 'Depot street 8'], ['Second', null, '012 700 003', null]])
    // An empty cell of a column that is there asks; a word more in the file is no loss, a word less is one.
    const id = await s.imports.prepare(file(type, [{ name: 'Mina Kept', phone: '012 700 001', contact_label_1: 'Depot', contact_name_1: '', contact_label_2: '', contact_phone_2: '' }]))
    const { emptied } = (await s.call('GET', `/api/import-jobs/${id}/review?page=1`)).json
    assert.deepEqual([emptied?.values, emptied?.rows[0].fields], [1, ['contact_options']])
    assert.equal((await s.imports.approve(id, { empty_cells: 'empty', empty_values: 1 })).status, 200)
    assert.deepEqual(optionsOf(contact(w, type), type).slice(1), [['Depot', null, '012 700 002', 'Depot street 8']])
  }
  cases[`${type}: "Keep them" keeps the parts of the extra options too`] = async (s, w) => {
    save(w, type, person, [own, office, second])
    const before = contact(w, type)
    const id = await s.imports.prepare(file(type, [{ name: 'Mina Kept', phone: '012 700 001', gender: 'male', contact_name_1: '', contact_label_2: '', contact_phone_2: '' }]))
    assert.equal((await s.imports.approve(id, { empty_cells: 'keep' })).status, 200)
    assert.deepEqual({ ...contact(w, type), updated_at: 0 }, { ...before, gender: 'male', updated_at: 0 })
  }
  cases[`${type}: a column the reader does not know empties nothing and asks nothing`] = async (s, w) => {
    save(w, type, person, [own, office, second])
    const before = contact(w, type)
    const id = await s.imports.prepare(file(type, [{ name: 'Mina Kept', phone: '012 700 001', contact_label_4: 'Four', [type === 'delivery_contacts' ? 'contact_address_1' : 'contact_area_1']: '' }]))
    assert.equal((await s.imports.approve(id)).status, 200)
    assert.deepEqual([contact(w, type), rowsOf(s, id)], [before, [['skip', 'contact_import_unchanged']]])
  }
  for (const [name, text, street] of [['a street that starts with a bracket is a street', '[Shop] Street 271', '[Shop] Street 271'],
    ['a list cut in the middle changes nothing', '[{"label":"Home","phone":"012 700 0', 'Old street 1'], ['an empty list changes nothing', '[]', 'Old street 1']]) {
    cases[`${type}: ${name}`] = async (s, w) => {
      save(w, type, person, [own, office, second])
      await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 001', gender: 'male', [HOME[type]]: text }]))
      assert.deepEqual(optionsOf(contact(w, type), type), [['Default', null, '012 700 001', street], ['Office', 'Rith', '012 700 002', 'Office street 2'], ['Second', null, '012 700 003', null]])
      assert.equal(contact(w, type).gender, 'male')
      for (const policy of [MERGE, OVERWRITE]) {
        const other = policy === MERGE ? 'New Merge' : 'New Overwrite'
        await run(s, file(type, [{ name: other, phone: policy === MERGE ? '012 700 031' : '012 700 032', [HOME[type]]: text }], policy))
        const [first] = JSON.parse(w.row(`SELECT address FROM ${type} WHERE name=?`, other).address)
        assert.equal(first[HOME[type]], street === text ? text : null, `${other}: machine text is never stored as a street`)
      }
    }
  }
  cases[`${type}: one new number for two people is refused by its line, and the rest is written`] = async (s, w) => {
    const later = (rows) => file(type, rows.map(([name, phone, notes]) => ({ name, phone, notes })))
    save(w, type, person, [own])
    save(w, type, { ...person, id: 9002, name: 'Vanna Kept', phone: '012 700 011' })
    const [first, refused] = [['update', null], ['error', 'contact_phone_in_row']]
    const both = await run(s, later([['Mina Kept', '012 700 099', 'One'], ['Vanna Kept', '012 700 099', 'Two'], ['New Person', '012 700 077', 'Three']]))
    assert.deepEqual([rowsOf(s, both), contact(w, type).phone, contact(w, type, 9002).phone, contact(w, type, 9002).notes], [[first, refused, ['create', null]], '012 700 099', '012 700 011', 'Old note'])
    const newThenSaved = await run(s, later([['First New', '012 700 088', 'One'], ['Vanna Kept', '012 700 088', 'Two']]))
    assert.deepEqual([rowsOf(s, newThenSaved), contact(w, type, 9002).phone], [[['create', null], refused], '012 700 011'])
    const savedThenNew = await run(s, later([['Vanna Kept', '012 700 066', 'One'], ['Second New', '012 700 066', 'Two']]))
    assert.deepEqual([rowsOf(s, savedThenNew), contact(w, type, 9002).phone, w.row(`SELECT COUNT(*) AS n FROM ${type} WHERE name='Second New'`).n], [[first, refused], '012 700 066', 0])
  }
}
cases['delivery contact: a saved street stays when the file has the area, and stays when anything else is written'] = async (s, w) => {
  save(w, 'delivery_contacts', { id: 9001, area: 'North' }, 'Street 5')
  await run(s, file('delivery_contacts', [{ name: 'Mina Kept', phone: '012 700 001', area: 'South' }]))
  assert.deepEqual([contact(w, 'delivery_contacts').area, contact(w, 'delivery_contacts').address], ['South', 'Street 5'])
  await run(s, file('delivery_contacts', [{ name: 'Mina Kept', phone: '012 700 001', contact_label_1: 'Depot', contact_phone_1: '012 700 003' }]))
  assert.deepEqual(optionsOf(contact(w, 'delivery_contacts'), 'delivery_contacts'), [['Default', null, '012 700 001', 'South'], ['Depot', null, '012 700 003', null], ['Address', null, null, 'Street 5']])
  // An option saved with an address of its own, by another road than the window.
  save(w, 'delivery_contacts', { id: 9002, name: 'Vanna Kept', phone: '012 700 011', area: 'North' }, [{ label: 'Default', name: null, phone: '012 700 011', email: null, address: 'Street 7', area: 'North' }])
  await run(s, file('delivery_contacts', [{ name: 'Vanna Kept', phone: '012 700 012' }]))
  const { deliveryDisplayAddress } = s.world.load ? s.world.load('lib/contactOptions.ts') : {}
  assert.deepEqual(optionsOf(contact(w, 'delivery_contacts', 9002), 'delivery_contacts'), [['Default', null, '012 700 012', 'North'], ['Address', null, null, 'Street 7']])
  if (deliveryDisplayAddress) assert.equal(deliveryDisplayAddress(contact(w, 'delivery_contacts', 9002).address), 'Street 7', 'a receipt prints the street, not the area')
  assert.equal(JSON.parse(contact(w, 'delivery_contacts', 9002).address)[1].address, 'Street 7', 'a receipt looks for the street first')
}
cases['a set of options in one cell: "keep" for the address keeps it, whichever column brings the set'] = async (s, w) => {
  save(w, 'customers', { id: 9001, email: 'mina@example.test' }, [option('customers', 'Default', null, '012 700 001', 'Old street 1', 'mina@example.test')])
  const before = contact(w, 'customers')
  const set = JSON.stringify([option('customers', 'Home', null, '012 700 001', 'Set street')])
  await run(s, file('customers', [{ name: 'Mina Kept', phone: '012 700 001', notes: 'New note', contact_options: set }], { conflictMode: 'overwrite', fieldRules: { address: 'keep_existing' } }))
  assert.deepEqual({ ...contact(w, 'customers'), updated_at: 0 }, { ...before, notes: 'New note', updated_at: 0 })
}

runImportCases(cases).then(() => console.log('PASS exact import, parts of a saved contact'), (error) => { console.error(error); process.exitCode = 1 })
