// A date typed without its year takes the year nearest to today, on the side the field means: a received, expense or
// shift date has happened, an expiry date is to come. Before this the current year was always taken, so '3112' typed on
// 4 January made an expense eleven months in the future and '0501' on 28 December an expiry that had already passed.
//
// Run: node tests/dateEntryYear.test.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { normalizeDateEntry } from '../src/utils/dateEntry.ts'

const on = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d) }
const iso = (raw: string, today: string, lean?: 'past' | 'future') => normalizeDateEntry(raw, on(today), { lean }).iso

// [typed, today, happened, to come, no side]
const rows: Array<[string, string, string, string, string]> = [
  ['3112', '2027-01-04', '2026-12-31', '2027-12-31', '2026-12-31'],
  ['28/12', '2027-01-04', '2026-12-28', '2027-12-28', '2026-12-28'],
  ['05/01', '2026-12-28', '2026-01-05', '2027-01-05', '2027-01-05'],
  ['0501', '2026-12-31', '2026-01-05', '2027-01-05', '2027-01-05'],
  ['501', '2027-01-01', '2026-01-05', '2027-01-05', '2027-01-05'],
  ['3112', '2026-12-31', '2026-12-31', '2026-12-31', '2026-12-31'],
  ['101', '2027-01-01', '2027-01-01', '2027-01-01', '2027-01-01'],
  ['2812', '2026-12-28', '2026-12-28', '2026-12-28', '2026-12-28'],
  ['2912', '2026-12-28', '2025-12-29', '2026-12-29', '2026-12-29'],
  ['1501', '2026-12-28', '2026-01-15', '2027-01-15', '2027-01-15'],
  ['2802', '2027-01-05', '2026-02-28', '2027-02-28', '2027-02-28'],
  // 29 February: only a leap year has it.
  ['2902', '2026-12-28', '2024-02-29', '2028-02-29', '2028-02-29'],
  ['29/02', '2028-03-01', '2028-02-29', '2032-02-29', '2028-02-29'],
  ['2902', '2028-01-05', '2024-02-29', '2028-02-29', '2028-02-29'],
]
for (const [raw, today, past, future, either] of rows) {
  assert.equal(iso(raw, today, 'past'), past, `${raw} on ${today}, a date that happened`)
  assert.equal(iso(raw, today, 'future'), future, `${raw} on ${today}, a date to come`)
  assert.equal(iso(raw, today), either, `${raw} on ${today}, nearest`)
}
assert.equal(iso('31/12/2027', '2027-01-04', 'past'), '2027-12-31', 'a typed year is kept: the field refuses it, the reader does not change it')
assert.equal(iso('01/06/2025', '2026-12-28', 'future'), '2025-06-01', 'an expiry typed with its year may be past')
assert.equal(normalizeDateEntry('05/01', on('2026-12-28'), { lean: 'future' }).value, '05/01/2027', 'the full date is shown, so the year is seen')
console.log('PASS the year of a date typed without one, around New Year and 29 February')

// Every typed date field says which side of today it means, unless it really has none.
const NO_SIDE: Record<string, string> = {
  'promotions/PromotionsPage.tsx': 'a promotion may start or end on either side of today',
  'catalog/ManagePromotionsModal.tsx': 'the same',
  'catalog/CatalogEditorSurface.tsx': 'announcement start and end',
  'shared/DateEntryInput.tsx': 'passes its own `when` on',
}
const root = new URL('../src/components/', import.meta.url)
const missing: string[] = []
let fields = 0
for (const file of readdirSync(root, { recursive: true }).map((entry) => String(entry).replace(/\\/g, '/')).filter((entry) => entry.endsWith('.tsx'))) {
  const tree = ts.createSourceFile(file, readFileSync(new URL(file, root), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const visit = (node: ts.Node): void => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && /^(DateEntryInput|DateTimeEntryInput)$/.test(node.tagName.getText(tree))) {
      fields += 1
      const names = node.attributes.properties.filter(ts.isJsxAttribute).map((attribute) => attribute.name.getText(tree))
      if (!names.includes('when') && !NO_SIDE[file]) missing.push(`${file}:${tree.getLineAndCharacterOfPosition(node.pos).line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
}
assert.ok(fields >= 15, `the sweep found the date fields (${fields})`)
assert.deepEqual(missing, [], 'a date field that would guess the year without knowing what the date means')
const field = readFileSync(new URL('shared/DateEntryInput.tsx', root), 'utf8')
assert.match(field, /const last = max \?\? \(when === 'past' \? todayStr\(\) : undefined\)/, 'a date that happened is never after the shop\'s today')
assert.match(readFileSync(new URL('shared/DateTimeRangePicker.tsx', root), 'utf8'), /when="past"\s+max="2999-12-31"/, 'a report range may end after today')
console.log('PASS every typed date field says what its date means')
