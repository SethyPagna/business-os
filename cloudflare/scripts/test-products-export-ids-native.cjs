'use strict'
// GET /api/products/search?exportIds=1: the rows of every page of the same list, named once each. Real Worker, every migration.
const assert = require('node:assert/strict')
const H = require('./harness/al_money_native.cjs')

async function main() {
  const h = await H.startWorker()
  try {
    const add = (id, name, brand, stock, extra = {}) => h.db.prepare(
      'INSERT INTO products(id,name,brand,category,stock_quantity,selling_price_usd,is_active,parent_id,barcode,created_at) VALUES(?,?,?,?,?,1,?,?,?,?)')
      .bind(id, name, brand, 'Care', stock, extra.active ?? 1, extra.parent ?? null, extra.barcode ?? null, `2026-12-01 00:00:${String(id % 60).padStart(2, '0')}`).run()
    // Stock is written only under the permit the stock writers take.
    await h.db.prepare("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'").run()
    for (let id = 101; id <= 110; id += 1) await add(id, `Serum ${id}`, id % 2 ? 'Acme' : 'Other', id % 3)
    await add(120, 'Serum 101', 'Other', 4, { barcode: '885001' })
    await add(121, 'Cream', 'Acme', 0)
    await add(122, 'Cream travel size', 'Other', 2, { parent: 121 })
    await add(123, 'Serum gone', 'Acme', 0, { active: 0 })
    await h.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) SELECT id, (SELECT MIN(id) FROM branches), stock_quantity FROM products WHERE id >= 101').run()
    await h.db.prepare("DELETE FROM system_flags WHERE key='stock_transaction_permit'").run()

    const get = async (query) => {
      const res = await h.call('GET', `/api/products/search?${query}`, undefined, query)
      assert.equal(res.status, 200, `${query} ${JSON.stringify(res.body)}`)
      return res.body
    }
    const paged = async (query) => {
      const ids = []
      for (let page = 1, pages = 1; page <= pages; page += 1) {
        const body = await get(`${query}&pageSize=3&page=${page}`)
        pages = body.totalPages
        ids.push(...body.items.map((row) => row.id))
      }
      return ids
    }
    const sorted = (ids) => [...new Set(ids)].sort((a, b) => a - b)
    for (const query of ['sort=name_asc', 'sort=created_desc', 'brand=Acme&sort=name_asc', 'stockState=out&sort=name_asc', 'branchId=1&stockState=in_stock&sort=name_desc',
      'query=serum&sort=name_asc', 'query=cream&sort=name_asc', 'query=885001&sort=name_asc', 'rankIds=121,120&rankTiers=1&sort=name_asc', 'query=nothingatall&sort=name_asc']) {
      const { ids } = await get(`${query}&exportIds=1`)
      assert.equal(new Set(ids).size, ids.length, `${query}: none twice`)
      assert.deepEqual(sorted(ids), sorted(await paged(query)), `${query}: the rows of all the pages`)
    }
    assert.ok((await get('brand=Acme&exportIds=1')).ids.length > 3, 'past the first page')
    const firstPage = (await get('sort=name_asc&page=1&pageSize=3')).items.map((row) => row.id)
    assert.deepEqual((await get('sort=name_asc&exportIds=1')).ids.slice(0, firstPage.length), firstPage, 'in the order of the pages')
    console.log('test-products-export-ids-native: ok')
  } finally { await h.mf.dispose() }
}
main().catch((error) => { console.error(error); process.exit(1) })
