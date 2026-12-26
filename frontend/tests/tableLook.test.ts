// Owner A231 (26 Dec): one table look on every staff list. The heading band, its line, the row lines and the frame are written once in
// main.css; a list takes them by class and never paints its own.
//
// Run: node tests/tableLook.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const read = (file: string) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const css = read('styles/main.css')

/** The staff lists. Inventory is not a table: it takes the same style by the list classes. */
const TABLE_LISTS = [
  'components/contacts/shared.tsx', 'components/contacts/ApInvoicesSection.tsx', 'components/contacts/ArInvoicesSection.tsx', 'components/contacts/StockInInvoicesSection.tsx',
  'components/sales/SalesListSurface.tsx', 'components/fees/FeesPage.tsx', 'components/returns/ReturnsListSurface.tsx', 'components/products/StockChangeSection.tsx',
  'components/products/StockInSessionsSection.tsx', 'components/products/surfaces/ProductsListSurface.tsx', 'components/branches/Branches.tsx',
  'components/promotions/PromotionsPage.tsx', 'components/users/Users.tsx',
]
const SHARED = /\b(list-table|table-bordered|dense-data-table)\b/

/** Every className written on a tag of the given names (string or template literal). */
const classesOf = (source: string, tags: string) => [...source.matchAll(new RegExp(`<(?:${tags})\\b[^>]*?className=(?:"([^"]*)"|\\{\`([^\`]*)\`\\})`, 'g'))].map((match) => match[1] ?? match[2] ?? '')

test('the shared style carries the heading band, its line, the names and the row line', () => {
  assert.match(css, /--list-head-bg:\s*#f1f5f9;/)
  assert.match(css, /--list-head-line:\s*#cbd5e1;/)
  assert.match(css, /--list-head-ink:\s*#475569;/)
  assert.match(css, /--list-row-line:\s*#e5e7eb;/)
  const head = css.match(/\n\.list-table thead th,[^{]*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(head, 'one heading rule for every list')
  for (const selector of ['.table-bordered thead th', '.dense-data-table thead th', '.list-head', '[data-reports-hub] table thead th', '[data-reports-fold] table thead th']) assert.ok(head.includes(selector), selector)
  for (const rule of [/background:var\(--list-head-bg\)/, /border-bottom:2px solid var\(--list-head-line\)/, /color:var\(--list-head-ink\)/, /font-size:\.8125rem/, /font-weight:600/, /text-transform:none/]) assert.match(head, rule)
  assert.match(css, /\.table-bordered\.text-sm thead th\s*\{[^}]*font-size:\.875rem/, 'Products (and Users) keep 14px names')
  assert.match(css, /\.list-table tbody td[^{]*\{[^}]*border-bottom:1px solid var\(--list-row-line\)/)
  assert.match(css, /\.list-frame\s*\{[^}]*border:1px solid var\(--list-row-line\)/)
  assert.doesNotMatch(css.match(/\.dense-data-table td \{[^}]*\}/)![0], /#f1f5f9/, 'the faint dense line went to the shared colour')
})

for (const file of TABLE_LISTS) {
  test(`${file}: takes the shared look and draws no heading background or row line of its own`, () => {
    const source = read(file)
    const tables = classesOf(source, 'table')
    assert.ok(tables.length, 'a table was found')
    for (const name of tables) assert.match(name, SHARED, `table: ${name}`)
    for (const name of classesOf(source, 'thead')) assert.doesNotMatch(name, /\bbg-|uppercase|text-\[?\d|text-xs/, `thead: ${name}`)
    for (const name of classesOf(source, 'th')) assert.doesNotMatch(name, /\bbg-/, `th: ${name}`)
    for (const name of classesOf(source, 'tbody')) assert.doesNotMatch(name, /\bdivide-/, `tbody: ${name}`)
    for (const name of classesOf(source, 'tr')) assert.doesNotMatch(name, /\bborder-(t|b)\b|\bborder-(gray|slate|zinc)-/, `tr: ${name}`)
  })
}

test('the Inventory header and rows take the same style by class', () => {
  const rows = read('components/inventory/InventoryCheckListRows.tsx')
  const header = rows.slice(rows.indexOf('export function InventoryCheckListHeader'), rows.indexOf('// ---- Small helpers'))
  assert.match(header, /\blist-head\b/)
  assert.doesNotMatch(header, /\bbg-|text-\[11px\]|border-b-gray/)
  assert.match(rows, /\blist-row\b/)
  assert.doesNotMatch(rows, /border-b-gray-100/, 'no row line colour of its own')
  assert.match(rows, /\blist-frame\b/)
  assert.match(css, /\.list-row\s*\{[^}]*border-bottom:1px solid var\(--list-row-line\)/)
})
