'use strict'
// Several choices at once on the contact lists and the three money reports, on the REAL routes/contacts.ts over the full migration chain (6.0.3912).
// One choice must answer as before; several answer the union; every value of a closed list is the same as no filter, rows with NULL or 0 included.
//
// Run (from cloudflare/): node scripts/test-contact-filter-picks-native.cjs
const assert = require('node:assert/strict')
const { createFeesWorld } = require('./harness/fees_world.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

let passed = 0
let failed = 0
async function check(name, run) {
  try { await run(); passed += 1; console.log(`PASS ${name}`) }
  catch (error) { failed += 1; console.log(`FAIL ${name}\n${error.stack || error}`) }
}

const enc = (list) => encodeURIComponent(JSON.stringify(list))
const sorted = (list) => [...list].sort((a, b) => (a > b ? 1 : a < b ? -1 : 0))
const many = Array.from({ length: 51 }, (_, i) => `n${i}`)

function world() {
  let user = null
  const sent = []
  const w = createFeesWorld({
    overrides: {
      '../lib/auth': { requireAuth: async (c, next) => { c.set('user', user); return next() } },
      '../lib/phoneCache': { cachedPhoneJson: async (request, ctx, who, version, ttl, producer) => producer() },
      '../lib/cache': { bumpVersion: async () => {}, bumpVersions: async () => {}, getVersionWithFallback: async () => '1', getVersionsWithFallback: async (env, names) => names.map(() => '1'), cacheIdentity: () => ({ scope: 'neutral' }) },
    },
  })
  const { Hono } = require('hono')
  const app = new Hono()
  app.route('/api', w.load('routes/contacts.ts').default)
  const log = []
  const prepare = w.raw.prepare.bind(w.raw)
  w.raw.prepare = (sql) => {
    log.push(sql)
    const statement = prepare(sql)
    for (const method of ['all', 'get']) {
      const real = statement[method].bind(statement)
      statement[method] = (params) => { sent.push({ sql, params }); return real(params) }
    }
    return statement
  }
  async function get(url, as = w.users.admin) {
    user = as
    const response = await app.request(url, {}, {}, { waitUntil: (p) => p, passThroughOnException() {} })
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch { json = text }
    return { status: response.status, json }
  }
  async function ok(url) {
    const r = await get(url)
    assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.json).slice(0, 300)}`)
    return r.json
  }
  return { w, get, ok, log, sent }
}

function seed({ w }) {
  const sql = w.sql
  for (const table of ['customers', 'suppliers', 'delivery_contacts']) sql.exec(`DELETE FROM ${table}`)
  sql.exec("INSERT INTO branches (id, name, role, is_active) VALUES (1, 'Store', 'shop', 1), (2, 'Second', 'shop', 1)")
  const genders = ['male', 'Female', 'other', '', null, 'unknown']
  for (const table of ['customers', 'suppliers', 'delivery_contacts']) {
    genders.forEach((gender, i) => sql.prepare(`INSERT INTO ${table} (id, name, gender) VALUES (?, ?, ?)`).run(i + 1, `${table[0]}${i + 1}`, gender))
  }
  const ar = sql.prepare(`INSERT INTO customer_receivables (id, legacy_id, customer_name, invoice_date, total_amount_usd, outstanding_balance_usd, status, source_file, source_row)
    VALUES (?, ?, ?, ?, 10, ?, 'x', 'f', 1)`)
  ;[['Smith, John', 5], ['Dara', -2], ['Sok', 0], ['Dara', 3], ['Vy', 0]].forEach(([name, out], i) => ar.run(i + 1, i + 1, name, `2026-10-0${i + 1} 03:00:00`, out))
  const ap = sql.prepare(`INSERT INTO supplier_invoices (id, source_branch, legacy_id, supplier_name, invoice_date, total_amount_usd, outstanding_balance_usd, status, source_file, source_row)
    VALUES (?, ?, ?, ?, ?, 10, ?, 'x', 'f', 1)`)
  ;[['warehouse', 'Acme, Inc', 5], ['shop', 'Beta', 0], ['warehouse', 'Beta', -1], ['shop', 'Gamma', 2]].forEach(([branch, name, out], i) => ap.run(i + 1, branch, i + 1, name, `2026-10-0${i + 1} 03:00:00`, out))
  seedStockFixture(sql, () => {
    sql.exec("INSERT INTO products (id, name, is_active) VALUES (1, 'Serum', 1)")
    sql.exec("UPDATE suppliers SET name = 'Acme, Inc' WHERE id = 1")
    sql.exec("UPDATE suppliers SET name = 'Beta' WHERE id = 2")
    const lot = sql.prepare(`INSERT INTO product_batches (id, variant_product_id, batch_key, received_at, supplier_id, supplier_name, received_branch_id, received_quantity, received_cost_usd)
      VALUES (?, 1, ?, ?, ?, ?, ?, 5, ?)`)
    ;[[1, '2026-10-01', 1, 'Acme, Inc', 1, 10], [2, '2026-10-02', 2, 'Beta', 2, 20], [3, '2026-10-03', null, 'Gamma', 1, 30],
      [4, '2026-10-04', null, null, 2, 40], [5, '2026-10-05', null, null, null, 50]].forEach(([id, day, sid, name, branch, cost]) => lot.run(id, `k${id}`, day, sid, name, branch, cost))
  })
}

;(async () => {
  const t = world()
  seed(t)
  const { ok, get, log, sent } = t

  for (const path of ['customers', 'suppliers', 'delivery-contacts']) {
    await check(`${path}: several genders, with unspecified, one choice as before, all four = no filter`, async () => {
      const ids = async (qs) => sorted((await ok(`/api/${path}?page=1&pageSize=50&${qs}`)).items.map((row) => row.id))
      assert.deepEqual(await ids('gender=male,female'), [1, 2])
      assert.deepEqual(await ids(`gender=${enc(['female', 'unspecified'])}`), [2, 4, 5])
      assert.deepEqual(await ids('gender=male,nonsense'), [1])
      assert.deepEqual(await ids('gender=unspecified'), [4, 5])
      assert.deepEqual(await ids('gender=foo'), [], 'an unknown choice never widens to all')
      assert.deepEqual(await ids('gender=foo,bar'), [])
      for (const none of ['gender=%2C', 'gender=[]', 'gender=[%22%22]']) assert.deepEqual(await ids(none), [], `a blank choice finds nothing: ${none}`)
      assert.deepEqual(await ids('gender=male,female,other,unspecified'), [1, 2, 3, 4, 5, 6])
      assert.deepEqual(await ids('gender=all'), [1, 2, 3, 4, 5, 6])
      const unpaged = await ok(`/api/${path}?gender=male,other`)
      assert.deepEqual(sorted(unpaged.map((row) => row.id)), [1, 3])
      sent.length = 0
      await ids('gender=male')
      assert.ok(sent.some((s) => /lower\(trim\(COALESCE\(gender, ''\)\)\) = @gender(?![0-9])/.test(s.sql)), 'one choice keeps the equality')
      const r = await get(`/api/${path}?page=1&gender=${enc(many)}`)
      assert.equal(r.status, 400)
      assert.match(r.json.error, /at most 50/)
    })
  }

  await check('a filtered gender page: the total and the years belong to the same choices', async () => {
    const r = await ok('/api/customers?page=1&pageSize=1&gender=male,female')
    assert.deepEqual([r.total, r.totalPages, r.items.length], [2, 2, 1])
    const digits = await ok('/api/customers?page=1&pageSize=50&gender=male,female&search=012345')
    assert.equal(digits.total, 0)
  })

  const ar = async (qs) => {
    const r = await ok(`/api/customers/reports/ar-invoices?page_size=50&${qs}`)
    assert.equal(r.total_invoices, r.invoices.length, qs)
    assert.equal(r.totals.total_usd, r.invoices.length * 10, qs)
    return sorted(r.invoices.map((row) => row.id))
  }
  await check('receivables: several customers (a comma in a name), several statuses, all three = no filter', async () => {
    assert.deepEqual(await ar('customer=' + encodeURIComponent('Smith, John')), [1])
    assert.deepEqual(await ar('customer=' + enc(['smith, john', 'DARA'])), [1, 2, 4])
    assert.deepEqual(await ar('status=outstanding,overpaid'), [1, 2, 4])
    assert.deepEqual(await ar('status=' + enc(['overpaid', 'settled'])), [2, 3, 5])
    assert.deepEqual(await ar('status=settled'), [3, 5])
    assert.deepEqual(await ar('status=outstanding,overpaid,settled'), [1, 2, 3, 4, 5])
    assert.deepEqual(await ar('status=foo'), [], 'an unknown choice never widens to all')
    assert.deepEqual(await ar('status=settled,foo'), [3, 5])
    assert.deepEqual(await ar('customer=all&status=all'), [1, 2, 3, 4, 5])
    assert.deepEqual(await ar(`status=outstanding,overpaid&customer=${enc(['Dara', 'Vy'])}`), [2, 4])
    const r = await get(`/api/customers/reports/ar-invoices?customer=${enc(many)}`)
    assert.equal(r.status, 400)
    assert.match(r.json.error, /at most 50/)
  })

  const ap = async (qs) => {
    const r = await ok(`/api/suppliers/reports/ap-invoices?page_size=50&${qs}`)
    assert.equal(r.total_invoices, r.invoices.length, qs)
    return sorted(r.invoices.map((row) => row.id))
  }
  await check('payables: branch, supplier and status lists; both values = no filter', async () => {
    assert.deepEqual(await ap('branch=warehouse,shop'), [1, 2, 3, 4])
    assert.deepEqual(await ap('branch=shop'), [2, 4])
    assert.deepEqual(await ap('branch=foo'), [], 'an unknown choice never widens to all')
    assert.deepEqual(await ap('status=foo'), [])
    assert.deepEqual(await ap('supplier=' + encodeURIComponent('Acme, Inc')), [1])
    assert.deepEqual(await ap('supplier=' + enc(['acme, inc', 'Gamma'])), [1, 4])
    assert.deepEqual(await ap('status=paid'), [2, 3])
    assert.deepEqual(await ap('status=outstanding,paid'), [1, 2, 3, 4])
    assert.deepEqual(await ap(`branch=shop&supplier=${enc(['Beta', 'Gamma'])}&status=outstanding`), [4])
    const r = await get(`/api/suppliers/reports/ap-invoices?supplier=${enc(many)}`)
    assert.equal(r.status, 400)
    assert.match(r.json.error, /at most 50/)
  })

  const invoices = async (qs) => ok(`/api/suppliers/reports/stock-in-invoices?page_size=50&${qs}`)
  const days = (r) => sorted(r.invoices.map((row) => row.received_day.slice(8)))
  await check('stock-in invoices: several branches and supplier keys, a comma in a name key, totals and hidden count', async () => {
    const two = await invoices('branch_id=1,2')
    assert.deepEqual(days(two), ['01', '02', '03', '04'])
    assert.equal(two.totals.cost_usd, 100)
    assert.equal(two.totals.invoices_without_branch, 1, 'the group without a branch is counted while the filter is on')
    assert.deepEqual(days(await invoices('branch_id=1,abc')), ['01', '03'])
    assert.deepEqual(days(await invoices('branch_id=abc')), [], 'an unknown choice never widens to all')
    assert.deepEqual(days(await invoices('branch_id=abc,def')), [])
    assert.deepEqual(days(await invoices('branch_id=all')), ['01', '02', '03', '04', '05'])
    const keys = await invoices('supplier=' + enc(['id:1', 'none']))
    assert.deepEqual(days(keys), ['01', '04', '05'])
    assert.equal(keys.totals.cost_usd, 100)
    assert.equal(keys.total_invoices, 3)
    assert.equal(keys.totals.invoices_without_branch, 0)
    assert.deepEqual(days(await invoices('supplier=' + encodeURIComponent('name:gamma'))), ['03'])
    assert.deepEqual(days(await invoices('supplier=' + enc(['name:gamma', 'id:2']) + '&branch_id=2')), ['02'])
    const comma = 'name:foo, bar'
    assert.deepEqual(days(await invoices('supplier=' + encodeURIComponent(comma))), [])
    assert.deepEqual(days(await invoices('supplier=all')), ['01', '02', '03', '04', '05'])
    for (const qs of [`supplier=${enc(many)}`, `branch_id=${many.map((_, i) => i + 1).join(',')}`]) {
      const r = await get(`/api/suppliers/reports/stock-in-invoices?${qs}`)
      assert.equal(r.status, 400, qs.slice(0, 40))
    }
    const wide = await invoices(`branch_id=${Array.from({ length: 50 }, (_, i) => i + 1).join(',')}&supplier=${enc(['id:1', 'name:gamma', ...many.slice(0, 48)])}`)
    assert.deepEqual(days(wide), ['01', '03'], '50 of each is accepted: each list is one bound value')
  })

  await check('stock-in invoices keep the forced index and the one statement; one choice keeps the equality', async () => {
    log.length = 0
    await invoices('branch_id=1&supplier=id:1')
    const report = log.filter((sql) => /json_group_array/.test(sql))
    assert.equal(report.length, 1)
    assert.match(report[0], /INDEXED BY idx_product_batches_invoice_groups\s+WHERE [\s\S]*pb\.received_branch_id = @branchId\b/)
    assert.match(report[0], /k\.supplier_key = @supplierKey\b/)
  })

  await check('stock-in invoice lines: several branches, one unreadable id ignored, more than 50 refused', async () => {
    const lines = async (qs) => (await ok(`/api/suppliers/reports/stock-in-invoice-lines?supplier_key=none&day=2026-10-04&${qs}`)).total_lines
    assert.equal(await lines('branch_id=1,2'), 1)
    assert.equal(await lines('branch_id=1,3'), 0)
    assert.equal(await lines('branch_id=abc'), 0)
    assert.equal(await lines('branch_id=abc,def'), 0)
    const r = await get(`/api/suppliers/reports/stock-in-invoice-lines?supplier_key=none&day=2026-10-04&branch_id=${many.map((_, i) => i + 1).join(',')}`)
    assert.equal(r.status, 400)
  })

  console.log(`\n${passed} passed, ${failed} failed.`)
  if (failed) process.exit(1)
})().catch((error) => { console.error(error); process.exit(1) })
