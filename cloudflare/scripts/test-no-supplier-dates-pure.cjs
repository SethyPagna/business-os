'use strict'
// Owner, 1 Jan 2027: Conflicts lists the received dates without a supplier of ALL products, in pages, reading few rows.
// On the whole Worker: which dates are listed, that pages give every one once and in order, who may ask, that assigning a
// supplier (the existing route) takes them off the list, and that a page walks the supplier index without sorting.
const assert = require('node:assert/strict')
const { createExactWorld } = require('./harness/exact-world.cjs')

async function main() {
  let branch
  const world = await createExactWorld({
    accounts: {
      noSupplier: { permissions: { products: true, contacts_suppliers: false } },
      noConflicts: { permissions: { products: true, contacts_suppliers: true, 'products:merge_duplicates': false } },
    },
    seed(w) {
      branch = w.row('SELECT id FROM branches WHERE is_active=1 ORDER BY id LIMIT 1').id
      const product = w.raw.prepare("INSERT INTO products(id,name,barcode,unit,is_active) VALUES(?,?,?,'pcs',?)")
      for (let id = 100; id < 140; id++) product.run(id, `Item ${id}`, `88${id}`, id === 139 ? 0 : 1)
      w.raw.prepare("INSERT INTO suppliers(id,name) VALUES(5,'Lotus Supply')").run()
      const lot = w.raw.prepare('INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,supplier_id,supplier_name,is_active) VALUES(?,?,?,?,?,?,?,?)')
      const stock = w.raw.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)')
      // 70 dates without a supplier over 35 products, two a product; several share a day, three have none.
      for (let i = 0; i < 70; i++) {
        const day = i < 3 ? null : `2026-${String(1 + (i % 6)).padStart(2, '0')}-10 00:00:00`
        lot.run(1000 + i, 100 + (i >> 1), `n${i}`, `L${i}`, day, null, null, 1)
        stock.run(1000 + i, branch, i % 4)
      }
      // Never listed: a date with a supplier, one that names it in words, one no longer in use, one of a product switched off.
      lot.run(2000, 135, 'has', 'H', '2026-12-01 00:00:00', 5, 'Lotus Supply', 1)
      lot.run(2001, 135, 'words', 'W', '2026-12-02 00:00:00', null, 'A market stall', 1)
      lot.run(2002, 135, 'used', 'U', '2026-12-03 00:00:00', null, null, 0)
      lot.run(2003, 139, 'off', 'O', '2026-12-04 00:00:00', null, null, 1)
    },
  })
  const url = '/api/products/no-supplier-dates'
  const ok = (r) => { assert.equal(r.status, 200, r.text.slice(0, 300)); return r.json }

  const pages = []
  for (let after = ''; ;) {
    const page = ok(await world.send('GET', `${url}${after ? `?after=${encodeURIComponent(after)}` : ''}`))
    pages.push(page.items)
    if (!page.next) break
    after = page.next
    assert.ok(pages.length < 10, 'the pages end')
  }
  assert.deepEqual(pages.map((items) => items.length), [30, 30, 10])
  const all = pages.flat()
  assert.deepEqual(all.map((row) => row.id).sort((a, b) => a - b), Array.from({ length: 70 }, (_, i) => 1000 + i), 'every date without a supplier, once')
  const order = all.map((row) => `${row.quantity > 0 ? 1 : 0}#${row.received_at ?? ''}#${String(row.id).padStart(5, '0')}`)
  assert.deepEqual(order, [...order].sort().reverse(), 'dates with pieces left first, then those with none; in each, newest first and the undated last')
  assert.equal(all.filter((row) => row.quantity > 0).length, 52)
  const first = all.find((row) => row.id === 1005)
  assert.deepEqual([first.product_id, first.product_name, first.barcode, first.quantity, first.lot_code], [102, 'Item 102', '88102', 1, 'L5'])
  assert.deepEqual(ok(await world.send('GET', `${url}?after=${encodeURIComponent('nonsense')}`)).items.length, 30, 'a broken cursor starts from the top')
  console.log('PASS every date without a supplier is listed once, newest first, 30 a page')

  // A page reads on from where the last one stopped: by the index, with no sort and no walk of the whole table.
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'lib', 'noSupplierDates.ts'), 'utf8')
  assert.ok(source.includes('INDEXED BY idx_product_batches_supplier_received'))
  for (const where of ["b.received_at IS NOT NULL AND (b.received_at, b.id) < ('2026-03-10 00:00:00', 1010) AND", 'b.received_at IS NULL AND b.id < 1002 AND']) {
    const plan = world.rows(`EXPLAIN QUERY PLAN SELECT b.id FROM product_batches b INDEXED BY idx_product_batches_supplier_received CROSS JOIN products p ON p.id = b.variant_product_id
      WHERE ${where} b.supplier_id IS NULL AND b.is_active = 1 AND +p.is_active = 1 AND trim(COALESCE(b.supplier_name, '')) = ''
      AND EXISTS (SELECT 1 FROM branch_batch_stock h WHERE h.batch_id = b.id AND h.quantity > 0) ORDER BY b.received_at DESC, b.id DESC LIMIT 31`).map((row) => row.detail).join(' | ')
    assert.match(plan, /SEARCH b USING INDEX idx_product_batches_supplier_received \(supplier_id=\? AND received_at/, plan)
    assert.ok(!/TEMP B-TREE|SCAN/.test(plan), plan)
  }
  console.log('PASS a page seeks in the supplier index and sorts nothing')

  const one = ok(await world.send('GET', `${url}?productId=102`))
  assert.deepEqual([one.items.map((row) => row.id).sort(), one.next], [[1004, 1005], null])
  for (const as of ['noSupplier', 'noConflicts']) assert.equal((await world.send('GET', url, undefined, { as })).status, 403, as)
  assert.equal((await world.send('GET', url, undefined, { as: null })).status, 401)
  console.log('PASS only an account that may see suppliers and Conflicts gets the list')

  const done = ok(await world.send('POST', '/api/products/102/suppliers/backfill', { supplierId: 5, batchIds: [1004, 1005] }))
  assert.equal(done.updated, 2)
  assert.deepEqual(ok(await world.send('GET', `${url}?productId=102`)).items, [])
  const again = ok(await world.send('GET', url)).items.map((row) => row.id)
  assert.ok(!again.includes(1004) && !again.includes(1005))
  console.log('PASS giving a supplier takes those dates off the list')
  world.dispose()
}
main().catch((error) => { console.error(error); process.exit(1) })
