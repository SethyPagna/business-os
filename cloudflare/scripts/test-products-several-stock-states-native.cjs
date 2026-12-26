// Several stock levels or groups picked at once (the till and Products send "low,out"): the server answers their union.
// Before 26 Dec 2026 it compared the whole string with one word: "low,out" filtered nothing, and "group,standalone" showed groups only.
//
// Run: node scripts/test-products-several-stock-states-native.cjs
const assert = require('node:assert/strict')
const { createInvApp } = require('./harness/inv-app.cjs')

let checks = 0
function check(label, run) { run(); checks++; console.log(`  ok  ${label}`) }

// out 0, low 2 (threshold 3), healthy 9; two rows share the name of a parent, the rest stand alone
const ROWS = [[100, 'Aloe Gel', 0, null], [101, 'Berry Balm', 2, null], [102, 'Cocoa Butter', 9, null], [103, 'Dew Mist', 0, null], [104, 'Eye Pencil', 2, null], [105, 'Face Wash', 9, null], [106, 'Gift Set', 9, null], [107, 'Gift Set Small', 2, 106]]
const app = createInvApp({
  mount: { '/api/products': 'routes/products.ts' },
  seed(raw, seedStockFixture) {
    seedStockFixture(raw.db, () => {
      for (const [id, name, stock, parent] of ROWS) {
        raw.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,parent_id,created_at,updated_at)
          VALUES(?,?,?,?,'Alpha','Face',?,3,5,20000,2,8000,1,?,'2026-09-05 08:00:00','2026-09-05 08:00:00')`).run([id, name, `SKU${id}`, `88500000${id}`, stock, parent])
        raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?)').run([id, stock])
      }
    })
  },
})
const mine = new Set(ROWS.map(([id]) => id))
const ids = async (query) => {
  app.clearCaches()
  const answer = await app.get(`/api/products/search?page=1&pageSize=50&sort=name_asc&${query}`)
  assert.equal(answer.status, 200)
  const body = answer.json
  const items = (body.items || body.products || []).filter((row) => mine.has(Number(row.id)))
  return items.map((row) => Number(row.id)).sort((a, b) => a - b)
}
const union = (...lists) => [...new Set(lists.flat())].sort((a, b) => a - b)

;(async () => {
  const [low, out, healthy, inStock] = [await ids('stockState=low'), await ids('stockState=out'), await ids('stockState=healthy'), await ids('stockState=in_stock')]
  check('the fixture separates the levels', () => { assert.deepEqual([low, out, healthy], [[101, 104, 107], [100, 103], [102, 105, 106]]); assert.deepEqual(inStock, union(low, healthy)) })
  for (const [query, want] of [['low,out', union(low, out)], ['out,low', union(low, out)], ['out,healthy', union(out, healthy)], ['LOW, out', union(low, out)], ['low,low', low], ['low,unknown', low]]) {
    const got = await ids(`stockState=${encodeURIComponent(query)}`)
    check(`stock "${query}" answers the union`, () => assert.deepEqual(got, want))
  }
  const atBranch = await ids('stockState=low,out&branchId=1')
  check('the same at one branch', () => assert.deepEqual(atBranch, union(low, out)))
  const [group, alone, all] = [await ids('groupState=group'), await ids('groupState=standalone'), await ids('')]
  check('groups and standalone split the list', () => { assert.ok(group.length && alone.length); assert.deepEqual(union(group, alone), all) })
  const both = await ids('groupState=group,standalone')
  check('both picked: every product', () => assert.deepEqual(both, all))
  const mixed = await ids('stockState=low,out&groupState=standalone')
  check('with another filter both still hold', () => assert.deepEqual(mixed, union(low, out).filter((id) => alone.includes(id))))
  console.log(`${checks} checks passed`)
  process.exit(0)
})().catch((error) => { console.error(error); process.exit(1) })
