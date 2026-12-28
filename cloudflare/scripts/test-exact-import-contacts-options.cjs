'use strict'
// Contact files on the exact shop: every column of our own templates is written, or the row says why not.
// A delivery contact has an area; the address of its file is kept beside it as the contact option "Address". A contact has room for
// three options, its own and two more: a row that brings more is refused, not cut.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const OVERWRITE = { source: 'contacts_modal', conflictMode: 'overwrite', fieldRules: {} }
const MERGE = { source: 'contacts_modal', conflictMode: 'merge', fieldRules: {} }
const file = (type, rows, policy = OVERWRITE) => ({ type, policy, csv: `${Object.keys(rows[0]).join(',')}\n${rows.map((row) => Object.values(row).map((value) => `"${value}"`).join(',')).join('\n')}\n` })
async function run(s, job, body = {}) {
  const id = await s.imports.prepare(job)
  let answer = await s.imports.approve(id, body)
  if (answer.status === 409 && answer.json.confirm) answer = await s.imports.approve(id, { ...body, ...answer.json.confirm })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  return id
}
const NAME = 'Rider Kept'
const PHONE = '012 700 001'
function seen(w, type = 'delivery_contacts', name = NAME) {
  const row = w.row(`SELECT * FROM ${type} WHERE name=?`, name)
  return row && { phone: row.phone, area: row.area, stamp: row.updated_at, options: JSON.parse(row.address || '[]').map(({ label, name: person, phone, area, address }) => [label, person, phone, area ?? address]) }
}
const options = (contact) => contact.options
const OWN = ['Default', null, PHONE, 'North']

const cases = {}
cases['a new delivery contact keeps its area and its address'] = async (s, w) => {
  await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, area: 'North', address: 'Street 5' }]))
  assert.deepEqual([seen(w).area, options(seen(w))], ['North', [OWN, ['Address', null, null, 'Street 5']]])
}
cases['an address alone does not become the area'] = async (s, w) => {
  await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, area: '', address: 'Street 5' }]))
  assert.deepEqual([seen(w).area, options(seen(w))], [null, [['Default', null, PHONE, null], ['Address', null, null, 'Street 5']]])
}
cases['the same file once more changes nothing'] = async (s, w) => {
  const rows = [{ name: NAME, phone: PHONE, area: 'North', address: 'Street 5', contact_label_1: 'Shop', contact_name_1: 'Rith', contact_phone_1: '012 700 002', contact_area_1: 'South' }]
  await run(s, file('delivery_contacts', rows))
  const before = seen(w)
  assert.deepEqual(options(before), [OWN, ['Shop', 'Rith', '012 700 002', 'South'], ['Address', null, null, 'Street 5']])
  const id = await run(s, file('delivery_contacts', rows, { ...OVERWRITE, again: 1 }), { same_file: true })
  assert.deepEqual([seen(w), s.imports.rowsOf(id, 'apply').map((row) => row.action)], [before, ['skip']])
}
cases['a saved contact: the address changes alone, a file without the column leaves it, an empty cell asks first'] = async (s, w) => {
  await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, area: 'North', address: 'Street 5', contact_label_1: 'Shop', contact_phone_1: '012 700 002' }]))
  const shop = ['Shop', null, '012 700 002', null]
  await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, address: 'Street 9' }]))
  assert.deepEqual([seen(w).area, options(seen(w))], ['North', [OWN, shop, ['Address', null, null, 'Street 9']]])
  await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, area: 'South' }]))
  assert.deepEqual([seen(w).area, options(seen(w))], ['South', [['Default', null, PHONE, 'South'], shop, ['Address', null, null, 'Street 9']]])
  await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, address: 'Street 11' }], MERGE))
  assert.deepEqual(options(seen(w))[2], ['Address', null, null, 'Street 9'], '"Merge into empty fields" leaves the saved address')
  // New extra options replace the extra ones; the address is a column of its own.
  await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, contact_label_1: 'Depot', contact_phone_1: '012 700 003' }]))
  assert.deepEqual(options(seen(w)).slice(1), [['Depot', null, '012 700 003', null], ['Address', null, null, 'Street 9']])
  const id = await s.imports.prepare(file('delivery_contacts', [{ name: NAME, phone: PHONE, address: '' }]))
  const { emptied } = (await s.call('GET', `/api/import-jobs/${id}/review?page=1`)).json
  assert.deepEqual([emptied?.values, emptied?.rows[0].fields], [1, ['address']])
  assert.equal((await s.imports.approve(id, { empty_cells: 'empty', empty_values: 1 })).status, 200)
  assert.deepEqual(options(seen(w)).slice(1), [['Depot', null, '012 700 003', null]])
}
for (const [type, place] of [['customers', 'address'], ['suppliers', 'address'], ['delivery_contacts', 'area']]) {
  const extra = (count) => Object.fromEntries(Array.from({ length: count }, (_, index) => [[`contact_label_${index + 1}`, `Place ${index + 1}`], [`contact_phone_${index + 1}`, `012 700 01${index}`]]).flat())
  cases[`${type}: a row with more options than a contact holds is refused by its line, new and saved; the other rows go on`] = async (s, w) => {
    const row = (name, phone, count) => ({ name, phone, [place]: 'North', ...extra(3), ...Object.fromEntries(Object.keys(extra(3)).slice(count * 2).map((key) => [key, ''])) })
    const id = await run(s, file(type, [row('Too Many', PHONE, 3), { ...row('Two More', '012 700 021', 2), contact_phone_1: '012 700 031', contact_phone_2: '012 700 032' }]))
    assert.deepEqual(s.imports.rowsOf(id, 'apply').map((line) => [line.action, line.code ?? null]), [['error', 'contact_options_too_many'], ['create', null]])
    assert.equal(seen(w, type, 'Too Many') ?? null, null)
    assert.equal(options(seen(w, type, 'Two More')).length, 3)
    const before = seen(w, type, 'Two More')
    const again = await run(s, file(type, [row('Two More', '012 700 021', 3)]))
    assert.deepEqual([s.imports.rowsOf(again, 'apply')[0].code, seen(w, type, 'Two More')], ['contact_options_too_many', before])
    const { json } = await s.call('GET', `/api/import-jobs/${again}/review?page=1`)
    assert.deepEqual(json.rows[0].params, { count: 4, limit: 3 })
  }
}
cases['a delivery contact without a free place refuses the address by its line'] = async (s, w) => {
  await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, area: 'North', contact_label_1: 'Shop', contact_phone_1: '012 700 002', contact_label_2: 'Depot', contact_phone_2: '012 700 003' }]))
  const before = seen(w)
  const id = await run(s, file('delivery_contacts', [{ name: NAME, phone: PHONE, address: 'Street 5' }]))
  assert.deepEqual([s.imports.rowsOf(id, 'apply')[0].code, seen(w)], ['contact_address_no_place', before])
}
for (const [type, place] of [['customers', 'address'], ['suppliers', 'address'], ['delivery_contacts', 'area']]) {
  cases[`${type}: two rows of one new contact, the ${place} of the second one is not lost`] = async (s, w) => {
    const id = await s.imports.prepare(file(type, [{ name: NAME, phone: PHONE, [place]: '' }, { name: NAME, phone: PHONE, [place]: 'North' }]))
    assert.equal((await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: { 3: { action: 'apply' } } })).status, 200)
    assert.equal((await s.imports.approve(id)).status, 200)
    assert.deepEqual(options(seen(w, type)), [OWN])
  }
}

runImportCases(cases).then(() => console.log('PASS exact import, options of a contact file'), (error) => { console.error(error); process.exitCode = 1 })
