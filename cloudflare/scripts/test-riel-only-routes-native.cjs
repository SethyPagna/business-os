// Real routes (the whole Worker): a riel change on the whole catalogue leaves out products with no dollar price; a rename that
// merges a riel-only product is never "merged and refused"; the Undo flag does not give anyone the right to change prices.
'use strict'
const assert = require('node:assert/strict')
const { createExactWorld } = require('./harness/exact-world.cjs')

async function main() {
  const world = await createExactWorld({ accounts: { noprice: { permissions: { products: true, 'products:price': false } } } })
  const make = async (name, barcode) => {
    const made = await world.send('POST', '/api/products', { name, barcode, selling_price_usd: 5, selling_price_khr: 20500 })
    assert.equal(made.status, 200, made.text)
    return world.row('SELECT id FROM products WHERE name = ?', name).id
  }
  const rielOnly = (id) => world.raw.prepare('UPDATE products SET selling_price_usd = 0, selling_price_khr = 20000, wholesale_price_usd = 0, wholesale_price_khr = 0 WHERE id = ?').run(id)
  const row = (id) => world.row('SELECT is_active, selling_price_usd AS usd, selling_price_khr AS khr, updated_at FROM products WHERE id = ?', id)

  await world.run(async () => {
    const priced = await make('Priced', '8850000000101')
    const none = await make('No price', '8850000000102')
    world.raw.prepare('UPDATE products SET selling_price_usd = 0, selling_price_khr = 0 WHERE id = ?').run(none)
    const body = { direction: 'increase', amount: 500, fields: ['selling_price_khr'], client_request_id: 'riel_skip_request_1' }
    const preview = await world.send('POST', '/api/products/bulk-price-adjust', { ...body, preview: true })
    assert.deepEqual([preview.json.count, preview.json.skipped, preview.json.skipped_reason], [1, 1, 'no_usd_price'], preview.text)
    for (const replayed of [false, true]) {
      const done = await world.send('POST', '/api/products/bulk-price-adjust', body)
      assert.deepEqual([done.status, done.json.changed, done.json.skipped, done.json.replayed], [200, 1, 1, replayed], done.text)
    }
    assert.deepEqual([row(priced).khr, row(none).khr], [21000, 0])
    console.log('PASS a riel change leaves out and counts a product with no dollar price')
  })

  await world.run(async () => {
    const from = await make('Gloss old', '8850000000201')
    const onto = await make('Gloss', '8850000000201')
    rielOnly(from)
    const before = [row(from), row(onto)]
    const answer = await world.send('PUT', `/api/products/${from}`, { name: 'Gloss', barcode: '8850000000201', selling_price_usd: 0, selling_price_khr: 20000, expectedUpdatedAt: before[0].updated_at })
    const merged = row(from).is_active === 0
    if (answer.status === 200) assert.ok(merged, answer.text)
    else assert.deepEqual([row(from), row(onto)], before, `refused (${answer.status}) but something changed`)
    assert.equal(answer.status, 200, answer.text)
    assert.equal(answer.json.merged_into, onto)
    assert.equal(row(onto).usd, 5, 'the twin keeps its dollar price')
    console.log('PASS a rename that merges a riel-only product is done and answered as done')
  })

  await world.run(async () => {
    const id = await make('Balm', '8850000000301')
    const before = row(id)
    const refused = await world.send('PUT', `/api/products/${id}`, { name: 'Balm', selling_price_usd: 0, selling_price_khr: 20000, restore_prices: true, expectedUpdatedAt: before.updated_at }, { as: 'noprice' })
    assert.equal(refused.status, 403, refused.text)
    assert.equal(refused.json.code, 'product_price_edit_required')
    assert.deepEqual(row(id), before)
    console.log('PASS the Undo flag does not let a person without the price right change a price')
  })
  await world.run(async () => {
    await make('Serum', '8850000000401')
    const variant = { name: 'Serum sample', barcode: '8850000000402', selling_price_usd: 0, wholesale_price_usd: 0, wholesale_price_khr: 0 }
    // What the window used to send (the parent's riel price) is refused; with the riel price from the typed dollars it saves.
    const kept = await world.send('POST', '/api/products/variant', { ...variant, selling_price_khr: 20500, client_request_id: 'variant_request_kept_1' })
    assert.equal(kept.json.code, 'product_price_needs_usd', kept.text)
    const free = await world.send('POST', '/api/products/variant', { ...variant, selling_price_khr: 0, client_request_id: 'variant_request_free_1' })
    assert.equal(free.status, 200, free.text)
    console.log('PASS a variant at 0 dollars and 0 riel is saved')
  })
  await world.run(async () => {
    // Four products, selling and wholesale riel together: a product is left out only when nothing of it changes.
    const ids = []
    for (const [index, name] of ['One', 'Two', 'Three', 'Four'].entries()) ids.push(await make(name, `885000000050${index}`))
    const set = (id, usd, wholesale) => world.raw.prepare('UPDATE products SET selling_price_usd = ?, wholesale_price_usd = ?, wholesale_price_khr = 0 WHERE id = ?').run(usd, wholesale, id)
    set(ids[0], 5, 4); set(ids[1], 5, 0); set(ids[2], 5, 0); set(ids[3], 0, 0)
    const body = { direction: 'increase', amount: 500, fields: ['selling_price_khr', 'wholesale_price_khr'], client_request_id: 'riel_skip_request_4' }
    const preview = await world.send('POST', '/api/products/bulk-price-adjust', { ...body, preview: true })
    assert.deepEqual([preview.json.count, preview.json.skipped], [3, 1], preview.text)
    const done = await world.send('POST', '/api/products/bulk-price-adjust', body)
    assert.deepEqual([done.json.changed, done.json.skipped], [3, 1], done.text)
    console.log('PASS products left out are counted as products, not fields')
  })
  world.dispose()
}
main().catch((error) => { console.error(error); process.exit(1) })
