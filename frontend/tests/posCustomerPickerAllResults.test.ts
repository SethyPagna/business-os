import assert from 'node:assert/strict'
import fs from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

// Owner 10 Nov 2026 (R5): the till's customer picker asks the server for up to 50 matches and showed only the first 6,
// with no way to reach the rest. It now lists every match it received in a short scrolling list, and says so when the
// page is full so the person types more to narrow it.
const pos = fs.readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8')
const en = JSON.parse(fs.readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const km = JSON.parse(fs.readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>

const pageSize = Number(/POS_CUSTOMER_PAGE_SIZE\s*=\s*(\d+)/.exec(pos)?.[1])
assert.equal(pageSize, 50, 'the picker still asks for one page of 50')

const block = pos.slice(pos.indexOf('export function authoritativePosCustomerSuggestions'), pos.indexOf('async function searchPosCustomers'))
assert.doesNotMatch(block, /AUTOCOMPLETE_MAX_RESULTS/, 'the customer picker is not cut to the six-row autocomplete cap')
assert.match(block, /customers\.slice\(0, POS_CUSTOMER_PAGE_SIZE\)/, 'the picker lists everything the server sent, bounded by the page size')

const dropdown = pos.slice(pos.indexOf('{showCustomerDrop && customerSuggestions.length > 0'), pos.indexOf('{active.customer.name && ('))
assert.match(dropdown, /max-h-60 overflow-auto/, 'the list is a short scrolling box, not a clipped one')
assert.doesNotMatch(dropdown, /max-h-32/, 'the old two-row-high box is gone')
assert.match(dropdown, /customerSuggestions\.length >= POS_CUSTOMER_PAGE_SIZE/, 'a full page tells the person to narrow the search')
assert.match(dropdown, /t\('pos_customer_list_capped'\)/, 'the hint is a language-pack text')

for (const [label, pack] of [['en', en], ['km', km]] as const) {
  const text = pack.pos_customer_list_capped
  assert.ok(typeof text === 'string' && text.trim().length > 0, `${label} has the hint`)
  assert.ok(text.includes('{count}'), `${label} hint carries the count`)
}
assert.ok(/[ក-៿]/.test(km.pos_customer_list_capped), 'the km hint is Khmer')

const vite = await createServer({ root: resolve(dirname(fileURLToPath(import.meta.url)), '..'), configFile: false, server: { middlewareMode: true }, plugins: [react()] })
try {
  const module = await vite.ssrLoadModule('/src/components/pos/POS.tsx') as {
    authoritativePosCustomerSuggestions: <T>(rows: T[], resultsQuery?: string, inputQuery?: string) => T[]
  }
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `Customer ${i + 1}`, phone: `012 000 ${String(i).padStart(3, '0')}` }))
  assert.equal(module.authoritativePosCustomerSuggestions(rows(7), 'cus', 'cus').length, 7, 'seven matches show seven rows')
  assert.equal(module.authoritativePosCustomerSuggestions(rows(50), 'cus', 'cus').length, 50, 'fifty matches show fifty rows')
  assert.deepEqual(module.authoritativePosCustomerSuggestions(rows(50), 'cus', 'cus').map((row) => row.id), rows(50).map((row) => row.id), 'in the server order')
  assert.equal(module.authoritativePosCustomerSuggestions(rows(80), 'cus', 'cus').length, 50, 'never more than one page')
  assert.equal(module.authoritativePosCustomerSuggestions(rows(7), 'cus', 'other').length, 0, 'rows of an older query stay hidden')
} finally {
  await vite.close()
}
console.log('posCustomerPickerAllResults ok')
