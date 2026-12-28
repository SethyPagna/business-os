'use strict'
// C-9: a brand, category, unit or supplier written with an accented capital ("LANCÔME") is counted, renamed and removed like
// any other. SQLite's lower() leaves "Ô" alone, so matching happens in JavaScript.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)

function shop() {
  const db = W.build('after')
  W.seed(db, () => db.exec("UPDATE products SET brand='LANCÔME', category='CRÈME', unit='PIÈCE', supplier='ÉTOILE', brands='LANCÔME||Dior' WHERE id=10"))
  return db
}
const row = (db) => W.plain(db.prepare('SELECT name, brand, brands, category, unit, supplier FROM products WHERE id=10').get())

;(async () => {
  const probe = world.load('routes/products.ts').default
  const lookups = async (db, body) => W.call(probe, db, 'POST', '/lookups/replace', body)
  for (const [type, from, to, column] of [['brand', 'LANCÔME', 'Lancome', 'brand'], ['category', 'CRÈME', 'Cream', 'category'], ['unit', 'PIÈCE', 'piece', 'unit'], ['supplier', 'ÉTOILE', 'Etoile', 'supplier']]) {
    const db = shop()
    const impact = await W.call(probe, db, 'GET', `/rename-impact?kind=${type}&from=${encodeURIComponent(from)}&to=${to}`)
    assert.equal(impact.status, 200, JSON.stringify(impact.body))
    assert.equal(impact.body.products_primary, 1, `${type}: the question counts the product`)
    const renamed = await lookups(db, { type, from, to })
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
    assert.equal(row(db)[column], to, `${type}: the product carries the new name`)
    const gone = shop()
    assert.equal((await lookups(gone, { type, from, to: '' })).status, 200)
    assert.ok(!row(gone)[column], `${type}: and removal takes it off`)
    console.log(`PASS ${type}: an accented capital is counted, renamed and removed`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
