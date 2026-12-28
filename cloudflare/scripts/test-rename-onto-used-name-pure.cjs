'use strict'
// C-4: renaming a category or unit onto a name products already carry joins them. Renaming back would take every one of
// them, so the rename says so and the manager windows offer no Undo. The unit question counts a name products use as existing.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const lookups = world.load('routes/lookups.ts').default, products = world.load('routes/products.ts').default

;(async () => {
  for (const [kind, table, column] of [['category', 'categories', 'category'], ['unit', 'units', 'unit']]) {
    const db = W.build('after')
    W.seed(db, () => {
      db.prepare(`INSERT INTO ${table}(id,name) VALUES(50,'Old name')`).run()
      db.prepare(`UPDATE products SET ${column}='Old name' WHERE id=10`).run()
      db.prepare(`INSERT INTO products(id,name,${column},is_active) VALUES(31,'Other','New name',1)`).run()
    })
    const impact = await W.call(products, db, 'GET', `/rename-impact?kind=${kind}&from=Old%20name&to=new%20NAME`)
    assert.equal(impact.body.target_exists, true, `${kind}: the question says the name is in use`)
    const onto = await W.call(lookups, db, 'PUT', `/${table}/50`, { name: 'New name', cascade: 'carry' })
    assert.equal(onto.status, 200, JSON.stringify(onto.body))
    assert.equal(onto.body.target_in_use, true, `${kind}: joined products that carried the name`)
    const fresh = await W.call(lookups, db, 'PUT', `/${table}/50`, { name: 'Third name', cascade: 'carry' })
    assert.equal(fresh.body.target_in_use, false, `${kind}: a name nobody carries`)
    console.log(`PASS ${kind}: a rename onto a used name says so`)
  }
  for (const window of ['ManageCategoriesModal', 'ManageUnitsModal']) {
    const page = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'products', 'lookups', `${window}.tsx`), 'utf8')
    assert.match(page, /if \(previousSnapshot && !res\?\.merged && !res\?\.target_in_use\) \{/, `${window} offers no Undo then`)
  }
  console.log('PASS neither manager window offers an Undo that would take other products')
})().catch((error) => { console.error(error); process.exit(1) })
