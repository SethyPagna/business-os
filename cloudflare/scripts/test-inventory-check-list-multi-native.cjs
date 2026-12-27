'use strict'
// The wired Inventory Check list takes several branches, several stock states and several check states, for LOOKING only. Real routes and migrations in memory.
//   stock state: the sum over exactly the chosen branches; several states = a row matching any one
//   check state: a row matching any one state at any chosen branch; each status figure counts the products its chip lists
//   nothing that writes takes more than one branch
//
// Run: node scripts/test-inventory-check-list-multi-native.cjs
const assert = require('node:assert/strict')
const { buildWorld, COUNTER, PLAIN, FAMILY } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')

const CAP = 20 // lib/inventoryCheckAccess.ts INVENTORY_CHECK_MAX_BRANCHES
const EXTRA = { blind: person(97, 'employee', { ...COUNTER, inventory_check_show_stock: false }) }
let edits
async function world() {
  const w = buildWorld(edits, EXTRA)
  w.stockWrite(() => {
    w.raw.prepare("INSERT INTO branches(id,name,is_default,is_active) VALUES(3,'Third',0,1)").run()
    w.raw.prepare('UPDATE products SET low_stock_threshold=5, out_of_stock_threshold=0').run()
    for (const id of PLAIN) w.raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,3,100)').run([id])
    const set = (id, one, two) => { w.raw.prepare('UPDATE branch_stock SET quantity=? WHERE product_id=? AND branch_id=1').run([one, id]); w.raw.prepare('UPDATE branch_stock SET quantity=? WHERE product_id=? AND branch_id=2').run([two, id]) }
    set(100, 0, 0); set(101, 0, 20); set(102, 3, 0); set(103, 4, 4)
  })
  await w.bumpProducts()
  return w
}
const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.json)); return answer.json }
const list = async (w, query, who = 'admin') => ok(await ic(w, who, 'GET', `/list?pageSize=100&${query}`))
const idsOf = async (w, query, who = 'admin') => (await list(w, query, who)).items.map((row) => Number(row.id))
const stock = (w, product, branches) => w.row(`SELECT COALESCE(SUM(quantity),0) AS q FROM branch_stock WHERE product_id=? AND branch_id IN (${branches.join(',')})`, product).q
const submit = async (w, branchId, lines) => ok(await ic(w, 'emp1', 'POST', '/submissions', { branchId, requestId: w.rid('sub'), lines, reasons: 1 }), 201).item.id
const line = (w, product, branch, by = 0) => ({ productId: product, countedQuantity: stock(w, product, [branch]) + by, seenQuantity: stock(w, product, [branch]), ...(by ? { note: 'Shelf differs' } : {}) })
/** Branch 1: 105 differs, 106 matches. Branch 2, later: 105 matches, 107 differs. */
async function counted(w) {
  await submit(w, 1, [line(w, 105, 1, 2), line(w, 106, 1)])
  await submit(w, 2, [line(w, 105, 2), line(w, 107, 2, 1)])
  w.raw.prepare("UPDATE inventory_check_items SET updated_at='2026-12-01T00:00:00.000Z' WHERE branch_id=1").run()
  w.raw.prepare("UPDATE inventory_check_items SET updated_at='2026-12-02T00:00:00.000Z' WHERE branch_id=2").run()
}

// Building a world is the slow part: scenarios that only read share one (the sales one adds sales, which no other reads).
let plain, checked
const plainWorld = async () => plain ??= await world()
const checkedWorld = async () => { if (!checked) { const w = await world(); await counted(w); checked = w } return checked }

async function stockStatesAtOneBranch() {
  const w = await plainWorld()
  for (const branch of ['1', '2', '3']) {
    const full = await idsOf(w, `branchId=${branch}`)
    const single = {}
    for (const state of ['in_stock', 'low_stock', 'out_of_stock']) single[state] = new Set(await idsOf(w, `branchId=${branch}&stockState=${state}`))
    for (const combo of [['low_stock', 'out_of_stock'], ['out_of_stock', 'low_stock'], ['in_stock', 'out_of_stock'], ['in_stock', 'low_stock'], ['in_stock', 'low_stock', 'out_of_stock']]) {
      assert.deepEqual(await idsOf(w, `branchId=${branch}&stockState=${combo.join(',')}`), full.filter((id) => combo.some((state) => single[state].has(id))), `${branch}: ${combo}`)
    }
    for (const none of ['all', '', 'all,low_stock', 'low_stock,all']) assert.deepEqual(await idsOf(w, `branchId=${branch}&stockState=${none}`), full, `${branch}: "${none}" is no restriction`)
  }
}

async function stockStatesAcrossBranches() {
  const w = await plainWorld()
  const holds = { out_of_stock: (q) => q <= 0, low_stock: (q) => q > 0 && q <= 5, in_stock: (q) => q > 0 }
  for (const branches of [[1], [2], [1, 2], [1, 3], [1, 2, 3]]) {
    for (const [state, test] of Object.entries(holds)) {
      const found = new Set(await idsOf(w, `branchId=${branches.join(',')}&stockState=${state}`))
      for (const id of PLAIN) assert.equal(found.has(id), test(stock(w, id, branches)), `${state} over ${branches}: product ${id} (${stock(w, id, branches)})`)
    }
  }
  const both = await list(w, 'branchId=1,2&stockState=out_of_stock,low_stock')
  assert.deepEqual([100, 101, 102, 103].map((id) => both.items.some((row) => Number(row.id) === id)), [true, false, true, false])
  assert.equal(both.total, both.items.length)
  assert.deepEqual(await list(w, 'branchId=2,1&stockState=low_stock,out_of_stock'), both, 'the order of the choices changes nothing')
  assert.deepEqual(await list(w, 'branchId=1,1'), await list(w, 'branchId=1'), 'one branch named twice is one branch')
  const paged = []
  for (const page of [1, 2, 3, 4, 5, 6, 7, 8]) paged.push(...ok(await ic(w, 'admin', 'GET', `/list?branchId=1,2&stockState=in_stock&pageSize=3&page=${page}`)).items.map((row) => Number(row.id)))
  assert.deepEqual(paged, await idsOf(w, 'branchId=1,2&stockState=in_stock'), 'pages of a several-branch list')
}

async function checkStatesAtOneBranch() {
  const w = await checkedWorld()
  for (const branch of ['1', '2']) {
    const full = await idsOf(w, `branchId=${branch}`)
    const single = {}
    for (const state of ['not_checked', 'ok', 'issue', 'pending', 'waiting']) single[state] = new Set(await idsOf(w, `branchId=${branch}&checkState=${state}`))
    for (const combo of [['ok', 'issue'], ['issue', 'ok'], ['not_checked', 'issue'], ['not_checked', 'ok', 'issue'], ['pending', 'ok'], ['waiting', 'not_checked'], ['not_checked', 'pending']]) {
      const expected = full.filter((id) => combo.some((state) => single[state].has(id)))
      assert.deepEqual(await idsOf(w, `branchId=${branch}&checkState=${combo.join(',')}`), expected, `${branch}: ${combo}`)
    }
    for (const none of ['all', 'all,issue']) assert.deepEqual(await idsOf(w, `branchId=${branch}&checkState=${none}`), full, `${branch}: "${none}"`)
  }
}

const some = (ids) => ids.filter((id) => id >= 105 && id <= 108).sort((a, b) => a - b)
async function checkStatesAcrossBranches() {
  const w = await checkedWorld()
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkState=issue')), [105, 107])
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkState=ok')), [105, 106])
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkState=ok,issue')), [105, 106, 107])
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkState=pending')), [105, 107])
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkState=waiting')), [105, 106, 107])
  // Not checked at one of the branches at least: 105 was counted at both.
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkState=not_checked')), [106, 107, 108])
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkState=not_checked,issue')), [105, 106, 107, 108])
  assert.equal((await idsOf(w, 'branchId=1,2&checkState=issue')).includes(FAMILY.header), false)
  // A day and several branches: the latest count of the product at one of them was on that day.
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkedOn=2026-12-01')), [105, 106])
  assert.deepEqual(some(await idsOf(w, 'branchId=1,2&checkedOn=2026-12-02&checkState=issue')), [107])
}

/** Several branches: every status figure counts products, as its chip lists them, so none exceeds the number of products. */
async function figuresCountProducts() {
  const w = await checkedWorld()
  // 110 matches at both branches: one product, listed once, so counted once.
  await submit(w, 1, [line(w, 110, 1)]); await submit(w, 2, [line(w, 110, 2)])
  w.raw.prepare("UPDATE inventory_check_items SET updated_at='2026-12-02T00:00:00.000Z' WHERE product_id=110").run()
  const summary = async (branchId) => (await list(w, `branchId=${branchId}`)).summary
  const one = await summary('1'), both = await summary('1,2')
  const rows = async (query) => (await idsOf(w, `branchId=1,2&${query}`)).filter((id) => id !== FAMILY.header).length
  assert.equal(both.total, one.total, 'the total is the products, not the branches times the products')
  for (const state of ['ok', 'issue', 'pending', 'waiting', 'not_checked']) assert.equal(both[state], await rows(`checkState=${state}`), `${state}: the figure is what the chip lists`)
  assert.deepEqual([both.ok, both.issue, both.not_checked], [3, 2, one.total - 2], JSON.stringify(both))
  assert.deepEqual(both.days, [{ day: '2026-12-02', count: 3 }, { day: '2026-12-01', count: 2 }])
  for (const { day, count } of both.days) assert.equal(count, await rows(`checkedOn=${day}`), day)
  assert.equal((await list(w, 'stockState=out_of_stock')).summary, undefined, 'all branches: no status figures, as before')
  assert.equal((await ic(w, 'admin', 'GET', '/list?checkState=issue')).json.code, 'inventory_check_invalid_query', 'a check state still needs its branches named')

  const overlay = ok(await ic(w, 'admin', 'GET', '/overlay?branchId=1,2&ids=105,106,107,108'))
  assert.deepEqual(overlay.summary, both)
  assert.deepEqual(overlay.branchIds, [1, 2])
  assert.deepEqual(overlay.items.map((entry) => [entry.product_id, entry.check?.state ?? null, entry.check?.branch_id ?? null, entry.pending === true]), [[105, 'ok', 2, true], [106, 'ok', 1, false], [107, 'issue', 2, true], [108, null, null, false]])
  const single = ok(await ic(w, 'admin', 'GET', '/overlay?branchId=1&ids=105,106'))
  assert.equal(single.branchId, 1); assert.equal('branchIds' in single, false)
  assert.equal(single.items.some((entry) => entry.check && 'branch_id' in entry.check), false, 'one branch answers as before')
  assert.equal(single.items[0].check.state, 'issue')
}

async function salesColumnsAreSums() {
  const w = await plainWorld()
  const sell = (id, branch, quantity) => {
    w.raw.prepare("INSERT INTO sales(id,receipt_number,branch_id,sale_status,created_at,subtotal_usd,subtotal_khr) VALUES(?,?,?,'completed',strftime('%Y-%m-%d %H:%M:%S','now'),?,?)").run([900 + id, `R${id}`, branch, quantity * 10, quantity * 40000])
    w.raw.prepare('INSERT INTO sale_items(id,sale_id,product_id,branch_id,quantity,total_usd,total_khr,cost_price_usd,cost_price_khr) VALUES(?,?,104,?,?,?,?,4,16000)').run([900 + id, 900 + id, branch, quantity, quantity * 10, quantity * 40000])
  }
  w.stockWrite(() => { sell(1, 1, 2); sell(2, 2, 3); sell(3, 3, 7) })
  const figures = async (branchId) => ok(await ic(w, 'admin', 'GET', `/sales-figures?branchId=${branchId}&days=30&ids=104,105`))
  const one = await figures('1'), two = await figures('2'), both = await figures('1,2')
  assert.deepEqual(both.items.map((item) => item.qty_sold), [5, 0])
  for (const [index, item] of both.items.entries()) for (const key of Object.keys(item)) if (key !== 'id') assert.equal(item[key], one.items[index][key] + two.items[index][key], key)
  assert.deepEqual(both.branchIds, [1, 2]); assert.equal('branchId' in both, false); assert.equal(one.branchId, 1)
}

async function writingTakesOneBranch() {
  const w = await world()
  const written = () => w.row('SELECT COUNT(*) AS n FROM inventory_check_sessions').n
  for (const branchId of ['1,2', [1, 2], [1]]) {
    for (const [url, body] of [['/submissions', { branchId, lines: [line(w, 105, 1)] }], ['/sessions', { branchId, productIds: [105], scope: {} }], ['/tasks', { branchId, productIds: [105] }], ['/tasks', { branchId, filters: { brand: 'A' } }]]) {
      const answer = await ic(w, 'admin', 'POST', url, { requestId: w.rid('one'), ...body })
      assert.equal(answer.status, 400, `${url} ${JSON.stringify(branchId)}: ${JSON.stringify(answer.json)}`)
    }
  }
  assert.equal((await ic(w, 'admin', 'POST', '/tasks', { branchId: 1, requestId: w.rid('one'), filters: { branchId: '1,2' } })).status, 400)
  assert.equal(written(), 0)
  for (const url of ['/lots?productId=130&branchId=1,2', '/lots?productId=130&branchId=1,2&total=4']) assert.equal((await ic(w, 'admin', 'GET', url)).status, 400, url)
  // A task issued from several stock states at one branch holds exactly those products, and its own list takes its own branch only.
  const issued = ok(await ic(w, 'admin', 'POST', '/tasks', { branchId: 1, requestId: w.rid('one'), filters: { stockState: 'low_stock,out_of_stock' } }), 201)
  const held = w.rows('SELECT product_id FROM inventory_check_items WHERE session_id=? ORDER BY product_id', issued.item.id).map((row) => row.product_id)
  assert.deepEqual(held, (await idsOf(w, 'branchId=1&stockState=low_stock,out_of_stock')).filter((id) => id !== FAMILY.header).sort((a, b) => a - b))
  assert.equal((await ic(w, 'admin', 'GET', `/list?taskId=${issued.item.id}&branchId=1,2`)).status, 400)
}

/** A task is issued from exactly what the list shows under the page's several choices. */
async function issueBySeveralChoices() {
  const w = await world()
  await counted(w)
  w.stockWrite(() => w.raw.prepare("UPDATE products SET category='Second' WHERE id IN (101,102,103)").run())
  await w.bumpProducts()
  for (const filters of [{ brand: 'A,L' }, { category: 'Second,None' }, { brand: 'B,F', category: 'Cat' }, { brand: 'A,B', stockState: 'low_stock,out_of_stock' }, { checkState: 'ok,issue' },
    { checkState: 'pending,not_checked', stockState: 'in_stock,out_of_stock' }]) {
    const named = JSON.stringify(filters)
    const shown = (await idsOf(w, `branchId=1&${new URLSearchParams(filters)}`)).filter((id) => id !== FAMILY.header).sort((a, b) => a - b)
    assert.ok(shown.length, named)
    const issued = ok(await ic(w, 'admin', 'POST', '/tasks', { branchId: 1, requestId: w.rid('sev'), filters }), 201)
    assert.deepEqual(w.rows('SELECT product_id FROM inventory_check_items WHERE session_id=? ORDER BY product_id', issued.item.id).map((row) => row.product_id), shown, named)
  }
}

async function refusals() {
  const w = await plainWorld()
  const many = (n) => Array.from({ length: n }, (_, i) => i + 1).join(',')
  for (const [query, parameter] of [['branchId=1,x', 'branchId'], ['branchId=1,0', 'branchId'], ['branchId=1,-2', 'branchId'], ['branchId=1,1.5', 'branchId'], [`branchId=${many(CAP + 1)}`, 'branchId'],
    ['stockState=low_stock,bogus', 'stockState'], ['branchId=1&checkState=ok,bogus', 'checkState'], ['checkState=ok,issue', 'branchId'], ['ids=105&branchId=1&checkState=ok,issue', 'ids'], ['branchId=1&branchId=2', 'branchId']]) {
    const answer = await ic(w, 'admin', 'GET', `/list?${query}`)
    assert.equal(answer.status, 400, query); assert.equal(answer.json.code, 'inventory_check_invalid_query', query); assert.equal(answer.json.parameter, parameter, query)
  }
  assert.equal((await ic(w, 'admin', 'GET', `/list?branchId=${many(CAP)}`)).status, 200)
  assert.equal((await ic(w, 'blind', 'GET', '/list?branchId=1&stockState=low_stock,out_of_stock')).status, 403)
  assert.equal((await ic(w, 'blind', 'GET', '/list?branchId=1,2')).status, 200)
}

async function main() {
  const failures = []
  const only = process.argv.slice(2)
  for (const run of [stockStatesAtOneBranch, stockStatesAcrossBranches, checkStatesAtOneBranch, checkStatesAcrossBranches, figuresCountProducts, salesColumnsAreSums, writingTakesOneBranch, issueBySeveralChoices, refusals].filter((one) => !only.length || only.includes(one.name))) {
    const started = Date.now()
    try { await run(); console.log(`PASS ${run.name} (${Math.round((Date.now() - started) / 1000)} s)`) } catch (error) { failures.push(run.name); console.log(`FAIL ${run.name}\n     ${String(error && error.stack || error).split('\n').slice(0, 8).join('\n     ')}`) }
  }
  // Each wrong rule planted must turn its scenario red.
  for (const [name, planted, run] of only.length ? [] : [
    ['Not checked is added branch by branch', { 'lib/inventoryCheckList.ts': [['not_checked: population.total - everywhere }', 'not_checked: sets.length * population.total - sets.reduce((all, one) => all + one.ok.length + one.issue.length, 0) }']] }, figuresCountProducts],
  ]) {
    edits = planted; checked = undefined
    await world() // an anchor that no longer matches throws here: a broken mutant is an error, never a catch
    let red = false
    try { await run() } catch { red = true }
    if (red) console.log(`PASS mutant "${name}"`); else { failures.push(name); console.log(`FAIL mutant "${name}" survived`) }
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
