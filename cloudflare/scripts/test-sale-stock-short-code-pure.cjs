// A plain "Insufficient stock for <name>: requested X, available Y" 409 from sales.ts carries one stable code, so a frozen POS order that hits it is
// released after the receipt check instead of being resent forever. Source-shape pin (no database): every such refusal returns the code, the code
// is distinct from the two retryable stock codes, and the create path (POST /) is one of them.
//
// Run: node scripts/test-sale-stock-short-code-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const CODE = 'insufficient_stock_for_item'
const text = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'sales.ts'), 'utf8').replace(/\r\n/g, '\n')
const lines = text.split('\n')
const shortLines = lines.map((line, index) => ({ line, number: index + 1 })).filter(({ line }) => line.includes('error: `Insufficient stock for '))

let passed = 0
let failed = 0
function check(name, fn) {
  try { fn(); passed += 1; console.log(`PASS ${name}`) } catch (error) { failed += 1; console.log(`FAIL ${name}\n      ${error && error.message}`) }
}

check('sales.ts still has the six plain shortage refusals this pin covers', () => {
  assert.equal(shortLines.length, 6, shortLines.map(({ number }) => number).join(','))
})

check('every plain shortage refusal is a 409 carrying the shared code and keeps its English message', () => {
  for (const { line, number } of shortLines) {
    assert.match(line, /return c\.json\(\{ error: `Insufficient stock for [^`]*: requested \$\{[^}]+\}, available \$\{[^`]*\}`, code: '([a-z_]+)', params: \{[^}]*\} \}, 409\)/, `line ${number}: ${line.trim()}`)
    assert.ok(line.includes(`code: '${CODE}'`), `line ${number} uses ${CODE}`)
  }
})

check('every plain shortage refusal also sends params { product, requested, available } built from the same three values as its English', () => {
  for (const { line, number } of shortLines) {
    const match = line.match(/error: `Insufficient stock for \$\{([^}]+)\}: requested \$\{([^}]+)\}, available \$\{([^}]+)\}`, code: '[a-z_]+', params: \{ product: ([^,]+), requested(?:: ([^,]+))?, available(?:: ([^}]+?))? \} \}, 409\)/)
    assert.ok(match, `line ${number}: ${line.trim()}`)
    assert.deepEqual([match[4], match[5] ?? 'requested', match[6] ?? 'available'].map((part) => part.trim()),[match[1], match[2], match[3]].map((part) => part.trim()), `line ${number}: params use the message's own values`)
  }
})

check('the code is distinct from the retryable stock codes and from the other sale refusals', () => {
  for (const other of ['stock_conflict', 'sale_stock_changed', 'transfer_insufficient_stock']) assert.notEqual(CODE, other)
  assert.equal(text.split(`'${CODE}'`).length - 1, 7, 'used exactly on the six refusals and on the one for a picked received date or damaged stock')
})

check('the create path (app.post("/")) answers a shortage with the code before its write transaction', () => {
  const start = text.indexOf("app.post('/', async (c) => {")
  const end = text.indexOf("app.post('/bulk-status'", start)
  assert.ok(start > 0 && end > start)
  const create = text.slice(start, end)
  const refusal = create.indexOf(`code: '${CODE}'`)
  assert.ok(refusal > 0, 'POST / carries the code')
  assert.ok(refusal < create.indexOf('executeStockTransaction(db, statements'), 'the refusal is answered before the write transaction')
  assert.match(create, /Insufficient stock for \$\{name\}: requested \$\{item\.quantity\}, available \$\{available\}`, code: '/)
})

console.log(`${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
