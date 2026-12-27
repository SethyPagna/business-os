// The product details window's branch choice (branchIds) on the REAL routes over every migration: GET /api/batches and the
// products detail-report, sales-detail and supplier-purchases.
// Run: node scripts/test-product-details-branches-pure.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' } })
const raw = h.raw
const batchesApp = h.load('routes/batches.ts').default
const run = (sql) => raw.prepare(sql).run({})

async function get(app, path) {
  const res = await app.request(`http://local${path}`, { method: 'GET' }, { DB: raw }, { waitUntil: () => {}, passThroughOnException: () => {} })
  const text = await res.text()
  return { status: res.status, json: JSON.parse(text), text }
}
const report = (query = '') => get(h.app, `/100/detail-report?endDate=2026-12-31${query}`)
const lots = (query = '') => get(batchesApp, `/?productId=100${query}`)
const ofBranches = (ids) => `&branchIds=${ids}`

seedStockFixture(raw, () => {
  run("INSERT OR REPLACE INTO branches(id,name,is_active) VALUES(1,'One',1),(2,'Two',1),(3,'Closed',0)")
  run("INSERT INTO suppliers(id,name) VALUES(5,'Acme')")
  // id, active, received qty, received branch
  for (const [id, active, received, at] of [[1, 1, 8, 1], [2, 1, 2, 1], [3, 1, 4, 3], [4, 1, 10, 2], [5, 1, 1, null], [6, 0, 0, 2]]) { // 6 is deactivated and empty: hidden everywhere
    run(`INSERT INTO product_batches(id,variant_product_id,batch_key,is_active,received_at,supplier_id,supplier_name,received_quantity,received_branch_id)
      VALUES(${id},100,'k${id}',${active},'2026-10-0${id}',5,'Acme',${received},${at ?? 'NULL'})`)
  }
  for (const [lot, branch, quantity] of [[1, 1, 5], [1, 2, 3], [2, 1, 0], [3, 3, 4], [6, 2, 0]]) {
    run(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(${lot},${branch},${quantity})`)
  }
})
// Sale 1 sells at branches 1 and 2, sale 2 at the closed branch, sale 3 names no branch. One unit of sale 1's branch 2 line came back.
for (const [id, total] of [[1, 30], [2, 10], [3, 40]]) {
  run(`INSERT INTO sales(id,receipt_number,sale_status,subtotal_usd,created_at) VALUES(${id},'S-${id}','completed',${total},'2026-12-0${id === 3 ? 2 : 1} 05:00:00')`)
}
for (const [id, sale, branch, quantity, total] of [[1, 1, 1, 2, 20], [2, 1, 2, 1, 10], [3, 2, 3, 1, 10], [4, 3, null, 4, 40]]) {
  run(`INSERT INTO sale_items(id,sale_id,product_id,quantity,branch_id,total_usd) VALUES(${id},${sale},100,${quantity},${branch ?? 'NULL'},${total})`)
}
run("INSERT INTO returns(id,sale_id,branch_id,status,return_scope) VALUES(1,1,2,'completed','customer')")
run('INSERT INTO return_items(id,return_id,sale_item_id,product_id,quantity,branch_id,total_usd) VALUES(1,1,2,100,1,2,10)')

const perLot = (json) => Object.fromEntries(json.batches.map((lot) => [lot.id, lot.quantity]))
const sold = (json) => json.sales.by_day.reduce((sum, row) => ({ qty: sum.qty + row.qty, usd: sum.usd + row.revenue_usd }), { qty: 0, usd: 0 })

;(async () => {
  // ---- GET /api/batches ----
  const all = (await lots()).json
  assert.deepEqual(perLot(all), { 1: 8, 2: 0, 3: 4, 4: 0, 5: 0 }, 'All: every active date once, summed over every branch, the closed one included')
  assert.deepEqual(all.batches.find((lot) => lot.id === 1).branches, [{ branch_id: 1, branch_name: 'One', quantity: 5 }, { branch_id: 2, branch_name: 'Two', quantity: 3 }])
  assert.equal(all.known_positive_quantity, 12)
  const single = {}
  for (const id of [1, 2, 3]) single[id] = (await lots(ofBranches(id))).json
  assert.deepEqual(perLot(single[1]), { 1: 5, 2: 0 })
  assert.deepEqual(perLot(single[2]), { 1: 3, 4: 0 }, 'a date received at the branch is listed even without a stock row')
  assert.deepEqual(perLot(single[3]), { 3: 4 })
  const two = (await lots(ofBranches('2,1'))).json
  assert.deepEqual(perLot(two), { 1: 8, 2: 0, 4: 0 }, 'two branches: the two single answers together')
  assert.equal(two.known_positive_quantity, single[1].known_positive_quantity + single[2].known_positive_quantity)
  for (const lot of all.batches) assert.equal(lot.quantity, [1, 2, 3].reduce((sum, id) => sum + (perLot(single[id])[lot.id] || 0), 0), `All is the sum of the branches, date ${lot.id}`)
  assert.deepEqual(Object.keys((await lots(`${ofBranches('1')}&onlyAvailable=1`)).json.batches.map((lot) => lot.id)).length, 1)
  assert.deepEqual(perLot((await lots(`&branchId=1${ofBranches('2')}`)).json), perLot(single[2]), 'branchIds wins over branchId')

  const legacy = await lots('&branchId=1')
  assert.deepEqual(Object.keys(legacy.json), ['batches', 'known_positive_quantity'])
  assert.deepEqual(Object.keys(legacy.json.batches[0]), ['id', 'lot_code', 'expiry_date', 'received_at', 'notes', 'is_active', 'batch_number', 'supplier_id', 'supplier_name', 'updated_at', 'quantity', 'source_known'])
  assert.deepEqual(perLot(legacy.json), { 1: 5, 2: 0, 3: 0, 4: 0, 5: 0 }, 'one branch by branchId still lists every active date')
  assert.equal(legacy.json.known_positive_quantity, 5)
  assert.equal((await lots('&branchId=1&branchIds=')).text, legacy.text, 'an empty branchIds changes nothing')
  assert.equal((await lots('&branchId=')).status, 400)

  // With no branch parameter the answer is still ONE product's: its dates and their stock rows are sought by index, never scanned.
  for (const branchIds of [null, [1, 2]]) {
    const plan = []
    const explain = { prepare: (sql) => ({ all: async (params) => { plan.push(...raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((row) => row.detail)); return [] } }) }
    await h.load('lib/productBatches.ts').listBatchesAcrossBranches(explain, 100, branchIds)
    assert.ok(plan.some((line) => /SEARCH pb USING .*INDEX/.test(line)) && plan.some((line) => /SEARCH bbs USING (COVERING )?INDEX .*batch_id=\?/.test(line)), plan.join(' | '))
    assert.ok(!plan.some((line) => /SCAN (pb|bbs|product_batches|branch_batch_stock)/.test(line)), plan.join(' | '))
  }

  // ---- refused input, the same on all four routes ----
  const fiftyOne = Array.from({ length: 51 }, (_, i) => i + 1).join(',')
  for (const bad of ['a', '0', '-1', '1,', ',1', '1.5', '1;2', '%201', '01', fiftyOne]) {
    for (const [app, url] of [[batchesApp, '/?productId=100'], [h.app, '/100/detail-report?x=1'], [h.app, '/100/sales-detail?mode=day&period=2026-12-01'], [h.app, '/100/supplier-purchases?supplierKey=id:5']]) {
      assert.equal((await get(app, `${url}&branchIds=${bad}`)).status, 400, `${url} refuses ${bad}`)
    }
  }
  assert.equal((await lots(ofBranches(fiftyOne.replace(/,51$/, '')))).status, 200, '50 ids are accepted')

  // ---- detail-report ----
  const whole = (await report()).json
  assert.equal(whole.batch_total, 5, 'every date, with or without stock')
  assert.equal('batch_total' in whole.batches[0], false)
  assert.equal((await report('&branchIds=')).text, (await report()).text)
  const reports = {}
  for (const id of [1, 2, 3]) reports[id] = (await report(ofBranches(id))).json
  const pair = (await report(ofBranches('1,2'))).json
  assert.deepEqual([1, 2, 3].map((id) => reports[id].batch_total), [2, 2, 1])
  assert.equal(pair.batch_total, 3)
  const qty = (json) => Object.fromEntries(json.batches.map((lot) => [lot.id, Number(lot.total_qty) || 0]))
  assert.deepEqual(qty(pair), { 1: 8, 2: 0, 4: 0 })
  for (const lot of whole.batches) assert.equal(Number(lot.total_qty) || 0, [1, 2, 3].reduce((sum, id) => sum + (qty(reports[id])[lot.id] || 0), 0), `date ${lot.id}`)
  assert.equal(whole.suppliers[0].current_qty, 12)
  assert.deepEqual([1, 2, 3].map((id) => reports[id].suppliers[0].current_qty), [5, 3, 4])
  assert.deepEqual([pair.suppliers[0].current_qty, pair.suppliers[0].lot_count], [8, 3])
  // Sales: 30+10+40 sold, one 10 unit back. The sale line with no branch (4 units, 40) is counted in All only.
  assert.deepEqual(sold(whole), { qty: 7, usd: 70 })
  assert.deepEqual([1, 2, 3].map((id) => sold(reports[id])), [{ qty: 2, usd: 20 }, { qty: 0, usd: 0 }, { qty: 1, usd: 10 }], 'the return lands on the branch of the line it reverses')
  assert.deepEqual(sold(pair), { qty: 2, usd: 20 })
  assert.equal(pair.sales.by_day[0].sale_count, 1, 'a sale at two chosen branches is one sale')
  assert.deepEqual(sold(whole), { qty: 3 + 4, usd: 30 + 40 }, 'All = the branches + the lines without a branch')

  // ---- sales-detail ----
  const detail = async (query) => (await get(h.app, `/100/sales-detail?mode=day&period=2026-12-01${query}`)).json.sales.map((row) => [row.id, row.qty, row.revenue_usd])
  assert.deepEqual(await detail(''), [[2, 1, 10], [1, 2, 20]])
  assert.deepEqual(await detail(ofBranches(1)), [[1, 2, 20]])
  assert.deepEqual(await detail(ofBranches('1,3')), [[2, 1, 10], [1, 2, 20]])

  // ---- supplier-purchases ----
  const bought = async (query) => Object.fromEntries((await get(h.app, `/100/supplier-purchases?supplierKey=id:5${query}`)).json.purchases.map((lot) => [lot.id, Number(lot.total_qty) || 0]))
  assert.deepEqual(await bought(''), qty(whole))
  for (const id of [1, 2, 3]) assert.deepEqual(await bought(ofBranches(id)), qty(reports[id]))
  assert.deepEqual(await bought(ofBranches('1,2')), qty(pair))

  // ---- rights: unchanged, and checked before the input ----
  h.setActionTier((user, section, action) => (action === 'history' ? 'none' : 'full'))
  h.setUser({ id: 2, username: 'staff', name: 'Staff', permissions: JSON.stringify({ products: true }) })
  for (const url of ['/100/detail-report?branchIds=1', '/100/sales-detail?mode=day&period=2026-12-01&branchIds=x', '/100/supplier-purchases?supplierKey=id:5&branchIds=1']) {
    assert.equal((await get(h.app, url)).status, 403, url)
  }

  // ---- the sales kernel: every existing caller's SQL is byte for byte what it was, and one branch through the list reads as @branchId ----
  const kernel = h.load('lib/productSalesLedger.ts')
  const pinned = {
    'all nobranch plain': '178f2bbcfa87eb9467e861c9815cd866fffbdeb3c34e519df54c2ccd0341bec5',
    'all nobranch windowed': '24fde7b682fc9d316d8e7931c044dfa77f46d435ebe34ec6308c95039bc01389',
    'all branch plain': '467456255a3542e2ef652ad6eca9a0eb043ea76467b8c39007bce92d0739851d',
    'all branch windowed': '5099cce50a5e17f0e95867aa4ec94dfa249a5ef64cea913411b9a7879d16c952',
    'ids nobranch plain': '7fbf0c2a4fbf8c459e56bcaba7bcbfb91fa975e97c3047701753acc515916398',
    'ids nobranch windowed': '916f1b5bcc2ebdf8e221c2d75d25b092064a9a1783947718ccf4bc19d18d55ad',
    'ids branch plain': 'ba7b16fd59706681ef4409523daa5d44abf0245b4b37abf85ba5c1c3de51b685',
    'ids branch windowed': '17c8ef3b86a2caea3987450a94f011a250a27c252dff8924be44df08d9d1e8b0',
  }
  for (const [name, hash] of Object.entries(pinned)) {
    const [ids, branch, shape] = name.split(' ')
    const sql = kernel.buildProductSalesLedgerSql({ requestedIds: ids === 'ids', branchScoped: branch === 'branch', ...(shape === 'windowed' ? { saleClauses: ['s.created_at >= @from'], groupExpr: 's.id' } : {}) })
    assert.equal(createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex'), hash, `kernel SQL unchanged: ${name}`)
  }
  const rows = (options, params) => raw.prepare(`WITH requested_ids(product_id) AS (SELECT 100) ${kernel.buildProductSalesLedgerSql({ requestedIds: true, groupExpr: 's.id', ...options })}`).all(params)
  for (const id of [1, 2, 3]) {
    assert.deepEqual(rows({ branchListScoped: true }, { branchIds: `[${id}]` }), rows({ branchScoped: true }, { branchId: id }), `branch ${id}`)
  }
  console.log('PASS product details branch choice: batches, detail-report, sales-detail, supplier-purchases')
})().catch((error) => { console.error(error); process.exit(1) })
