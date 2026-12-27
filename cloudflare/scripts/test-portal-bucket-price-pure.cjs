'use strict'
// My List saved on a customer's account keeps each row's dollar price, as a number and only as one.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'portal.ts'), 'utf8').replace(/\r\n/g, '\n')
const start = source.indexOf('function sanitizePortalBucketItems(')
assert.ok(start > 0, 'the sanitizer located')
const fn = source.slice(start, source.indexOf('\n}\n', start) + 3)
const sanitize = new Function(`${ts.transpileModule(fn, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}\nreturn sanitizePortalBucketItems`)()

for (const withQty of [true, false]) {
  const rows = [{ id: 1, priceUsd: 12.5 }, { id: 2, priceUsd: 0 }, { id: 3, priceUsd: '12.5' }, { id: 4, priceUsd: -1 }, { id: 5, priceUsd: Infinity }, { id: 6, extra: 'x' }]
  assert.deepEqual(sanitize(rows, 10, withQty).map((item) => item.priceUsd), [12.5, 0, undefined, undefined, undefined, undefined], `withQty ${withQty}`)
}
console.log('PASS the saved list keeps the dollar price of each row')
