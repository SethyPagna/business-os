'use strict'
// The received-date list tells a person who may not see suppliers whether a date has one, never which.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const batches = world.load('routes/batches.ts').default
const { projectSupplier } = world.load('lib/acquisitionCostAccess.ts')
const STAFF = { id: 72, role: 'staff', permissions: JSON.stringify({ inventory: true, 'products:supplier': false }) }

;(async () => {
  for (const [name, known] of [['Acme', true], [null, false], ['  ', false]]) {
    const db = W.build('after')
    W.seed(db, () => db.prepare('UPDATE product_batches SET supplier_name=? WHERE id=600').run([name]))
    const res = await W.call(batches, db, 'GET', '/?productId=10&branchId=1')
    assert.equal(res.status, 200)
    const lot = projectSupplier(res.body, STAFF).batches.find((row) => row.id === 600)
    assert.equal(lot.source_known, known, `supplier ${JSON.stringify(name)}`)
    assert.ok(!('supplier_name' in lot) && !('supplier_id' in lot), 'the supplier itself stays hidden')
  }
  console.log('PASS a received date says whether it has a supplier, not which')
})().catch((error) => { console.error(error); process.exit(1) })
