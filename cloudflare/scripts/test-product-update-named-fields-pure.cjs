// PUT /api/products/:id writes named fields only, on the REAL route over every migration: an extra field changes nothing,
// and every field a real caller edits still arrives.
// Run: node scripts/test-product-update-named-fields-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' } })
const raw = h.raw
const run = (sql) => raw.prepare(sql).run({})
const row = () => raw.prepare('SELECT * FROM products WHERE id=100').get({})
// updateRow writes through env.DB with bound statements, which the shared shim's batch reads as unbound.
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const request = async (body) => {
  const res = await h.app.request('http://local/100', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}

seedStockFixture(raw, () => {
  run(`INSERT INTO products(id,name,name_key,name_normalized,barcode,sku,unit,stock_quantity,rfid_confirmed_qty,selling_price_usd,selling_price_khr,special_price_usd,auto_merged_count,cost_price_usd,cost_price_khr,is_active,created_at,updated_at,client_request_id)
    VALUES(100,'Tea','tea','tea','111','S1','pcs',7,3,2,8000,0,0,1,4000,1,'2026-01-01 00:00:00','2026-01-02 00:00:00','original-request')`)
})

const put = async (body) => {
  const res = await request(body)
  assert.equal(res.status, 200, JSON.stringify(res.json))
  return res
}

;(async () => {
  // ---- fields nobody may set through an edit ----
  const before = row()
  assert.equal((await request({ is_active: 0 })).status, 409, 'a status is still refused, as before')
  const extra = {
    id: 999, created_at: '1999-01-01 00:00:00', stock_quantity: 5000, rfid_confirmed_qty: 5000, name_key: 'stolen', name_normalized: 'stolen',
    unit_normalized: 'stolen', brand_compact: 'stolen', is_grouped_cached: 1, auto_merged_count: 9, cost_review_key: 'stolen', special_price_usd: 99,
    special_price_khr: 99, organization_id: 9, version: 9, branch_stock: [{ branch_id: 1, quantity: 50 }], nothing_like_a_column: 'x',
  }
  await put(extra)
  assert.deepEqual(row(), before, 'a body of unnamed fields writes nothing, not even updated_at')
  await put({ ...extra, description: 'Green' })
  const after = row()
  assert.equal(after.description, 'Green')
  for (const column of Object.keys(before)) if (!['description', 'updated_at'].includes(column)) assert.deepEqual(after[column], before[column], column)

  // ---- the editor re-sends the whole row it loaded, with its edits on top ----
  const edited = {
    name: 'Tea Two', barcode: '222', category: 'Drinks', brand: 'Acme', unit: 'box', description: 'Black', tag_label: 'New', supplier: 'Mill',
    selling_price_usd: 3, selling_price_khr: 12000, wholesale_price_usd: 2.5, wholesale_price_khr: 10000, cost_price_usd: 1.5, cost_price_khr: 6000,
    discount_enabled: 1, discount_type: 'percent', discount_percent: 10, discount_amount_usd: 0.5, discount_amount_khr: 2000, discount_label: 'Sale',
    discount_badge_color: '#112233', discount_starts_at: '2026-12-01', discount_ends_at: '2026-12-31',
    low_stock_threshold: 4, out_of_stock_threshold: 1, expiry_date: '2027-01-01', expiry_alert_days: 20,
  }
  const { sku: _sku, parent_id: _parent, is_group: _group, ...formRow } = row() // ProductForm strips these three
  await put({ ...formRow, ...edited,userId: 1, userName: 'Owner', expectedUpdatedAt: row().updated_at, client_request_id: 'edit-request-1' })
  const saved = row()
  for (const [column, value] of Object.entries(edited)) assert.equal(saved[column], value, column)
  assert.equal(saved.created_at, '2026-01-01 00:00:00')
  assert.equal(saved.stock_quantity, 7)
  assert.equal(saved.client_request_id, 'original-request', 'the request id of an edit is not stored on the row')
  assert.equal(saved.name_normalized, 'tea two', 'search columns follow the name')

  // ---- the bulk editor, Promotions, other named fields, the image-only view (Undo/Redo: test-product-undo-restore-pure) ----
  await put({ category: 'Bulk', unit: 'pcs', supplier: 'Mill', brand: 'Bulk Brand', low_stock_threshold: 9, updated_at: row().updated_at, expectedUpdatedAt: row().updated_at, userId: 1, userName: 'Owner' })
  assert.deepEqual(['category', 'unit', 'brand', 'low_stock_threshold'].map((c) => row()[c]), ['Bulk', 'pcs', 'Bulk Brand', 9])
  await put({ expectedUpdatedAt: row().updated_at, discount_enabled: 0, discount_type: 'fixed', discount_percent: 0, discount_amount_usd: 1, discount_amount_khr: 4000, discount_label: '', discount_badge_color: '#000000', discount_starts_at: null, discount_ends_at: null })
  assert.deepEqual(['discount_type', 'discount_amount_usd', 'discount_badge_color'].map((c) => row()[c]), ['fixed', 1, '#000000'])
  await put({ sku: 'S2', custom_fields: '{"a":1}', purchase_price_usd: 2, cost_price_usd: 2, image_gallery: [], image_path: null, userId: 1, userName: 'Owner' })
  assert.deepEqual(['sku', 'custom_fields', 'cost_price_usd', 'purchase_price_usd'].map((c) => row()[c]), ['S2', '{"a":1}', 2, 2])
  run("UPDATE products SET image_path='/uploads/a.jpg' WHERE id=100")
  await put({ image_path: null })
  assert.ok(!row().image_path)

  // A client-built price plan is still refused, not silently dropped.
  assert.equal((await request({ _product_money_write_plan: {} })).status, 400)

  // ---- every field the editor's form holds is named ----
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8')
  const route = read('cloudflare/src/routes/products.ts')
  const listed = (name) => [...route.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\n\\]\\)`))[1].replace(/\/\/.*$/gm, '').matchAll(/'([A-Za-z_]+)'/g)].map((m) => m[1])
  const named = new Set([...listed('PRODUCT_EDIT_CONTROL_KEYS'), ...listed('PRODUCT_UPDATE_FIELDS')])
  const form = read('frontend/src/components/products/forms/ProductForm.tsx').match(/interface ProductFormState[^{]*\{([\s\S]*?)\r?\n\}/)[1]
  const notWritten = new Set(['stock_quantity', 'received_date', 'branch_stock', 'branch_id'])
  for (const [, field] of form.matchAll(/^ {2}(\w+)\?:/gm)) assert.ok(named.has(field) || notWritten.has(field), `ProductForm field ${field} is named`)
  const snapshot = read('frontend/src/components/products/helpers/productWriteHelpers.ts').match(/export function buildProductWritePayload[\s\S]*?\r?\n\}/)[0]
  for (const [, field] of snapshot.matchAll(/^ {4}(\w+):/gm)) assert.ok(named.has(field), `Undo field ${field} is named`)
  console.log('PASS product edit writes named fields only')
})().catch((error) => { console.error(error); process.exit(1) })
