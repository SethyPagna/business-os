'use strict'
// Several expense types and several branches at once, on the REAL routes over the full migration chain (6.0.3911).
// One choice must answer as before; several answer the union; "all" stands alone. A courier row of a sale also names the cashier.
//
// Run (from cloudflare/): node scripts/test-expense-filter-picks-native.cjs
const assert = require('node:assert/strict')
const { createFeesWorld } = require('./harness/fees_world.cjs')

let passed = 0
let failed = 0
async function check(name, run) {
  try { await run(); passed += 1; console.log(`PASS ${name}`) }
  catch (error) { failed += 1; console.log(`FAIL ${name}\n${error.stack || error}`) }
}

const RANGE = 'from=2026-10-10&to=2026-10-12'
const COMMA = 'Bags, large'

function seed(w) {
  w.sql.exec("INSERT INTO branches (id, name, role, is_active) VALUES (1, 'Store', 'shop', 1), (2, 'Second', 'shop', 1)")
  const type = w.sql.prepare('INSERT INTO fee_types (name, name_key, archived_at, created_by, created_at, updated_at) VALUES (?, ?, ?, 2, ?, ?)')
  for (const [name, key, archived] of [['Rent', 'rent', null], [COMMA, 'bags, large', null], ['Old', 'old', '2026-10-01']]) type.run(name, key, archived, '2026-10-01', '2026-10-01')
  const sale = w.sql.prepare(`INSERT INTO sales (id, created_at, sale_status, branch_id, receipt_number, total_usd, subtotal_usd, delivery_actual_cost_usd, is_delivery, cashier_name)
    VALUES (?, ?, 'completed', ?, ?, 20, 20, ?, 1, ?)`)
  sale.run(1, '2026-10-10 03:00:00', 1, 'R-0001', 3, '  Cashier One  ')
  sale.run(2, '2026-10-11 03:00:00', 2, 'R-0002', 4, '   ')
  sale.run(3, '2026-10-12 03:00:00', 1, 'R-0003', 5, null)
  const fee = w.sql.prepare(`INSERT INTO fees (id, fee_type, label, amount_usd, amount_khr, fee_date, branch_id, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, ?, ?, 2, ?, ?)`)
  const rows = [
    [1, 'other', 'Tape', 2, '2026-10-10', 1], [2, 'delivery', 'Bike', 5, '2026-10-11', 1], [3, 'tax', null, 1, '2026-10-12', 2],
    [4, 'Rent', 'May', 7, '2026-10-10', 2], [5, COMMA, 'Bags', 8, '2026-10-11', 1], [6, 'Old', null, 9, '2026-10-12', 1],
    [7, 'expense', 'Ice', 1.5, '2026-10-10', null], [8, 'Rent', 'June', 3, '2026-10-12', 1],
  ]
  for (const [id, t, label, usd, date, branch] of rows) fee.run(id, t, label, usd, date, branch, `${date} 06:00:00`, `${date} 06:00:00`)
}

const enc = (list) => encodeURIComponent(JSON.stringify(list))
const key = (row) => `${row.kind || 'expense'}:${row.id}`
const keys = (rows) => rows.map(key).sort()

function record(w) {
  const log = []
  const prepare = w.raw.prepare.bind(w.raw)
  w.raw.prepare = (sql) => {
    const statement = prepare(sql)
    for (const method of ['all', 'get', 'run']) {
      const real = statement[method].bind(statement)
      statement[method] = (params) => { log.push(sql); return real(params) }
    }
    return statement
  }
  return log
}

;(async () => {
  const w = createFeesWorld({ overrides: { './analytics': { recordAnalytics: () => {} } } })
  seed(w)
  const log = record(w)
  const U = w.users
  const get = async (url, user = U.full) => {
    const r = await w.request('GET', url, undefined, user)
    return r
  }
  const list = async (qs, user) => {
    const r = await get(`/api/fees?${RANGE}&limit=500&${qs}`, user)
    assert.equal(r.status, 200, `${qs}: ${JSON.stringify(r.json)}`)
    return r.json
  }
  const expenses = (ids) => ids.map((id) => `expense:${id}`)
  const sales = (ids) => ids.map((id) => `sale_delivery:${id}`)

  await check('two types without delivery: exactly their expenses, no courier row, comma list and JSON list alike', async () => {
    for (const q of ['fee_type=' + enc(['tax', 'Rent']), 'source=all&fee_type=' + enc(['tax', 'Rent'])]) {
      const r = await list(q)
      assert.deepEqual(keys(r.fees), expenses([3, 4, 8]), q)
      assert.equal(r.total, 3, q)
      assert.deepEqual(r.summary.map((s) => [s.fee_type, s.count]).sort(), [['Rent', 2], ['tax', 1]], q)
    }
    assert.equal((await list('source=all&fee_type=' + enc(['tax', 'Rent']))).sale_delivery.count, 0)
  })

  await check('delivery anywhere in the list lets the courier rows in', async () => {
    const r = await list('source=all&fee_type=' + enc(['Rent', 'delivery']))
    assert.deepEqual(keys(r.fees), [...expenses([2, 4, 8]), ...sales([1, 2, 3])].sort())
    assert.equal(r.total, 6)
    assert.deepEqual(r.sale_delivery, { count: 3, usd: 12, khr: 0 })
    const only = await list('source=sale&fee_type=' + enc(['delivery', 'tax']))
    assert.deepEqual(keys(only.fees), sales([1, 2, 3]))
  })

  await check('a type name with a comma is one name, alone or in a list; an archived type stays findable; spelling folds', async () => {
    assert.deepEqual(keys((await list('fee_type=' + encodeURIComponent(COMMA))).fees), expenses([5]))
    assert.deepEqual(keys((await list('fee_type=' + enc([COMMA, 'Old']))).fees), expenses([5, 6]))
    assert.deepEqual(keys((await list('fee_type=' + enc(['bags, LARGE', 'old', 'nothing here']))).fees), expenses([5, 6]))
  })

  await check('several custom names are resolved with one catalog query; built-ins need none', async () => {
    log.length = 0
    await list('source=all&fee_type=' + enc(['rent', COMMA, 'old', 'tax']))
    assert.equal(log.filter((sql) => /FROM fee_types/.test(sql)).length, 1)
    log.length = 0
    await list('source=all&fee_type=' + enc(['tax', 'delivery', 'other']))
    assert.equal(log.filter((sql) => /FROM fee_types/.test(sql)).length, 0)
  })

  await check('two branches, a branch with a wrong id, only wrong ids', async () => {
    for (const q of ['branch_id=1,2', 'branch_id=' + enc(['1', '2'])]) {
      const r = await list(`source=all&${q}`)
      assert.deepEqual(keys(r.fees), [...expenses([1, 2, 3, 4, 5, 6, 8]), ...sales([1, 2, 3])].sort(), q)
      assert.equal(r.total, 10, q)
    }
    const one = await list('source=all&branch_id=2,abc')
    assert.deepEqual(keys(one.fees), [...expenses([3, 4]), ...sales([2])].sort())
    assert.deepEqual(keys((await list('branch_id=2,999')).fees), expenses([3, 4]))
    for (const bad of ['abc', 'abc,0x1', enc(['x', 'y']), 'all']) {
      const r = await list(`source=all&branch_id=${bad}`)
      assert.deepEqual([r.total, r.fees.length, r.sale_delivery.count], [0, 0, 0], bad)
    }
  })

  await check('every type and both branches picked: the same rows as no filter (branches leave out the unassigned expense)', async () => {
    const types = ['tax', 'delivery', 'change', 'expense', 'other', 'Rent', COMMA, 'Old']
    const none = await list('source=all')
    const all = await list('source=all&fee_type=' + enc(types))
    assert.deepEqual([keys(all.fees), all.total, all.sale_delivery], [keys(none.fees), none.total, none.sale_delivery])
    assert.deepEqual(keys((await list('source=all&fee_type=all&branch_id=')).fees), keys(none.fees))
  })

  await check('the total and the summary of a filtered list equal the rows of a full walk in pages of 2', async () => {
    const q = `source=all&branch_id=1,2&fee_type=${enc(['delivery', 'Rent', COMMA])}`
    const whole = await list(q)
    const seen = []
    for (let offset = 0; offset < whole.total; offset += 2) {
      const page = await get(`/api/fees?${RANGE}&limit=2&offset=${offset}&${q}`)
      assert.equal(page.json.total, whole.total)
      seen.push(...page.json.fees)
    }
    assert.deepEqual(seen.map(key), whole.fees.map(key))
    assert.equal(whole.total, seen.length)
    const recorded = seen.filter((row) => row.kind === 'expense')
    assert.equal(whole.summary.reduce((sum, row) => sum + row.count, 0), recorded.length)
    assert.equal(whole.summary.reduce((sum, row) => sum + row.total_usd, 0), recorded.reduce((sum, row) => sum + row.amount_usd, 0))
    assert.equal(whole.sale_delivery.count, seen.length - recorded.length)
  })

  await check('the report takes several branches, with and without the courier block; more than 50 choices is a 400', async () => {
    const report = async (qs) => (await get(`/api/fees/report?startDate=2026-10-10&endDate=2026-10-12&${qs}`)).json
    const both = await report('branchId=1,2&include=sales')
    assert.equal(both.totals.count, 7)
    assert.deepEqual(both.sale_delivery, { count: 3, usd: 12, khr: 0 })
    const second = await report('branchId=2,abc&include=sales')
    assert.equal(second.totals.count, 2)
    assert.deepEqual(second.sale_delivery, { count: 1, usd: 4, khr: 0 })
    assert.equal((await report('branchId=abc')).totals.count, 0)
    const many = Array.from({ length: 51 }, (_, i) => String(i + 1))
    for (const url of [
      `/api/fees?${RANGE}&branch_id=${many.join(',')}`, `/api/fees?${RANGE}&fee_type=${enc(many)}`,
      `/api/fees?${RANGE}&source=all&branch_id=${many.join(',')}`, `/api/fees?${RANGE}&source=sale&fee_type=${enc(many)}`,
      `/api/fees/report?branchId=${many.join(',')}`, `/api/fees/report?branchId=${many.join(',')}&include=sales`,
    ]) {
      const r = await get(url)
      assert.equal(r.status, 400, url.slice(0, 60))
      assert.match(r.json.error, /at most 50/, url.slice(0, 60))
    }
    const wide = await get(`/api/fees?${RANGE}&source=all&branch_id=${many.slice(0, 50).join(',')}&fee_type=${enc([...many.slice(0, 49), 'delivery'])}`)
    assert.equal(wide.status, 200, `50 of each is one bound value each: ${JSON.stringify(wide.json)}`)
    assert.equal(wide.json.total, 3 + 1)
    for (const q of ['fee_type=foo', 'fee_type=' + enc(['foo', 'bar']), 'fee_type=' + enc(['', ' ']), 'branch_id=foo', 'branch_id=' + enc(['foo', 'bar']), 'branch_id=%2C']) {
      const r = await list(`source=all&${q}`)
      assert.deepEqual([r.total, r.fees.length], [0, 0], `an unknown choice never widens to all: ${q}`)
    }
  })

  await check('one choice reads with the same equality as before', async () => {
    log.length = 0
    await list('source=all&fee_type=Rent&branch_id=1')
    const fees = log.filter((sql) => /FROM fees f\b/.test(sql))
    assert.ok(fees.length >= 2)
    for (const sql of fees) assert.match(sql, /\+f\.fee_type = @feeType AND \+f\.branch_id = @branchId/)
    log.length = 0
    await list('source=all&fee_type=delivery&branch_id=1')
    for (const sql of log.filter((s) => /FROM sales\b/.test(s))) assert.match(sql, /\+sales\.branch_id = @saleBranchId/)
  })

  await check('a type never takes the walk away from the dates; without dates the type leads', async () => {
    const plan = (sql) => w.sql.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(Object.fromEntries([...sql.matchAll(/@(\w+)/g)].map(([, name]) => [name, name === 'feeType' ? '["x","y"]' : 1]))).map((row) => row.detail).join(' | ')
    const plans = async (url) => {
      log.length = 0
      assert.equal((await get(url)).status, 200, url)
      const own = log.filter((sql) => /FROM fees f\b/.test(sql) && /feeType/.test(sql))
      assert.ok(own.length, url)
      return own.map(plan)
    }
    for (const type of ['Rent', enc(['Rent', 'tax'])]) {
      for (const text of await plans(`/api/fees?page=1&pageSize=20&from=2026-10-10&to=2026-10-10&fee_type=${type}`)) assert.match(text, /idx_fees_fee_date/, `${type}: ${text}`)
      for (const text of await plans(`/api/fees?page=1&pageSize=20&fee_type=${type}`)) assert.match(text, /idx_fees_fee_type/, `${type}: ${text}`)
    }
  })

  await check('an empty list is a choice that finds nothing, never everything; blanks around delivery do not drop the courier rows', async () => {
    for (const qs of ['fee_type=[]', 'branch_id=[]']) assert.deepEqual((await list(`source=all&${qs}`)).fees, [], qs)
    assert.deepEqual(keys((await list(`source=all&fee_type=${enc(['delivery '])}`)).fees), keys((await list('source=all&fee_type=delivery')).fees))
    assert.ok(keys((await list('source=all&fee_type=delivery')).fees).some((row) => row.startsWith('sale_delivery:')), 'control: courier rows are there')
  })

  await check('a courier row names the cashier of its sale (trimmed, empty = null); who typed it stays null; no courier permission, no row', async () => {
    const r = await list('source=all')
    const bySale = Object.fromEntries(r.fees.filter((f) => f.kind === 'sale_delivery').map((f) => [f.sale_id, f]))
    assert.deepEqual([1, 2, 3].map((id) => bySale[id].cashier_name), ['Cashier One', null, null])
    assert.deepEqual([1, 2, 3].map((id) => [bySale[id].created_by, bySale[id].created_by_name]), [[null, null], [null, null], [null, null]])
    assert.ok(!JSON.stringify(await list('source=all', U.courierOff)).includes('Cashier One'))
  })

  await check('cursor export and offset export give the same filtered rows, with the courier rows and the cashier', async () => {
    const q = `source=all&limit=2&branch_id=1,2&fee_type=${enc(['delivery', 'Rent', COMMA, 'Old'])}&${RANGE}`
    const whole = (await get(`/api/fees?source=all&limit=500&${q.replace('source=all&limit=2&', '')}`)).json
    const offsets = []
    for (let offset = 0; offset < whole.total; offset += 2) offsets.push(...(await get(`/api/fees?${q}&offset=${offset}`)).json.fees)
    w.sql.prepare("INSERT INTO system_flags (key, value) VALUES ('read_switches', ?)").run(JSON.stringify({ epoch: 1, switches: { expense_reads: 'on' } }))
    w.load('lib/readSwitches.ts').resetReadSwitchMemo()
    const walked = []
    let cursor = 'start'
    let first = null
    for (let i = 0; cursor && i < 20; i += 1) {
      const page = (await get(`/api/fees?${q}&cursor=${encodeURIComponent(cursor)}`)).json
      assert.ok('has_more' in page, 'control: the cursor export really ran')
      first ||= page
      walked.push(...page.fees)
      cursor = page.next_cursor
    }
    assert.equal(whole.total, 8, 'control: five expenses and three courier rows match')
    assert.equal(first.total, whole.total)
    assert.deepEqual(walked.map(key), whole.fees.map(key))
    assert.deepEqual(offsets.map(key), whole.fees.map(key))
    assert.deepEqual(walked.map((row) => row.cashier_name), whole.fees.map((row) => row.cashier_name))
  })

  console.log(`\n${passed} passed, ${failed} failed.`)
  if (failed) process.exit(1)
})().catch((error) => { console.error(error); process.exit(1) })
