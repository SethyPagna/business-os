// A contact file written by our own export can be imported again, whatever language it was written in.
//
// Run: node tests/contactImportHeadings.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { importColumnOf, readableContactFile } from '../src/components/contacts/contactImportHeadings.ts'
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

for (const [language, pack] of Object.entries(packs)) {
  test(`${language}: the rows keep their values, the time stays the shop's, the shown options are not stored as an address`, () => {
    const headings = ['name', 'phone', 'contact_options_title', 'notes', 'col_added'].map((word) => pack[word])
    const text = `\uFEFF${headings.join(',')}\r\n"Sok, ""Dara""",012345678,[Home] Dara | 012 | St 271,"line 1\nline 2",05/08/2026 10:30\r\nសុខា,,,,\r\n`
    const rows = parseCsvRows(readableContactFile(text)) as Array<Record<string, unknown>>
    assert.equal(rows.length, 2)
    assert.deepEqual([rows[0].name, rows[0].phone, rows[0].notes], ['Sok, "Dara"', '012345678', 'line 1\nline 2'])
    assert.equal(new Date(String(rows[0].created_date)).toISOString(), '2026-08-05T03:30:00.000Z')
    assert.equal(rows[0].contact_options, undefined)
    assert.deepEqual([rows[1].name, rows[1].created_date], ['សុខា', ''])
  })
}

test('options in the form the import stores are still imported under a heading written by hand', () => {
  const stored = '[{"label":"Home","address":"St 271"}]'
  const [row] = parseCsvRows(readableContactFile(`Name,Contact Options\nDara,"${stored.replaceAll('"', '""')}"\n`)) as Array<Record<string, unknown>>
  assert.equal(row.contact_options, stored)
})

test('a file with other headings is not touched', () => {
  for (const text of ['name,phone,contact_options,created_date\nDara,012,"[{""name"":""x""}]",05/08/2026 10:30\n', 'Name;Created\nDara;2026-08-05 03:30:00\n', '']) {
    assert.equal(readableContactFile(text), text)
  }
})
