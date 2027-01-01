// The small marks of a sale (owner, 5 + 20 + 27 Oct 2026): a return that lowered the debt and by how much, a full return a person still has to
// confirm, a sale saved while no shift was open. They read the row alone and change nothing. Run: node tests/saleMarks.test.ts
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

const nodeRequire = createRequire(import.meta.url)
const React = nodeRequire('react')
const { renderToStaticMarkup } = nodeRequire('react-dom/server') as typeof import('react-dom/server')
const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const read = (file: string): string => readFileSync(path.join(src, file), 'utf8').replace(/\r\n?/g, '\n')
const packs = { en: JSON.parse(read('lang/en.json')) as Record<string, string>, km: JSON.parse(read('lang/km.json')) as Record<string, string> }

const file = 'components/sales/StatusBadge.tsx'
const mod = { exports: {} as Record<string, any> }
new Function('require', 'module', 'exports', transformSync(read(file), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code)(
  (id: string) => nodeRequire(id.startsWith('.') ? path.resolve(src, path.dirname(file), id) : id), mod, mod.exports)
const { default: StatusBadge, SaleMarks } = mod.exports

type Row = Record<string, unknown>
const row = (columns: Row): Row => ({ id: 1, total_usd: 30, amount_paid_usd: 0, amount_paid_khr: 0, exchange_rate: 4000, money_precision_version: 1,
  calculated_total_usd: 30, rounding_adjustment_usd: 0, subtotal_usd: 30, return_state: null, return_review_state: null, delivery_pending: 0, status_before_return: null,
  refund_usd: 0, return_owed_reduction_usd: 0, no_open_shift: false, ...columns })
const texts = (html: string): string[] => [...html.matchAll(/<span[^>]*>([^<]+)<\/span>/g)].map((match) => match[1])
const shown = (sale: Row, lang: 'en' | 'km' = 'en') => {
  const t = (key: string) => packs[lang][key] ?? key
  const fmtUSD = (value: number) => `$${value.toFixed(2)}`
  return { chips: texts(renderToStaticMarkup(React.createElement(StatusBadge, { sale, t }))), marks: texts(renderToStaticMarkup(React.createElement(SaleMarks, { sale, t, fmtUSD }))) }
}

const partly = row({ sale_status: 'awaiting_payment', return_state: 'partial', refund_usd: 10, return_owed_reduction_usd: 10 })
assert.deepEqual(shown(partly), { chips: ['Not Paid'], marks: ['Partial Return, debt lowered by $10.00.'] })
const whole = row({ sale_status: 'awaiting_payment', return_state: 'full', refund_usd: 30, return_owed_reduction_usd: 30, return_review_state: 'pending' })
assert.deepEqual(shown(whole), { chips: ['Not Paid'], marks: ['Returned, debt lowered by $30.00.', 'To confirm'] })
assert.deepEqual(shown(whole, 'km'), { chips: ['ប្រាក់ជំពាក់'], marks: ['បានប្រគល់ ប្រាក់ជំពាក់ថយចុះ $30.00។', 'ត្រូវបញ្ជាក់'] })

// 30 sold, 5 paid, all back: 30 is refunded, and only the 25 still owed left the debt. The mark names the 25.
assert.deepEqual(shown(row({ sale_status: 'awaiting_payment', return_state: 'full', amount_paid_usd: 5, refund_usd: 30, return_owed_reduction_usd: 25 })).marks, ['Returned, debt lowered by $25.00.'])

// No amount from the server: the page does not guess one from the refund, and the return stays visible.
assert.deepEqual(shown(row({ sale_status: 'awaiting_payment', return_state: 'partial', refund_usd: 10, return_owed_reduction_usd: undefined })), { chips: ['Not Paid', 'Partial Return'], marks: [] })
assert.deepEqual(shown(row({ sale_status: 'completed', return_state: 'partial', amount_paid_usd: 30, refund_usd: 10 })), { chips: ['Completed', 'Partial Return'], marks: [] })
assert.deepEqual(shown(row({ sale_status: 'completed', return_state: 'partial', amount_paid_usd: 20, refund_usd: 10, return_owed_reduction_usd: 10 })).chips, ['Completed', 'Partial Return'], 'paid since: no debt is left to speak of')

const returned = (columns: Row) => shown(row({ sale_status: 'completed', amount_paid_usd: 30, return_state: 'full', ...columns })).marks
assert.deepEqual(returned({ return_review_state: 'pending' }), ['To confirm'])
assert.deepEqual(returned({ return_review_state: 'confirmed' }), [])
assert.deepEqual(returned({ return_review_state: null }), [], 'a full return from before the mark existed stays unmarked')
assert.deepEqual(returned({ return_review_state: 'pending', sale_status: 'cancelled' }), [])
assert.deepEqual(returned({ return_review_state: 'pending', return_state: 'partial' }), [])

assert.deepEqual(shown(row({ sale_status: 'completed', amount_paid_usd: 30, no_open_shift: true })).marks, ['No shift'])
assert.deepEqual(shown(row({ sale_status: 'completed', amount_paid_usd: 30, no_open_shift: true }), 'km').marks, ['គ្មានវេន'])
assert.deepEqual(shown(row({ sale_status: 'completed', amount_paid_usd: 30 })), { chips: ['Completed'], marks: [] })

// The badge leaves the word Returned to the marks, so every badge of a sale has its marks beside it.
const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length
for (const entry of readdirSync(path.join(src, 'components'), { recursive: true }) as string[]) {
  if (!entry.endsWith('.tsx')) continue
  const text = read(path.join('components', entry))
  assert.equal(count(text, /<SaleMarks sale=\{/g), count(text, /<StatusBadge sale=\{/g), `${entry}: a sale's badge without its marks`)
}
assert.match(read('components/sales/Sales.tsx'), /onConfirmReturn=\{canConfirmReturn \? /, 'who may not confirm does not see the button')

console.log('PASS the marks of a sale: debt lowered, full return to confirm, no open shift')
