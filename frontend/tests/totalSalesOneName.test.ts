// One name for one figure: the sales list calls the figure before all discounts "Total sales", as By day does.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
const list = read('components/sales/reports/SalesListReport.tsx')
assert.doesNotMatch(list, /'gross_sales'/)
assert.match(list, /tr\('rpt_total_sales', 'Total sales'\), kind: 'money', value: \(r\) => round4\(r\.gross_sales_usd \+ r\.item_discount_usd\)/)
assert.match(read('components/sales/reports/reportModel.ts'), /gross: \{ key: 'rpt_total_sales'/)
// The Dashboard's Gross sales is the same figure (item discounts added back), so it carries the same Khmer word.
const km = JSON.parse(read('lang/km.json')) as Record<string, string>
assert.equal(km.gross_sales, km.rpt_total_sales)
console.log('PASS Total sales means one figure')
