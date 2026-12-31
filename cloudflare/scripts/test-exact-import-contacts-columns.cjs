'use strict'
// Contact files (customers, suppliers, delivery contacts) on the exact shop, by the real requests: a column that is not in the
// file never changes a saved value, whatever the import was told to do with the others.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const option = (values) => ({ label: null, name: null, phone: null, email: null, address: null, area: null, ...values })
const HOME = { customers: 'address', suppliers: 'address', delivery_contacts: 'area' }
// One saved contact with every field filled, as the contact window saves it: the first option is the contact's own, the others are extra ones.
const SAVED = {
  customers: { name: 'Mina Kept', phone: '012 700 001', email: 'mina@example.test', gender: 'female', notes: 'Old note' },
  suppliers: { name: 'Mina Kept', phone: '012 700 001', email: 'mina@example.test', gender: 'female', notes: 'Old note', company: 'Old Trade', contact_person: 'Sok' },
  delivery_contacts: { name: 'Mina Kept', phone: '012 700 001', area: 'North', gender: 'female', notes: 'Old note' },
}
const FILE = {
  customers: { phone: '012 700 001', email: 'new@example.test', address: 'New street 9', gender: 'male', notes: 'New note' },
  suppliers: { phone: '012 700 001', email: 'new@example.test', address: 'New street 9', gender: 'male', notes: 'New note', company: 'New Trade', contact_person: 'Dara' },
  delivery_contacts: { phone: '012 700 001', area: 'South', gender: 'male', notes: 'New note' },
}
const EXTRA = (type) => [
  option({ label: 'Office', name: 'Rith', phone: '012 700 002', [HOME[type]]: 'Office street 2' }),
  option({ label: 'Second', phone: '012 700 003' }), option({ label: 'Third', phone: '012 700 004' }),
]
const own = (type, values) => option({ label: 'Default', name: values.contact_person ?? null, phone: values.phone, email: values.email ?? null, [HOME[type]]: type === 'delivery_contacts' ? values.area : 'Old street 1' })
const FIRST = 9001

function save(w, type, id = FIRST, changes = {}) {
  const values = { ...SAVED[type], ...changes }
  const row = { id, ...values, address: JSON.stringify([own(type, values), ...EXTRA(type)]), created_at: '2026-01-05 04:00:00', updated_at: '2026-01-05 04:00:00', ...(type === 'customers' ? { phone_normalized: values.phone.replace(/\D/g, '') } : {}) }
  const columns = Object.keys(row)
  w.exec(`INSERT INTO ${type}(${columns.join(',')}) VALUES(${columns.map((column) => (typeof row[column] === 'number' ? row[column] : `'${row[column]}'`)).join(',')})`)
}
/** What a person sees of a contact: its fields, its own address, and its extra options. */
function seen(w, type, id = FIRST) {
  const row = w.row(`SELECT * FROM ${type} WHERE id=?`, id)
  const [first, ...rest] = JSON.parse(row.address || '[{}]')
  const { name, phone, email, gender, notes, company, contact_person, area } = row
  return { fields: { name, phone, email, gender, notes, company, contact_person, area }, street: first.address ?? first.area ?? null, option: { name: first.name, phone: first.phone, email: first.email }, extra: rest }
}
const file = (type, rows, policy) => {
  const columns = Object.keys(rows[0])
  return { type, policy, csv: `${columns.join(',')}\n${rows.map((row) => columns.map((column) => `"${String(row[column]).replace(/"/g, '""')}"`).join(',')).join('\n')}\n` }
}
/** The whole road; a row that matches by its name alone is confirmed as the same person. */
async function run(s, job, body = {}) {
  const id = await s.imports.prepare(job)
  const matched = s.world.rows("SELECT row_number, json_extract(result_json,'$.existingId') AS target FROM import_job_rows WHERE job_id=? AND phase='analyze' AND json_extract(result_json,'$.existingId') IS NOT NULL", id)
  const decided = await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: Object.fromEntries(matched.map((row) => [row.row_number, { action: 'apply', target_existing_id: row.target }])) })
  assert.equal(decided.status, 200, JSON.stringify(decided.json))
  let answer = await s.imports.approve(id, body)
  for (let ask = 0; ask < 2 && answer.status === 409 && answer.json.confirm; ask += 1) answer = await s.imports.approve(id, { ...body, ...answer.json.confirm })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  return id
}
const every = (type, rule) => Object.fromEntries([...Object.keys(FILE[type]), 'contact_options'].map((column) => [column, rule]))
// The roads that let the file's values win: the window's Overwrite, its "Replace with the imported value on every field", and a direct call.
const ROADS = {
  'Overwrite': () => ({ source: 'contacts_modal', conflictMode: 'overwrite', fieldRules: {} }),
  'Replace on every field': (type) => ({ source: 'contacts_modal', conflictMode: 'merge', fieldRules: { __preset: 'use_imported', ...every(type, 'use_imported') } }),
  'a direct call that empties': (type) => ({ conflictMode: 'overwrite', fieldRules: { ...every(type, 'use_imported'), email: 'clear_value', gender: 'clear_value', company: 'clear_value' } }),
}

const cases = {}
for (const type of Object.keys(SAVED)) {
  for (const [road, policy] of Object.entries(ROADS)) {
    cases[`${type}, ${road}: each column left out in turn keeps its saved value, the others are written`] = async (s, w) => {
      for (const left of Object.keys(FILE[type])) {
        w.exec('SAVEPOINT one')
        save(w, type)
        const before = seen(w, type)
        const { [left]: _out, ...rest } = FILE[type]
        await run(s, file(type, [{ name: 'Mina Kept', ...rest }], policy(type)))
        const after = seen(w, type)
        const street = left === 'address' || left === 'area' ? before.street : rest.address ?? rest.area
        const cleared = road.startsWith('a direct') ? ['email', 'gender', 'company'] : []
        for (const column of Object.keys(FILE[type]).filter((name) => name !== 'address')) {
          const want = column === left ? before.fields[column] : cleared.includes(column) ? null : rest[column]
          assert.equal(after.fields[column], want, `without ${left}: ${column}`)
        }
        assert.equal(after.street, street, `without ${left}: the address`)
        assert.deepEqual(after.extra, before.extra, `without ${left}: the extra options`)
        assert.deepEqual(after.option, { name: after.fields.contact_person ?? null, phone: after.fields.phone, email: after.fields.email ?? null }, `without ${left}: the contact's own option says the same`)
        w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
      }
    }
  }
  cases[`${type}: only a name and a phone under Overwrite change nothing, and say so`] = async (s, w) => {
    save(w, type)
    const [before, stamp] = [seen(w, type), w.row(`SELECT updated_at FROM ${type} WHERE id=${FIRST}`).updated_at]
    const id = await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 001' }], ROADS.Overwrite()))
    assert.deepEqual([seen(w, type), w.row(`SELECT updated_at FROM ${type} WHERE id=${FIRST}`).updated_at], [before, stamp])
    assert.deepEqual(s.imports.rowsOf(id, 'apply').map((row) => [row.action, row.code]), [['skip', 'contact_import_unchanged']])
  }
  cases[`${type}: two rows of one contact, and a new phone: the address stays with both numbers right`] = async (s, w) => {
    save(w, type)
    const before = seen(w, type)
    await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 001', notes: 'First' }, { name: 'Mina Kept', phone: '012 700 099', notes: 'Second' }], ROADS.Overwrite()))
    const after = seen(w, type)
    assert.deepEqual([after.fields.phone, after.option.phone, after.fields.notes, after.street, after.extra], ['012 700 099', '012 700 099', 'Second', before.street, before.extra])
  }
  cases[`${type}: a gender nobody can read does not erase the saved one`] = async (s, w) => {
    save(w, type)
    const before = seen(w, type)
    await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 001', gender: 'changed note', notes: 'New note' }], ROADS.Overwrite()))
    assert.deepEqual(seen(w, type).fields, { ...before.fields, notes: 'New note' })
  }
  cases[`${type}: "Merge into empty fields" fills what is empty and leaves the rest, the address too`] = async (s, w) => {
    save(w, type, FIRST, { gender: '', notes: '' })
    const before = seen(w, type)
    w.exec(`UPDATE ${type} SET address=json_remove(address,'$[0].${HOME[type]}')${type === 'delivery_contacts' ? ', area=NULL' : ''} WHERE id=${FIRST}`)
    await run(s, file(type, [{ name: 'Mina Kept', ...FILE[type] }], { conflictMode: 'merge', fieldRules: {} }))
    const after = seen(w, type)
    assert.deepEqual([after.fields.gender, after.fields.notes, after.street, after.fields.phone, after.extra], ['male', 'New note', FILE[type].address ?? FILE[type].area, before.fields.phone, before.extra])
    for (const column of ['email', 'company', 'contact_person']) assert.equal(after.fields[column], before.fields[column], column)
  }
}
// An older contact: its first option holds other values than its own fields. Each of the two is a saved value of its own.
const OLDER = (type) => option({ label: 'Home', name: 'Bopha', phone: '012 700 009', email: type === 'delivery_contacts' ? null : 'home@example.test', [HOME[type]]: 'Home street 7' })
for (const type of Object.keys(SAVED)) {
  for (const [road, policy, takes] of [
    ['"Merge into empty fields"', { conflictMode: 'merge', fieldRules: {} }, false],
    ['"Keep the existing value on every field"', { conflictMode: 'overwrite', fieldRules: Object.fromEntries([...Object.keys(FILE[type]), 'contact_options'].map((key) => [key, 'keep_existing'])) }, false],
    ['"Overwrite"', ROADS.Overwrite(), true],
  ]) {
    cases[`${type}, ${road}: a first option with other values than the contact's own fields is judged by its own values`] = async (s, w) => {
      save(w, type)
      w.exec(`UPDATE ${type} SET address='${JSON.stringify([OLDER(type), ...EXTRA(type)])}' WHERE id=${FIRST}`)
      const before = w.row(`SELECT * FROM ${type} WHERE id=${FIRST}`)
      await run(s, file(type, [{ name: 'Mina Kept', ...FILE[type] }], policy))
      const after = w.row(`SELECT * FROM ${type} WHERE id=${FIRST}`)
      if (!takes) return assert.deepEqual({ ...after, updated_at: 0 }, { ...before, updated_at: 0 })
      const [first, ...rest] = JSON.parse(after.address)
      // The number, the email and the name in it are somebody else's. The street of a customer or supplier stands nowhere but here.
      assert.deepEqual([first, rest], [{ ...OLDER(type), ...(FILE[type].address ? { address: FILE[type].address } : {}) }, EXTRA(type)])
      for (const column of Object.keys(FILE[type]).filter((name) => name !== 'address')) assert.equal(after[column], FILE[type][column], column)
    }
  }
  cases[`${type}: a file without phone, email and address leaves such a first option as it is, whatever is done with the others`] = async (s, w) => {
    save(w, type)
    w.exec(`UPDATE ${type} SET address='${JSON.stringify([OLDER(type), ...EXTRA(type)])}' WHERE id=${FIRST}`)
    const before = seen(w, type)
    for (const [index, policy] of [ROADS.Overwrite(), { conflictMode: 'merge', fieldRules: { notes: 'use_imported' } }].entries()) {
      await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 001', notes: `Note ${index}` }], policy))
      const after = seen(w, type)
      assert.deepEqual([after.fields.notes, after.street, after.extra, after.option], [`Note ${index}`, before.street, before.extra, before.option])
    }
  }
}
for (const type of Object.keys(SAVED)) {
  // Two people of one office, both saved with its number long ago: `save` gives every contact the same extra options.
  cases[`${type}: a number two saved contacts share already does not stop the file; one the file brings in and another contact has does`] = async (s, w) => {
    save(w, type)
    save(w, type, FIRST + 1, { name: 'Vanna Extra', phone: '012 700 011' })
    const [first, second] = [seen(w, type), seen(w, type, FIRST + 1)]
    for (const [road, policy] of [['Overwrite', ROADS.Overwrite()], ['Merge', { conflictMode: 'merge', fieldRules: { gender: 'use_imported' } }]]) {
      w.exec(`UPDATE ${type} SET gender='female'`)
      const id = await run(s, file(type, [{ name: 'Mina Kept', phone: '012 700 001', gender: 'male' }, { name: 'Vanna Extra', phone: '012 700 011', gender: 'male' }], policy))
      assert.equal(s.imports.jobRow(id).status, 'completed', `${road}: ${s.imports.jobRow(id).last_error}`)
      assert.deepEqual([seen(w, type), seen(w, type, FIRST + 1)], [first, second].map((contact) => ({ ...contact, fields: { ...contact.fields, gender: 'male' } })), road)
    }
    // Between the step and the yes somebody saves a new contact with the number that this file brings in.
    const id = await s.imports.prepare(file(type, [{ name: 'Mina Kept', phone: '012 700 099' }], ROADS.Overwrite()))
    const before = seen(w, type)
    save(w, type, FIRST + 2, { name: 'Third Person', phone: '012 700 099' })
    await s.imports.approve(id).catch(() => {})
    assert.deepEqual(seen(w, type), before, 'a number of somebody else is not taken over')
  }
}
cases['a customer whose address is one plain line keeps it, and the columns of extra options change only what they name'] = async (s, w) => {
  save(w, 'customers')
  w.exec(`UPDATE customers SET address='Old street 1' WHERE id=${FIRST}`)
  await run(s, file('customers', [{ name: 'Mina Kept', phone: '012 700 001', email: 'new@example.test' }], ROADS.Overwrite()))
  const plain = w.row(`SELECT email, address FROM customers WHERE id=${FIRST}`)
  assert.deepEqual([plain.email, plain.address.startsWith('[') ? JSON.parse(plain.address)[0].address : plain.address], ['new@example.test', 'Old street 1'])
  save(w, 'customers', FIRST + 1, { name: 'Vanna Extra', phone: '012 700 011' })
  await run(s, file('customers', [{ name: 'Vanna Extra', phone: '012 700 011', contact_label_1: 'Shop', contact_phone_1: '012 700 002', contact_address_1: 'Shop street 5' }], ROADS.Overwrite()))
  const after = seen(w, 'customers', FIRST + 1)
  assert.deepEqual([after.street, after.fields.phone, after.extra], ['Old street 1', '012 700 011', [option({ label: 'Shop', name: 'Rith', phone: '012 700 002', address: 'Shop street 5' }), ...EXTRA('customers').slice(1)]])
}
cases['a whole set of options in one cell still replaces the set, and a hidden or unreadable value changes nothing'] = async (s, w) => {
  save(w, 'customers')
  const set = [option({ label: 'Home', phone: '012 700 001', email: 'set@example.test', address: 'Set street' })]
  await run(s, file('customers', [{ name: 'Mina Kept', phone: '012 700 001', contact_options: JSON.stringify(set) }], ROADS.Overwrite()))
  const after = seen(w, 'customers')
  assert.deepEqual([after.street, after.fields.email, after.extra], ['Set street', 'set@example.test', []])
  await run(s, file('customers', [{ name: 'Mina Kept', phone: '012 700 001', gender: 'xyz' }], ROADS.Overwrite()))
  assert.equal(seen(w, 'customers').fields.gender, 'female')
}

runImportCases(cases).then(() => console.log('PASS exact import, columns of a contact file'), (error) => { console.error(error); process.exitCode = 1 })
