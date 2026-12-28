// A contact file written by our own export can be imported again, whatever language it was written in.
//
// Run: node tests/contactImportHeadings.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { importColumnOf, readableContactFile, replaceRules } from '../src/components/contacts/contactImportHeadings.ts'
import { normalizeCsvKey, parseCsvRows } from '../src/utils/csvImport.ts'

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const packs = { en: JSON.parse(read('lang/en.json')) as Record<string, string>, km: JSON.parse(read('lang/km.json')) as Record<string, string> }
// The column each word of an exported file stands for. `options_shown` is no import column on purpose.
const MEANS: Record<string, string> = {
  name: 'name', membership_number: 'membership_number', phone: 'phone', email: 'email', gender: 'gender', contact_options_title: 'options_shown', notes: 'notes',
  col_added: 'created_date', company: 'company', contact_person: 'contact_person', address: 'address', area_zone: 'area',
}
const wordsOf = (tab: string): string[] => {
  const list = /_EXPORT_COLUMNS = \[([\s\S]*?)\n\] as const/.exec(read(`components/contacts/${tab}.tsx`))
  assert.ok(list, `${tab} lists its columns`)
  return [...list[1].matchAll(/\['\w+', '(\w+)', '[^']+'\]/g)].map((match) => match[1])
}

for (const tab of ['CustomersTab', 'SuppliersTab', 'DeliveryTab']) {
  for (const [language, pack] of Object.entries(packs)) {
    test(`${tab}, ${language}: every heading of the file is a column the import reads`, () => {
      const words = wordsOf(tab)
      assert.ok(words.length >= 7, words.join())
      for (const word of words) assert.equal(importColumnOf(pack[word]) ?? normalizeCsvKey(pack[word]), MEANS[word], `${word}: ${pack[word]}`)
    })
  }
}

test('the import window offers these columns', () => {
  const fields = [...read('components/contacts/ContactImportModal.tsx').matchAll(/fields: \[([^\]]*)\]/g)].map((match) => match[1]).join()
  for (const column of Object.values(MEANS)) assert.equal(fields.includes(`'${column}'`), column !== 'options_shown', column)
})

const read1 = (text: string) => parseCsvRows(readableContactFile(text).text) as Array<Record<string, unknown>>

for (const [language, pack] of Object.entries(packs)) {
  test(`${language}: the rows keep their values, the time stays the shop's, the shown options are not stored as an address`, () => {
    const headings = ['name', 'phone', 'contact_options_title', 'notes', 'gender', 'col_added'].map((word) => pack[word])
    const text = `\uFEFF${headings.join(',')}\r\n"Sok, ""Dara""",012345678,[Home] Dara | 012 | St 271,"line 1\nline 2",${pack.female},05/08/2026 10:30\r\nសុខា,,,,${pack.male},5/8/2026 0:05\r\nVanna,,,,,yesterday\r\n`
    assert.equal(readableContactFile(text).optionsLeftOut, true)
    const rows = read1(text)
    assert.equal(rows.length, 3)
    assert.deepEqual([rows[0].name, rows[0].phone, rows[0].notes], ['Sok, "Dara"', '012345678', 'line 1\nline 2'])
    assert.deepEqual(rows.map((row) => String(row.gender).toLowerCase()), ['female', 'male', ''])
    // The second is what Excel makes of the time when it saves the file; the third is no time at all.
    assert.deepEqual(rows.map((row) => (row.created_date ? new Date(String(row.created_date)).toISOString() : '')), ['2026-08-05T03:30:00.000Z', '2026-08-04T17:05:00.000Z', ''])
    assert.equal(rows[0].contact_options, undefined)
  })
}

test('options in the form the import stores are still imported under a heading written by hand', () => {
  const stored = '[{"label":"Home","address":"St 271"}]'
  const text = `Name,Contact Options\nDara,"${stored.replaceAll('"', '""')}"\n`
  assert.equal(read1(text)[0].contact_options, stored)
  assert.equal(readableContactFile(text).optionsLeftOut, false)
})

test('a file made by hand is not touched, also when one of its headings is a word of ours', () => {
  for (const text of [
    'name,phone,contact_options,created_date\nDara,012,"[{""name"":""x""}]",05/08/2026 10:30\n', 'Name;Created\nDara;2026-08-05 03:30:00\n', '',
    'name,ឈ្មោះ\nDara,\n', 'Name,Added\nDara,12\n', 'Name\tMembership number\nDara\t12\n',
  ]) assert.deepEqual(readableContactFile(text), { text, optionsLeftOut: false }, text)
})

test('replacing keeps what the file does not have, and is refused when it would empty the addresses', () => {
  assert.equal(replaceRules('name,phone\nDara,012\n').refused, true)
  assert.equal(replaceRules(readableContactFile('Name,Phone,Address,Contact options\nDara,012,St 1,[Home] Dara | St 2\n').text).refused, true)
  assert.deepEqual(replaceRules('Name,Phone,Address\nDara,012,St 1\n'), { refused: false, keep: Object.fromEntries(['email', 'gender', 'company', 'contact_person', 'area', 'notes'].map((column) => [column, 'keep_existing'])) })
  assert.deepEqual(replaceRules('name;contact_options;gender\n'), { refused: false, keep: Object.fromEntries(['company', 'notes'].map((column) => [column, 'keep_existing'])) })
  assert.equal(replaceRules('name,contact_label_1,contact_address_1\n').refused, false)
  // Options in numbered columns are the contact options as well: no rule may tell the server to keep the saved ones instead.
  for (const columns of ['name,contact_label_1,contact_address_1', 'name,phone,address,contact_label_1,contact_phone_1,contact_label_2,contact_address_2', 'name,contact_options']) {
    const { keep } = replaceRules(`${columns}\n`)
    assert.deepEqual(['contact_options', 'address'].filter((column) => column in keep), [], columns)
  }
})
