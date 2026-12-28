// Goods that have arrived are never dated ahead: receiveBatchStock refuses before it reads or writes anything.
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const ts = require('typescript')

function load(rel, stubs = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8')
  const out = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', out)(mod.exports, (id) => stubs[id] || {}, mod)
  return mod.exports
}

const batchCode = load('lib/batchCode.ts')
assert.deepEqual(['2027-01-05', '', null].map(batchCode.isStorableDate), [true, true, true])
assert.deepEqual(['05/01/2027', '2027-02-30', '2027-1-5', 'soon'].map(batchCode.isStorableDate), [false, false, false, false])
const { receiveBatchStock } = load('lib/productBatches.ts', { './batchCode': batchCode, './businessDateWindow': { businessToday: () => '2026-12-27' } })

async function main() {
  let reads = 0
  const db = { prepare() { reads += 1; throw new Error('database reached') } }
  const receive = (receivedDate) => receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 1, receivedDate })
  await assert.rejects(receive('29/12/2026'), /cannot be after today/)
  assert.equal(reads, 0)
  for (const allowed of ['28/12/2026', '27/12/2026', '01/01/2020']) await assert.rejects(receive(allowed), /database reached/)
  // A receipt into a chosen lot, and an expiry nothing could read back.
  const chosen = (extra) => receiveBatchStock(db, { productId: 1, branchId: 1, quantity: 1, batchId: 4, ...extra })
  reads = 0
  await assert.rejects(chosen({ expiryDate: '05/01/2027' }), /expiry date cannot be read/)
  assert.equal(reads, 0)
  // Stock into an existing received date is never stopped by that date's own fault.
  await assert.rejects(chosen({ receivedDate: '29/12/2026' }), /database reached/)
  console.log('PASS a received date after tomorrow is refused; tomorrow, today and old dates pass')
}

main().catch((error) => { console.error(error); process.exit(1) })
