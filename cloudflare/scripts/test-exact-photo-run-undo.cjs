'use strict'
// Undo of a photo matching run (exact shop, the real requests) gives a product exactly the photos it had, also the five an
// administrator may give it. New photos stay at three a product.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const CREAM = 105
const FIVE = ['a', 'b', 'c', 'd', 'e'].map((name) => `/uploads/${name}.jpg`)
const NEW = ['v', 'w', 'x', 'y', 'z'].map((name) => `/uploads/${name}.jpg`)
const photos = (w) => [w.row('SELECT image_path AS cover FROM products WHERE id=?', CREAM).cover, w.rows('SELECT image_path AS path FROM product_images WHERE product_id=? ORDER BY sort_order, id', CREAM).map((row) => row.path)]
const give = (w) => {
  w.exec(`UPDATE products SET image_path='${FIVE[0]}' WHERE id=${CREAM}; DELETE FROM product_images WHERE product_id=${CREAM}`)
  FIVE.forEach((path, index) => w.exec(`INSERT INTO product_images(product_id, image_path, sort_order) VALUES(${CREAM}, '${path}', ${index})`))
}
const wire = async (s, as, imagePaths) => {
  const answer = await s.call('POST', '/api/products/wire-images', { changes: [{ productId: CREAM, imagePaths }] }, { as })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
}

const cases = {}
for (const as of ['admin', 'manager']) {
  cases[`${as}: five photos, a run, Undo: the same five in the same order`] = async (s, w) => {
    give(w)
    await wire(s, as, [NEW[0]])
    assert.deepEqual(photos(w), [NEW[0], [NEW[0]]])
    await wire(s, as, FIVE)
    assert.deepEqual(photos(w), [FIVE[0], FIVE])
  }
  cases[`${as}: five photos the product never had are cut to three, also after a run and behind old ones`] = async (s, w) => {
    await wire(s, as, NEW)
    assert.deepEqual(photos(w), [NEW[0], NEW.slice(0, 3)])
    give(w)
    await wire(s, as, [NEW[0]])
    await wire(s, as, [...FIVE.slice(0, 3), NEW[3], NEW[4]])
    assert.deepEqual(photos(w), [FIVE[0], FIVE.slice(0, 3)])
  }
}
runImportCases(cases, { accounts: { manager: { permissions: { products: true, 'products:image': true } } } })
  .then(() => console.log('PASS exact photos, Undo of a run'), (error) => { console.error(error); process.exitCode = 1 })
