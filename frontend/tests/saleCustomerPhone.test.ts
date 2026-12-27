// A sale keeps the phone it was made with (owner, 27 Dec 2026). The screen shows the customer's present number, the one to call, and the number of the sale beside it
// when the two differ; the same number written in another way is not a difference. SaleCustomerPhone is rendered for real, with both language packs.
// Run: node tests/saleCustomerPhone.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { transformSync } from 'esbuild'

const nodeRequire = createRequire(import.meta.url)
const React = nodeRequire('react')
const renderToStaticMarkup = nodeRequire('react-dom/server').renderToStaticMarkup as (node: unknown) => string
const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')

const compiled = transformSync(read('../src/components/sales/SalesListSurface.tsx'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
let pack: Record<string, string> = {}
const mod = { exports: {} as Record<string, unknown> }
new Function('require', 'module', 'exports', compiled)((id: string): unknown => {
  if (id.includes('AppContext')) return { useApp: () => ({ t: (key: string) => pack[key] }) }
  if (id === 'react' || id.startsWith('react/')) return nodeRequire(id)
  return { __esModule: true, default: () => null }
}, mod, mod.exports)

const shown = (language: string, sale: Record<string, unknown>): string => {
  pack = JSON.parse(read(`../src/lang/${language}.json`))
  return renderToStaticMarkup(React.createElement(mod.exports.SaleCustomerPhone, { sale }))
}
const text = (html: string) => html.replace(/<[^>]+>/g, '')

const changed = { customer_phone: '012 555 777', customer_present_phone: '012 999 888' }
assert.equal(text(shown('en', changed)), '012 999 888 (on this sale: 012 555 777)')
assert.equal(text(shown('km', changed)), '012 999 888 (លើការលក់នេះ៖ 012 555 777)')
assert.match(shown('en', changed), /data-copy-value="012 999 888"/, 'a copy takes the present number alone')
for (const language of ['en', 'km']) assert.match(shown(language, changed), /<span class="whitespace-nowrap">012 555 777\)<\/span>/, 'no line break inside the old number')

for (const present of ['012 555 777', '012555777', '+855 12 555 777', null, undefined]) {
  const same = text(shown('en', { customer_phone: '012 555 777', customer_present_phone: present }))
  assert.equal(same, present || '012 555 777', `no second number for ${present}`)
}
assert.equal(text(shown('en', { customer_phone: '012 555 777', customer_present_phone: '' })), '(on this sale: 012 555 777)', 'a number removed from the customer is not shown as the present one')
for (const onSale of ['', null]) assert.equal(text(shown('en', { customer_phone: onSale, customer_present_phone: '012 999 888' })), '012 999 888', 'a sale made without a phone shows the present one')

const address = (onSale: string, present: string) => { shown('en', changed); return text(renderToStaticMarkup(React.createElement(mod.exports.SaleCustomerAddress, { onSale, present }))) }
assert.deepEqual([address('Street 5', 'Street 9'), address('Street 9', 'street  9 '), address('', 'Street 9'), address('Street 5', '')],
  ['Street 9 (on this sale: Street 5)', 'street  9 ', 'Street 9', '(on this sale: Street 5)'], 'an open sale shows the present address first')

// The rows are there when either value is, and the address of today only where the server sends it (a sale that still waits).
const list = read('../src/components/sales/SalesListSurface.tsx')
assert.equal((list.match(/\{sale\.customer_phone\?\.trim\(\) \|\| sale\.customer_present_phone\?\.trim\(\) \? /g) || []).length, 2, 'both layouts of the list')
const detail = read('../src/components/sales/SaleDetailModal.tsx')
assert.match(detail, /\{sale\.customer_phone \|\| sale\.customer_present_phone \? <DetailRow/)
assert.match(detail, /value=\{customerAddress\}>\s+\{presentAddress != null && \(presentAddress \|\| customerAddress\) \? <SaleCustomerAddress onSale=\{customerAddress\} present=\{presentAddress\} \/> : null\}/)
console.log('PASS the present number is shown, with the number of the sale beside it only when it differs')
