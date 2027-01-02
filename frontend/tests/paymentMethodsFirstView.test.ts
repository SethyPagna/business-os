import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The Refunds column groups by the method the SALE was paid with; only Collected total moves a refund to the method it was paid back by.
const source = readFileSync(new URL('../src/components/sales/reports/GroupedReport.tsx', import.meta.url), 'utf8')
const column = source.split('\n').find((line) => line.includes("{ key: 'collected_total_usd'"))!
const shown = column.match(/defaultVisible: ([^,]+),/)![1]
const visible = new Function('options', 'by', `return ${shown}`) as (options: { basis: string }, by: string) => boolean

assert.equal(visible({ basis: 'revenue' }, 'payment_method'), true, 'Payment methods opens with the money each method kept')
assert.equal(visible({ basis: 'revenue' }, 'customer'), false)
assert.equal(visible({ basis: 'collected' }, 'customer'), true)
console.log('PASS paymentMethodsFirstView')
