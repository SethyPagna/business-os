// Contacts draws rectangles, not pills, and on a phone each directory entry is a two-line row: no initial circle, the phone on the same
// line as the other facts.
//
// Run: node tests/contactCompactRows.test.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

const read = (file: string) => readFileSync(new URL(`../src/components/contacts/${file}`, import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
for (const file of readdirSync(new URL('../src/components/contacts', import.meta.url)).filter((name) => name.endsWith('.tsx'))) {
  assert.doesNotMatch(read(file), /rounded-full (?:bg-(?:amber|emerald|sky|red|slate|gray)-|bg-(?:blue|green|orange)-100 px-)|items-center[^"\n]* rounded-full bg-/, `${file}: a chip is a rectangle`)
}
for (const file of ['CustomersTab.tsx', 'SuppliersTab.tsx', 'DeliveryTab.tsx']) {
  const cards = read(file).split('renderCard=')[1]?.split('pagerHost={pagerHost}')[0] ?? ''
  assert.ok(cards.length > 200, `${file}: the phone rows were found`)
  assert.doesNotMatch(cards, /\bh-9 w-9\b|\bw-9 h-9\b/, `${file}: no initial circle takes a column of the row`)
  assert.match(cards, /px-3 py-2\b/, `${file}: rows are compact`)
  assert.doesNotMatch(cards, /className=[{`"]+card [^"`]*\bp-3\b/, `${file}: rows are compact`)
}
console.log('contactCompactRows: all checks passed')
