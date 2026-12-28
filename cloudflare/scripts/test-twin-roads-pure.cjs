'use strict'
// A pair marked "Keep both" is two products on every road (owner, 27 Dec 2026), and capitals typed for an accented name find it.
const { createDamagedLineShop, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const WAREHOUSE = 2

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  await world.run(async () => {
    const add = (name, barcode) => world.stockWrite(() => world.row('INSERT INTO products(name,name_key,barcode,unit,selling_price_usd,cost_price_usd,is_active) VALUES(?,lower(?),?,?,5,2,1) RETURNING id', name, name, barcode, 'pcs').id)
    const first = add('Twin Soap', '885001'), second = add('Twin Soap', '885001')
    shop.ok(await shop.call('POST', '/api/batches', { client_request_id: shop.key('a'), product_id: second, branch_id: SHOP, quantity: 5, unit_cost_usd: 2, supplier_name: 'Supplier A' }, { as: 'admin' }), 'stock')
    world.rows("INSERT INTO product_duplicate_dismissals(cluster_type,cluster_value) VALUES('name','twin soap') RETURNING id")
    const moved = await shop.call('POST', '/api/branches/transfer', { client_request_id: shop.key('t'), productId: second, fromBranchId: SHOP, toBranchId: WAREHOUSE, quantity: 2, transfer_provenance_version: 1, note: 'Move', reason: 'Move' }, { as: 'admin' })
    shop.ok(moved, 'transfer')
    const stock = (id, branch) => world.row('SELECT COALESCE(SUM(quantity),0) AS n FROM branch_stock WHERE product_id=? AND branch_id=?', id, branch).n
    assert.deepEqual([stock(first, WAREHOUSE), stock(second, WAREHOUSE), stock(second, SHOP)], [0, 2, 3], 'the pieces stay on their own product')

    // Two deliveries of one day stay two on the other product, each with its own cost and supplier; neither joins a date the
    // product already has at another supplier (A's $3) or another cost (B's $4).
    const into = add('Move Cream', '885004'), from = add('Move Cream', '885004')
    for (const [cost, supplier] of [[3, 'Supplier A'], [4, 'Supplier B']]) {
      shop.ok(await shop.call('POST', '/api/batches', { client_request_id: shop.key('d'), product_id: from, branch_id: SHOP, quantity: 2, unit_cost_usd: cost, supplier_name: supplier }, { as: 'admin' }), supplier)
    }
    for (const [cost, supplier] of [[3, 'Supplier C'], [9, 'Supplier B']]) {
      shop.ok(await shop.call('POST', '/api/batches', { client_request_id: shop.key('e'), product_id: into, branch_id: SHOP, quantity: 1, unit_cost_usd: cost, supplier_name: supplier }, { as: 'admin' }), `held ${supplier}`)
    }
    shop.ok(await shop.call('POST', '/api/branches/transfer', { client_request_id: shop.key('t2'), productId: from, fromBranchId: SHOP, toBranchId: WAREHOUSE, quantity: 4, transfer_provenance_version: 1, note: 'Move', reason: 'Move' }, { as: 'admin' }), 'transfer to the twin')
    const landed = world.rows('SELECT pb.unit_cost_usd AS cost,pb.supplier_name AS supplier,s.quantity AS n FROM product_batches pb JOIN branch_batch_stock s ON s.batch_id=pb.id AND s.branch_id=? WHERE pb.variant_product_id=? ORDER BY pb.unit_cost_usd', WAREHOUSE, into)
    assert.deepEqual(landed.map((row) => [row.cost, row.supplier, row.n]), [[3, 'Supplier A', 2], [4, 'Supplier B', 2]], 'two received dates, as they were')

    const balm = add('Lanc\u00f4me Balm', '885002'), caps = add('CR\u00c8ME DOR\u00c9E', '885003')
    for (const [typed, barcode, id] of [['LANC\u00d4ME BALM', '885002', balm], ['lanco\u0302me balm', '885002', balm], ['Cr\u00e8me Dor\u00e9e', '885003', caps]]) {
      const before = world.row('SELECT COUNT(*) AS n FROM products').n
      const made = await shop.call('POST', '/api/products', { client_request_id: shop.key('n'), name: typed, barcode }, { as: 'admin' })
      shop.ok(made, typed)
      assert.equal(world.row('SELECT COUNT(*) AS n FROM products').n, before, `${typed} is product ${id}, not a second one`)
    }
  })
  console.log('PASS test-twin-roads-pure')
})().catch((error) => { console.error(error); process.exit(1) })
