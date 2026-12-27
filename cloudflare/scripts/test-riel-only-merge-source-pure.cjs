// Renaming a riel-only product onto its twin: the merge is written first, so the price rule must not refuse after it.
'use strict'
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'products.ts'), 'utf8').replace(/\r\n/g, '\n')
const branch = source.slice(source.indexOf('delete rest[PRODUCT_MONEY_VERSION]'), source.indexOf('await prepareProductMoneyWrite(c.env, rest, duplicate.id)'))
assert.match(branch, /_price_khr`\]\) > 0 && !\(Number\(rest\[`\$\{kind\}_price_usd`\]\) > 0\)\) \{ delete rest/)
console.log('PASS a rename that merges drops a riel-only price before the money check')
