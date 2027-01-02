'use strict'
// GET /api/products/filters: the dropdown lists (brands, categories, units, suppliers, tags) are one scan, folded by lower(trim) in SQL. The answer must equal what the
// per-field statements it replaced answered; those statements are run directly here as the oracle.
//   - lists folded by lower(trim) (MIN of each group, ordered by its lower case), an empty and a NULL value left out, an inactive product left out;
//   - the unfiltered request and a category filter (the other lists obey it, the category list ignores its own value).
// Run: node scripts/test-products-filters-one-scan-native.cjs
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')

const h = createProductsRouteHarness()
h.setUser({ id: 1, username: 'tester', name: 'Test User', role_code: 'admin', role_id: 1, permissions: '{}', organization_id: null, is_active: 1 })
const PERMIT_ON = "INSERT OR REPLACE INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch';"
const PERMIT_OFF = "DELETE FROM system_flags WHERE key='stock_transaction_permit';"
const permit = (sql) => h.raw.db.exec(`${PERMIT_ON} ${sql}; ${PERMIT_OFF}`)

permit(`INSERT OR IGNORE INTO branches(id,name,is_default,is_active) VALUES(1,'Shop',1,1),(2,'Store',0,1);
  INSERT INTO products(id,name,name_key,barcode,unit,brand,category,supplier,tag_label,is_active,is_group,stock_quantity) VALUES
   (1,'Apple Serum','apple serum','b1','pcs','Brand 7','Cat A','Sup One','new',1,0,0),
   (2,'apple Cream','apple cream','b2','PCS ','  brand 7','cat a','sup one',NULL,1,0,0),
   (3,'Banana Balm','banana balm','b3',' box','BRAND 7','  Cat B','Sup Two','NEW',1,0,0),
   (4,'Cherry Oil',NULL,'b4','pcs','Zed',NULL,'','sale',1,0,0),
   (5,'  Date Gel','date gel','b5','','   ','Cat C',NULL,'',1,0,0),
   (6,'Elder Mask','elder mask','b6','pcs',NULL,'Cat A','Sup One','sale',1,0,0),
   (7,'Ghost Lotion','ghost lotion','b7','ghosts','Ghost','Ghost Cat','Ghost Sup','ghost',0,0,0),
   (8,'Fig Toner','fig toner','b8','pcs','Brand 7','Cat A','Sup One','new',1,0,5),
   (9,'Group Head','group head','b9','pcs','Zed','Cat A','Sup One','new',1,1,0),
   (10,'Grape Lot','grape lot','b10','pcs','Lot Brand','Cat A','Sup One','new',1,0,0),
   (11,'Honey Damaged','honey damaged','b11','pcs','Dam Brand','Cat A','Sup One','new',1,0,0),
   (12,'Iris Branch','iris branch','b12','pcs','Branch Brand','Cat A','Sup One','new',1,0,0),
   (13,'Jade Zero Rows','jade zero rows','b13','pcs','Zero Brand','Cat Z','Sup One','new',1,0,0);
  INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES (12,1,2),(13,1,0),(13,2,0),(10,1,0);
  INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,batch_number,unit_cost_usd,is_active) VALUES (1,10,'A','A','2026-10-01',1,2,1),(2,13,'B','B','2026-10-01',1,2,1);
  INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES (1,1,5),(2,1,0);
  INSERT INTO damaged_stock_lots(product_id,branch_id,quantity,quantity_remaining) VALUES (11,1,3,3),(13,1,3,0)`)

permit(`INSERT INTO products(id,name,name_key,barcode,unit,brand,category,supplier,tag_label,is_active,is_group,stock_quantity) VALUES
   (14,'កន្ត្រក់ ក្រែម','កន្ត្រក់ ក្រែម','b14','កញ្ចប់','ម៉ាក ១','ថែរក្សាស្បែក','ក្រុមហ៊ុន ក','ថ្មី',1,0,0),
   (15,' កន្ត្រក់ ក្រែម ២','កន្ត្រក់ ក្រែម ២','b15','កញ្ចប់ ','ម៉ាក ១ ','ថែរក្សាស្បែក ','ក្រុមហ៊ុន ក','ថ្មី ',1,0,0),
   (16,'Khmer Mix','khmer mix','b16','pcs','ម៉ាក ២','Cat A','ក្រុមហ៊ុន ខ','new',1,0,0);
  INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES (14,1,4),(15,2,6),(16,1,0),(16,2,3)`)

const all = (sql, params = []) => h.raw.db.prepare(sql).all(...params)
const get = async (path) => { const r = await h.request('GET', path); assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`); return r.json }

// the statements the route used to run, per facet
const oldFacet = (field, extra = '', join = '') => all(`SELECT MIN(trim(p.${field})) AS value FROM products p ${join} WHERE p.is_active = 1${extra} AND trim(COALESCE(p.${field}, '')) <> '' GROUP BY lower(trim(p.${field})) ORDER BY lower(value) ASC`).map((r) => r.value)
const catFilter = " AND lower(trim(COALESCE(p.category, ''))) = 'cat a'"
const categoryIs = (value) => ` AND lower(trim(COALESCE(p.category, ''))) = '${value.toLowerCase().replace(/'/g, "''")}'`
const BRANCH_JOIN = (branchId) => `LEFT JOIN branch_stock selected_bs ON selected_bs.product_id = p.id AND selected_bs.branch_id = ${branchId}`
const IN_STOCK_AT_BRANCH = ' AND COALESCE(selected_bs.quantity, 0) > COALESCE(p.out_of_stock_threshold, 0)'
const oldInitials = (extra = '', join = '') => all(`SELECT upper(substr(trim(p.name), 1, 1)) AS initial, COUNT(DISTINCT COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT))) AS count FROM products p ${join} WHERE p.is_active = 1${extra} AND trim(COALESCE(p.name, '')) <> '' GROUP BY upper(substr(trim(p.name), 1, 1)) ORDER BY initial ASC`).map((r) => ({ initial: r.initial, value: r.initial, label: r.initial, count: r.count }))

let passed = 0
const check = async (name, fn) => { try { await fn(); passed += 1; console.log('PASS', name) } catch (error) { console.log('FAIL', name, '\n  ', String(error.message).split('\n').join('\n   ')); process.exitCode = 1 } }

async function main() {
  await check('the fixture separates a wrong fold: Brand 7 / brand 7 / BRAND 7 are one option, the old plain DISTINCT would give three', async () => {
    assert.deepEqual(oldFacet('brand').filter((v) => v.toLowerCase() === 'brand 7'), ['BRAND 7'], 'the oracle keeps one option, the binary MIN of the group')
    assert.equal(all("SELECT COUNT(DISTINCT trim(brand)) n FROM products WHERE lower(trim(brand)) = 'brand 7'")[0].n, 3)
    assert.ok(!oldFacet('brand').includes('Ghost'), 'an inactive product contributes nothing')
  })

  await check('filters, no filter: every list and the initials equal the old statements', async () => {
    const body = await get('/filters')
    assert.deepEqual(body.brands, oldFacet('brand'))
    assert.deepEqual(body.categories, oldFacet('category'))
    assert.deepEqual(body.units, oldFacet('unit'))
    assert.deepEqual(body.suppliers, oldFacet('supplier'))
    assert.deepEqual(body.tags, oldFacet('tag_label'))
    assert.deepEqual(body.initials, oldInitials())
    assert.ok(body.brands.length >= 5 && body.units.length >= 2 && body.tags.length >= 2)
  })

  await check('filters, category filter: the brand, unit, supplier and tag lists obey it, the category list ignores its own value', async () => {
    const body = await get('/filters?category=Cat%20A')
    assert.deepEqual(body.brands, oldFacet('brand', catFilter))
    assert.deepEqual(body.units, oldFacet('unit', catFilter))
    assert.deepEqual(body.suppliers, oldFacet('supplier', catFilter))
    assert.deepEqual(body.tags, oldFacet('tag_label', catFilter))
    assert.deepEqual(body.categories, oldFacet('category'), 'the category list ignores its own filter')
    assert.deepEqual(body.initials, oldInitials(catFilter))
    assert.notDeepEqual(body.brands, oldFacet('brand'), 'the filter changes the brand list, so equality is not two copies of the unfiltered one')
  })

  const KHMER_CATEGORY = 'ថែរក្សាស្បែក'
  const sameLists = (body, extra, join, label) => {
    for (const [key, field] of [['brands', 'brand'], ['units', 'unit'], ['suppliers', 'supplier'], ['tags', 'tag_label']]) assert.deepEqual(body[key], oldFacet(field, extra, join), `${label}: ${key}`)
    assert.deepEqual(body.initials, oldInitials(extra, join), `${label}: initials`)
  }

  await check('Khmer values: two rows that differ only by trailing spaces are one option in every list, the initials count both names, and equal the old statements', async () => {
    assert.equal(all("SELECT COUNT(DISTINCT brand) n FROM products WHERE trim(brand) = 'ម៉ាក ១'")[0].n, 2, 'a plain DISTINCT would list the Khmer brand twice')
    const body = await get('/filters')
    assert.equal(body.brands.filter((v) => v === 'ម៉ាក ១').length, 1)
    assert.ok(body.categories.includes(KHMER_CATEGORY) && body.units.includes('កញ្ចប់') && body.suppliers.includes('ក្រុមហ៊ុន ក') && body.tags.includes('ថ្មី'))
    assert.deepEqual(body.categories, oldFacet('category'))
    sameLists(body, '', '', 'unfiltered')
    assert.equal(body.initials.find((i) => i.initial === 'ក').count, 2)
  })

  await check('Khmer category filter: the other lists narrow to it, the category list ignores its own value', async () => {
    const body = await get(`/filters?category=${encodeURIComponent(KHMER_CATEGORY)}`)
    sameLists(body, categoryIs(KHMER_CATEGORY), '', 'khmer category')
    assert.deepEqual(body.categories, oldFacet('category'))
    assert.deepEqual(body.brands, ['ម៉ាក ១'])
    assert.notDeepEqual(body.brands, oldFacet('brand'))
  })

  await check('POS / branch request (branchId + stockState + surface=pos): every list is read through the branch row, equal to the old statements, and the branch changes the answer', async () => {
    const at1 = await get('/filters?branchId=1&stockState=in_stock&surface=pos')
    sameLists(at1, IN_STOCK_AT_BRANCH, BRANCH_JOIN(1), 'branch 1 in stock')
    const at2 = await get('/filters?branchId=2&stockState=in_stock&surface=pos')
    sameLists(at2, IN_STOCK_AT_BRANCH, BRANCH_JOIN(2), 'branch 2 in stock')
    assert.notDeepEqual(at1.brands, at2.brands, 'the two branches answer differently, so equality is not one copy')
    assert.notDeepEqual(at1.brands, oldFacet('brand'), 'and both differ from the unfiltered list')
    assert.ok(!at1.brands.includes('ម៉ាក ២') && at2.brands.includes('ម៉ាក ២'), 'a product stocked only in branch 2 appears only there')
  })

  await check('POS / branch request with a Khmer category: the branch and the category narrow together', async () => {
    const body = await get(`/filters?branchId=1&stockState=in_stock&surface=pos&category=${encodeURIComponent(KHMER_CATEGORY)}`)
    sameLists(body, categoryIs(KHMER_CATEGORY) + IN_STOCK_AT_BRANCH, BRANCH_JOIN(1), 'branch 1 khmer category')
    assert.deepEqual(body.brands, ['ម៉ាក ១'])
    const other = await get(`/filters?branchId=2&stockState=in_stock&surface=pos&category=${encodeURIComponent(KHMER_CATEGORY)}`)
    sameLists(other, categoryIs(KHMER_CATEGORY) + IN_STOCK_AT_BRANCH, BRANCH_JOIN(2), 'branch 2 khmer category')
  })

  await check('a branch with no stock term does not narrow any list (the lists are the unfiltered ones)', async () => {
    const body = await get('/filters?branchId=1&surface=pos')
    sameLists(body, '', '', 'branch only')
    assert.deepEqual(body, await get('/filters'))
  })

  await check('filters answer in one scan of the five lists: the dropdown statement is one, not five', async () => {
    const seen = []
    const real = h.raw.batch.bind(h.raw)
    h.raw.batch = (items) => { for (const item of items) seen.push(String(item.sql ?? item)); return real(items) }
    try { await get('/filters') } finally { h.raw.batch = real }
    assert.equal(seen.filter((s) => /MIN\(trim\(p\.(brand|category|unit|supplier|tag_label)\)\)/.test(s)).length, 0, 'no per-field statements')
    assert.equal(seen.filter((s) => /json_group_array\(DISTINCT trim\(p\.brand\)\)/.test(s)).length, 1)
    assert.equal(seen.filter((s) => /FROM products p/.test(s)).length, 1, 'the initials come from the same scan')
  })

  await check('a product without a name: its brand is listed, it adds no initial, and no NULL or empty initial is answered', async () => {
    permit(`INSERT INTO products(id,name,name_key,barcode,unit,brand,category,supplier,tag_label,is_active,is_group,stock_quantity) VALUES (17,'   ','','b17','pcs','Nameless Brand','Cat A','Sup One','new',1,0,0)`)
    for (const query of ['?unit=pcs', '?unit=pcs&branchId=1']) {
      const body = await get('/filters' + query)
      assert.ok(body.brands.includes('Nameless Brand'), query)
      assert.deepEqual(body.initials, oldInitials(" AND lower(trim(COALESCE(p.unit, ''))) = 'pcs'"), query)
      assert.ok(body.initials.every((i) => i.initial), query)
    }
  })

  console.log(`\n${process.exitCode ? 'RED' : 'GREEN'} products filters one scan native: ${passed} checks passed`)
}
main().catch((error) => { console.error(error); process.exit(1) })
