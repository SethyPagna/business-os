// The small marks of a sale (owner, 5 + 20 + 27 Oct 2026): a full return a person still has to
// confirm. They read the row alone and change nothing. Run: node tests/saleMarks.test.ts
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
  refund_usd: 0, return_owed_reduction_usd: 0, ...columns })
const texts = (html: string): string[] => [...html.matchAll(/<span[^>]*>([^<]+)<\/span>/g)].map((match) => match[1])
const shown = (sale: Row, lang: 'en' | 'km' = 'en') => {
  const t = (key: string) => packs[lang][key] ?? key
  const fmtUSD = (value: number) => `$${value.toFixed(2)}`
  return { chips: texts(renderToStaticMarkup(React.createElement(StatusBadge, { sale, t }))), marks: texts(renderToStaticMarkup(React.createElement(SaleMarks, { sale, t, fmtUSD }))) }
}

const returned = (columns: Row) => shown(row({ sale_status: 'completed', amount_paid_usd: 30, return_state: 'full', ...columns })).marks
assert.deepEqual(returned({ return_review_state: 'pending' }), ['To confirm'])
assert.deepEqual(returned({ return_review_state: 'confirmed' }), [])
assert.deepEqual(returned({ return_review_state: null }), [], 'a full return from before the mark existed stays unmarked')
assert.deepEqual(returned({ return_review_state: 'pending', sale_status: 'cancelled' }), [])
assert.deepEqual(returned({ return_review_state: 'pending', return_state: 'partial' }), [])

assert.deepEqual(shown(row({ sale_status: 'completed', amount_paid_usd: 30 })), { chips: ['Completed'], marks: [] })

// Every badge of a sale has its marks beside it.
const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length
for (const entry of readdirSync(path.join(src, 'components'), { recursive: true }) as string[]) {
  if (!entry.endsWith('.tsx')) continue
  const text = read(path.join('components', entry))
  assert.equal(count(text, /<SaleMarks sale=\{/g), count(text, /<StatusBadge sale=\{/g), `${entry}: a sale's badge without its marks`)
}
assert.match(read('components/sales/Sales.tsx'), /onConfirmReturn=\{canConfirmReturn \? /, 'who may not confirm does not see the button')

console.log('PASS the marks of a sale: full return to confirm')
