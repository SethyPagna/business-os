'use strict'
// Contact files on the exact shop: a saved contact holds several numbers, names and places, and a file changes only the one it means.
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const lib = { exports: {} }
new Function('module', 'exports', ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/lib/contactOptions.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(lib, lib.exports)
const { deliveryDisplayAddress, serializeContactOptions, parseStoredContactOptions } = lib.exports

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
/** "Empty them", about the list that is shown now. */
const yes = async (s, id) => ({ empty_cells: 'empty', empty_list: (await s.call('GET', `/api/import-jobs/${id}/review?page=1`)).json.emptied?.list })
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
  const me = { name: 'Mina Kept', phone: '012 700 001' }
  const [OWN, OFFICE, SECOND] = [['Default', null, '012 700 001', 'Old street 1'], ['Office', 'Rith', '012 700 002', 'Office street 2'], ['Second', null, '012 700 003', null]]
  /** The three groups of columns of the template, all there; what is not named is empty. */
  const template = (values) => ({ ...me, ...Object.fromEntries([1, 2, 3].flatMap((n) => ['label', 'name', 'phone', ...(type === 'delivery_contacts' ? ['area'] : ['email', 'address'])].map((part) => [`contact_${part}_${n}`, '']))), ...values })
  cases[`${type}: an extra option is found by its number, then by its label, wherever it stands`] = async (s, w) => {
    save(w, type, person, [own, office, second])
    const before = contact(w, type)
    for (const cells of [{ contact_label_1: 'Second', contact_phone_1: '012 700 003' }, { contact_phone_2: '012700002' }, { contact_label_3: 'Office' }, { contact_phone_1: '012 700 001' }]) {
      const id = await run(s, file(type, [{ ...me, ...cells }]))
      assert.deepEqual([rowsOf(s, id), contact(w, type)], [[['skip', 'contact_import_unchanged']], before], JSON.stringify(cells))
    }
    await run(s, file(type, [{ ...me, contact_label_1: 'Second', contact_phone_1: '012 700 033' }]))
    assert.deepEqual(optionsOf(contact(w, type), type), [OWN, OFFICE, ['Second', null, '012 700 033', null]])
    await run(s, file(type, [{ ...me, contact_label_1: 'Store', contact_name_1: 'Sok', contact_phone_1: '012 700 033' }]))
    assert.deepEqual(optionsOf(contact(w, type), type), [OWN, OFFICE, ['Store', 'Sok', '012 700 033', null]])
  }
  cases[`${type}: an option of somebody else is added and takes nothing from the one at its place`] = async (s, w) => {
    save(w, type, person, [own, office])
    const rows = [template({ contact_label_1: 'Warehouse', contact_phone_1: '012 700 021' })]
    const id = await s.imports.prepare(file(type, rows))
    assert.equal((await s.call('GET', `/api/import-jobs/${id}/review?page=1`)).json.emptied ?? null, null, 'nothing is emptied, so nothing is asked')
    assert.equal((await s.imports.approve(id)).status, 200)
    assert.deepEqual(optionsOf(contact(w, type), type), [OWN, OFFICE, ['Warehouse', null, '012 700 021', null]])
    const written = contact(w, type)
    const again = await run(s, file(type, rows), { same_file: true })
    assert.deepEqual([rowsOf(s, again), contact(w, type)], [[['skip', 'contact_import_unchanged']], written], 'the same file once more')
    // Another number without a label is another number too. There is no room for it: the row is refused and nothing is cut.
    const refused = await run(s, file(type, [{ ...me, notes: 'New note', contact_phone_1: '012 700 044' }]))
    assert.deepEqual([rowsOf(s, refused), contact(w, type)], [[['error', 'contact_options_too_many']], written])
  }
  cases[`${type}: the place decides only when the file names neither number nor label; an empty cell of a column that is there asks`] = async (s, w) => {
    save(w, type, person, [own, office, second])
    await run(s, file(type, [{ ...me, [`contact_${HOME[type]}_2`]: 'Second street 3' }]))
    await run(s, file(type, [{ ...me, contact_label_2: 'Third' }]))
    assert.deepEqual(optionsOf(contact(w, type), type), [OWN, OFFICE, ['Third', null, '012 700 003', 'Second street 3']])
    const id = await s.imports.prepare(file(type, [{ ...me, contact_label_1: 'Office', contact_name_1: '', ...Object.fromEntries(['label', 'phone', HOME[type]].map((part) => [`contact_${part}_2`, ''])) }]))
    const { emptied } = (await s.call('GET', `/api/import-jobs/${id}/review?page=1`)).json
    // Each value that would go is counted: Rith, Third, its number and its street.
    assert.deepEqual([emptied?.values, emptied?.rows[0].fields], [4, Array(4).fill('contact_options')])
    assert.equal((await s.imports.approve(id, await yes(s, id))).status, 200)
    assert.deepEqual(optionsOf(contact(w, type), type), [OWN, ['Office', null, '012 700 002', 'Office street 2']])
  }
  cases[`${type}: "Keep them" on a whole set keeps the number and the place of the contact too`] = async (s, w) => {
    save(w, type, person, [own, office, second])
    const before = contact(w, type)
    const set = JSON.stringify([option(type, 'Home', null, '012 700 001', 'Set street', 'set@example.test')])
    const id = await s.imports.prepare(file(type, [{ ...me, notes: 'New note', contact_options: set }]))
    // Office, Rith, two numbers, one street, Second, and one email where there is one.
    const asked = (await s.call('GET', `/api/import-jobs/${id}/review?page=1`)).json.emptied
    assert.equal(asked?.values, type === 'delivery_contacts' ? 6 : 7)
    assert.equal((await s.imports.approve(id, { empty_cells: 'keep' })).status, 200)
    assert.deepEqual({ ...contact(w, type), updated_at: 0 }, { ...before, notes: 'New note', updated_at: 0 })
    const next = await s.imports.prepare(file(type, [{ ...me, notes: 'Newer note', contact_options: set }]))
    assert.equal((await s.imports.approve(next, await yes(s, next))).status, 200)
    assert.deepEqual(optionsOf(contact(w, type), type), [['Home', null, '012 700 001', 'Set street']])
  }
  cases[`${type}: two numbers that would go are two values, one number written twice is one`] = async (s, w) => {
    save(w, type, person, [{ ...own, phone: '012700001' }, office])
    save(w, type, { ...person, id: 9002, name: 'Vanna Kept', phone: '012 700 011' }, [{ ...second, phone: '012 700 012' }])
    const home = (name) => ({ name, phone: '', notes: '', contact_options: JSON.stringify([option(type, 'Home', null, null, 'Set street')]) })
    const id = await s.imports.prepare(file(type, [home('Mina Kept'), home('Vanna Kept')]))
    await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: { 2: { action: 'apply', target_existing_id: 9001 }, 3: { action: 'apply', target_existing_id: 9002 } } })
    const { rows } = (await s.call('GET', `/api/import-jobs/${id}/review?page=1`)).json.emptied
    assert.deepEqual(rows.map((line) => line.fields.filter((field) => field === 'phone').length), [1, 2])
  }
  cases[`${type}: an own number that is empty in the file is in the list also when the first option holds another one`] = async (s, w) => {
    save(w, type, person, [office])
    const id = await s.imports.prepare(file(type, [{ name: 'Mina Kept', phone: '', [type === 'delivery_contacts' ? 'area' : 'email']: '' }]))
    await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: { 2: { action: 'apply', target_existing_id: 9001 } } })
    const { emptied } = (await s.call('GET', `/api/import-jobs/${id}/review?page=1`)).json
    assert.deepEqual([emptied?.values, emptied?.rows[0].fields], [2, ['phone', type === 'delivery_contacts' ? 'area' : 'email']])
    assert.equal((await s.imports.approve(id, await yes(s, id))).status, 200)
    const after = contact(w, type)
    assert.deepEqual([after.phone, after.area ?? after.email ?? null, optionsOf(after, type)], [null, null, [OFFICE]])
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
    // The first of the two rows left out by hand: its number is free for the other one.
    const free = await s.imports.prepare(later([['Mina Kept', '012 700 055', 'One'], ['Vanna Kept', '012 700 055', 'Two']]))
    await s.call('PATCH', `/api/import-jobs/${free}/decisions`, { decisions: { 2: { action: 'skip' }, 3: { action: 'apply', target_existing_id: 9002 } } })
    assert.equal((await s.imports.approve(free)).status, 200)
    assert.deepEqual([rowsOf(s, free).map(([action]) => action), contact(w, type).phone, contact(w, type, 9002).phone], [['skip', 'update'], '012 700 099', '012 700 055'])
    const savedThenNew = await run(s, later([['Vanna Kept', '012 700 066', 'One'], ['Second New', '012 700 066', 'Two']]))
    assert.deepEqual([rowsOf(s, savedThenNew), contact(w, type, 9002).phone, w.row(`SELECT COUNT(*) AS n FROM ${type} WHERE name='Second New'`).n], [[first, refused], '012 700 066', 0])
  }
}
for (const type of TYPES) for (const leftOut of [2, 3]) {
  cases[`${type}: of two rows of one person row ${leftOut} is left out: it writes nothing, the other one is written, saved and new`] = async (s, w) => {
    save(w, type, { id: 9001, gender: null })
    const rows = (name, phone) => [{ name, phone, notes: 'Note of 2', gender: '' }, { name, phone, notes: 'Note of 3', gender: 'male' }]
    for (const [name, phone] of [['Mina Kept', '012 700 001'], ['New Person', '012 700 077']]) {
      const id = await s.imports.prepare(file(type, rows(name, phone)))
      await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: { [leftOut]: { action: 'skip' }, [5 - leftOut]: { action: 'apply' } } })
      const answer = await s.imports.approve(id)
      assert.equal(answer.status, 200, JSON.stringify(answer.json))
      const after = w.row(`SELECT notes, gender FROM ${type} WHERE name=?`, name)
      assert.deepEqual([after?.notes, after?.gender], leftOut === 3 ? ['Note of 2', null] : ['Note of 3', 'male'], name)
    }
  }
}
cases['delivery contact: a saved street stays when the file has the area, and stays when anything else is written'] = async (s, w) => {
  save(w, 'delivery_contacts', { id: 9001, area: 'North' }, 'Street 5')
  await run(s, file('delivery_contacts', [{ name: 'Mina Kept', phone: '012 700 001', area: 'South' }]))
  assert.deepEqual([contact(w, 'delivery_contacts').area, contact(w, 'delivery_contacts').address], ['South', 'Street 5'])
  await run(s, file('delivery_contacts', [{ name: 'Mina Kept', phone: '012 700 001', contact_label_1: 'Depot', contact_phone_1: '012 700 003' }]))
  assert.deepEqual(optionsOf(contact(w, 'delivery_contacts'), 'delivery_contacts'), [['Default', null, '012 700 001', 'South'], ['Address', null, null, 'Street 5'], ['Depot', null, '012 700 003', null]])
  // An option saved with an address of its own, by another road than the window.
  save(w, 'delivery_contacts', { id: 9002, name: 'Vanna Kept', phone: '012 700 011', area: 'North' }, [{ label: 'Default', name: null, phone: '012 700 011', email: null, address: 'Street 7', area: 'North' }])
  await run(s, file('delivery_contacts', [{ name: 'Vanna Kept', phone: '012 700 012' }]))
  assert.deepEqual(optionsOf(contact(w, 'delivery_contacts', 9002), 'delivery_contacts'), [['Default', null, '012 700 012', 'North'], ['Address', null, null, 'Street 7']])
  assert.equal(deliveryDisplayAddress(contact(w, 'delivery_contacts', 9002).address), 'Street 7', 'a receipt prints the street, not the area')
  // Three options with a street in each, from an older record: there is no room for three more, so each street stays where it is.
  const old = ['A', 'B', 'C'].map((label, index) => ({ label, name: null, phone: `012 700 05${index}`, email: null, address: `Street ${index}`, area: 'North' }))
  save(w, 'delivery_contacts', { id: 9003, name: 'Sokha Kept', phone: '012 700 050', area: 'North' }, old)
  await run(s, file('delivery_contacts', [{ name: 'Sokha Kept', phone: '012 700 059' }]))
  assert.deepEqual(JSON.parse(contact(w, 'delivery_contacts', 9003).address), [{ ...old[0], phone: '012 700 059' }, old[1], old[2]])
}
cases['delivery contact: the option "Address" is printed on the receipt, also after the window saved it, and an import adds it once'] = async (s, w) => {
  const printed = (id) => deliveryDisplayAddress(contact(w, 'delivery_contacts', id).address)
  const row = (name, phone, street) => file('delivery_contacts', [{ name, phone, area: 'North', address: street }])
  await run(s, row('Rider New', '012 700 071', 'Street 5'))
  const id = w.row("SELECT id FROM delivery_contacts WHERE name='Rider New'").id
  assert.equal(printed(id), 'Street 5')
  // As the window saves it: every option again, with its area and no address of its own; the first one has another label.
  const options = parseStoredContactOptions(contact(w, 'delivery_contacts', id).address, 'area')
  assert.equal(deliveryDisplayAddress(serializeContactOptions([{ ...options[0], label: 'Home' }, options[1]], 'area')), 'Street 5')
  assert.equal(deliveryDisplayAddress(serializeContactOptions([options[0], { ...options[1], area: 'Street 9' }], 'area')), 'Street 9')
  // A first option that is named "Address" and has the rider's number is the rider's own.
  save(w, 'delivery_contacts', { id: 9001, area: 'North' }, [option('delivery_contacts', 'Address', null, '012 700 001', 'North')])
  for (let time = 0; time < 3; time += 1) await run(s, row('Mina Kept', '012 700 001', 'Street 9'), time ? { same_file: true } : {})
  assert.deepEqual([optionsOf(contact(w, 'delivery_contacts'), 'delivery_contacts'), printed(9001)], [[['Address', null, '012 700 001', 'North'], ['Address', null, null, 'Street 9']], 'Street 9'])
}
cases['a set of options in one cell: "keep" for the address keeps it, whichever column brings the set'] = async (s, w) => {
  save(w, 'customers', { id: 9001, email: 'mina@example.test' }, [option('customers', 'Default', null, '012 700 001', 'Old street 1', 'mina@example.test')])
  const before = contact(w, 'customers')
  const set = JSON.stringify([option('customers', 'Home', null, '012 700 001', 'Set street')])
  await run(s, file('customers', [{ name: 'Mina Kept', phone: '012 700 001', notes: 'New note', contact_options: set }], { conflictMode: 'overwrite', fieldRules: { address: 'keep_existing' } }))
  assert.deepEqual({ ...contact(w, 'customers'), updated_at: 0 }, { ...before, notes: 'New note', updated_at: 0 })
}

runImportCases(cases).then(() => console.log('PASS exact import, parts of a saved contact'), (error) => { console.error(error); process.exitCode = 1 })
