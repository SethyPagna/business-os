'use strict'
// One shift with refunds by bank, in riel, on a debt and without a method: every place that shows refund money gives the sum worked out from the raw rows,
// and still does after the method is renamed and merged, which rewrites the refunds as it rewrites the sales.
// Whole Worker, full schema (harness/exact-shop.cjs); Telegram is answered here, nothing is sent. Run: node scripts/test-refund-methods-readers-pure.cjs
const { createExactShop, SHOP, assert } = require('./harness/exact-shop.cjs')

const SERUM = 101 // 12.50 each
const DAY = '2026-12-10'
const RATE = 4080
const PASSWORD = 'exact-world-first-password-1' // the made-up administrator of harness/exact-world.cjs
const part = (method) => (usd, khr = 0) => ({ method, amount_usd: usd, amount_khr: khr })
const cash = part('Cash'), aba = part('ABA'), wing = part('Wing')
const round = (value) => Math.round(value * 100) / 100
const METHODS = ['Cash', 'ABA', 'Wing', 'Acleda']

async function suite(sourceEdits) {
  const log = (text) => { if (!sourceEdits) console.log(`PASS ${text}`) }
  const shop = await createExactShop({ rate: RATE, changeRate: 4000, loyalty: false, sourceEdits, bindings: { TELEGRAM_BOT_TOKEN: '1:test' },
    settings: { pos_payment_methods: JSON.stringify(METHODS), telegram_chat_id: '-100200', telegram_language: 'en' } })
  const { world } = shop
  let sent = []
  world.answerOutside = (url, init) => {
    if (!url.startsWith('https://api.telegram.org/')) return null
    if (url.endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text)
    return new Response('{"ok":true,"result":{}}', { headers: { 'content-type': 'application/json' } })
  }
  const ok = (answer, what) => { assert.ok(answer.status < 300, `${what}: ${answer.status} ${answer.text.slice(0, 300)}`); return answer.json }
  const giveBack = async (sale, units, refund) => ok(await shop.returnItems(sale, [{ item: shop.saleItems(sale)[0].id, quantity: units }], refund ? { refund_payments: refund } : {}), 'return').id
  const parts = (id) => JSON.parse(world.row('SELECT refund_payments AS j FROM returns WHERE id=?', id).j)

  /** The same figures from the raw rows, with nothing of the product: what each sale received less what each return handed out. */
  const books = () => {
    const methods = {}, drawer = { usd: 0, khr: 0 }, refunds = { value: 0, debt: 0, cashUsd: 0, cashKhr: 0 }
    const move = (method, usd, khr, sign) => {
      methods[method] = (methods[method] ?? 0) + sign * (usd + khr / RATE)
      if (method === 'Cash') { drawer.usd += sign * usd; drawer.khr += sign * khr }
    }
    for (const sale of world.rows('SELECT * FROM sales ORDER BY id')) for (const row of JSON.parse(sale.payment_details)) move(row.method, row.amount_usd || 0, row.amount_khr || 0, 1)
    for (const row of world.rows("SELECT r.*,s.payment_method AS sold_by FROM returns r JOIN sales s ON s.id=r.sale_id WHERE r.status<>'cancelled' ORDER BY r.id")) {
      const list = row.refund_payments == null ? [{ method: row.sold_by, amount_usd: row.total_refund_usd - row.owed_reduction_usd, amount_khr: 0 }] : JSON.parse(row.refund_payments)
      refunds.value += row.total_refund_usd; refunds.debt += row.owed_reduction_usd
      for (const out of list) {
        move(out.method, out.amount_usd, out.amount_khr, -1)
        if (out.method === 'Cash') { refunds.cashUsd += out.amount_usd; refunds.cashKhr += out.amount_khr }
      }
    }
    return { methods: Object.fromEntries(Object.entries(methods).map(([name, value]) => [name, round(value)]).sort()), drawer: { usd: round(drawer.usd), khr: drawer.khr },
      refunds: { value: round(refunds.value), debt: round(refunds.debt), cashUsd: round(refunds.cashUsd), cashKhr: refunds.cashKhr } }
  }
  /** What the pages and reports say. */
  const told = async (shift) => {
    world.fresh()
    const range = `startDate=${DAY}&endDate=${DAY}`
    const grouped = ok(await shop.call('GET', `/api/reports/grouped?by=payment_method&${range}`), 'by payment method').rows
    const overview = ok(await shop.call('GET', `/api/reports/overview?${range}`), 'overview')
    const report = ok(await shop.call('GET', `/api/returns/report?${range}`), 'returns report').totals
    const { expected } = ok(await shop.call('GET', `/api/shifts/${shift}/history`), 'the shift').shift.reconciliation
    const day = ok(await shop.call('GET', `/api/sales/day-report?date=${DAY}`), 'day report')
    const refunds = (row) => ({ value: row.refund_usd, debt: row.owed_reduction_usd, cashUsd: row.cash_refund_usd, cashKhr: row.cash_refund_khr })
    return { grouped, day: day.payment_methods, byOverview: overview.sales.payment_methods, overview: refunds(overview.returns.totals), report: refunds(report), drawer: { usd: round(expected.usd - 100), khr: expected.khr } }
  }
  const byMethod = (rows) => Object.fromEntries(rows.map((row) => [row.payment_method ?? row.label, round(row.collected_usd ?? row.collected_total_usd)]).sort())
  const agree = async (shift, right, at) => {
    const own = books()
    assert.deepEqual(own, right, `${at}: the books, as worked out by hand`)
    const said = await told(shift)
    assert.deepEqual(byMethod(said.grouped), own.methods, `${at}: collected by payment method`)
    assert.deepEqual(byMethod(said.byOverview), own.methods, `${at}: the overview by method`)
    assert.deepEqual(byMethod(said.day), own.methods, `${at}: the day report by method`)
    assert.deepEqual(said.overview, own.refunds, `${at}: refunds in the overview of the day`)
    assert.deepEqual(said.report, own.refunds, `${at}: Returns report`)
    assert.deepEqual(said.drawer, own.drawer, `${at}: what the shift expects in the drawer`)
  }

  try {
    await world.run(async () => {
      world.raw.prepare(`INSERT INTO shift_sessions(shift_code,user_id,user_name,branch_id,branch_name,business_date,opened_at,closed_at,opening_float_usd,opening_float_khr,opening_float_usd_registered,opening_float_khr_registered,scope_mode)
        VALUES('S-1',?,'clerk',?,'Shop',?,?,?,100,0,1,1,'shop_wide')`).run(world.users.clerk, SHOP, DAY, `${DAY}T01:00:00.000Z`, `${DAY}T10:00:00.000Z`)
      const shift = world.row("SELECT id FROM shift_sessions WHERE shift_code='S-1'").id
      const sell = async (quantity, payment, status = 'completed') => ok(await shop.sell({ items: [{ product: SERUM, quantity }], payment, status }), 'sell').id
      const byBank = await giveBack(await sell(2, [cash(25)]), 1, [aba(12.5)])
      const mixed = await giveBack(await sell(2, [aba(25)]), 1, [aba(5), cash(0, 30600)]) // 7.50 = 30,600 riel
      await giveBack(await sell(4, [wing(30)], 'awaiting_payment'), 2, [cash(0, 20400)]) // 20.00 of the 25.00 lowers the debt, 5.00 = 20,400 riel
      await giveBack(await sell(2, [cash(25)]), 1) // a page from before: no method named
      world.exec(`UPDATE sales SET created_at='${DAY} 02:00:00'; UPDATE returns SET created_at='${DAY} 03:00:00'`)
      const refunds = { value: 62.5, debt: 20, cashUsd: 12.5, cashKhr: 51000 }, drawer = { usd: 37.5, khr: -51000 }
      await agree(shift, { methods: { ABA: 7.5, Cash: 25, Wing: 30 }, drawer, refunds }, 'recorded')
      log('bank, riel, debt and no method: overview, Returns report, shift, by method all equal the raw rows')

      const line = (text) => sent.map((message) => message.split('\n').find((row) => row.includes('Refund:'))).some((row) => row?.includes(text))
      assert.ok(line('Refund: $12.50 (ABA)') && line('Refund: $5.00 (ABA) + 30,600៛ (Cash)') && line('Refund: 20,400៛ (Cash)'), JSON.stringify(sent))
      log('Telegram names the same parts')

      const stored = world.rows('SELECT id,sale_id,refund_payments FROM returns ORDER BY id')
      const sales = new Map(ok(await shop.call('GET', '/api/sales?page_size=50'), 'sales').map((row) => [row.id, row]))
      const listed = new Map(ok(await shop.call('GET', '/api/returns?page_size=50'), 'returns').map((row) => [row.id, row]))
      const exported = new Map(ok(await shop.call('GET', `/api/returns/export?startDate=${DAY}&endDate=${DAY}&scope=customer`), 'the export').rows.map((row) => [row.id, row]))
      for (const row of stored) {
        assert.equal(listed.get(row.id).refund_payments, row.refund_payments, 'the list row')
        assert.equal(exported.get(row.id).refund_payments, row.refund_payments, 'the export')
        assert.equal(ok(await shop.call('GET', `/api/returns/${row.id}`), 'details').refund_payments, row.refund_payments, 'the details')
        assert.deepEqual(JSON.parse(sales.get(row.sale_id).refund_payments ?? 'null'), JSON.parse(row.refund_payments), 'the sale, for its receipt')
      }
      const twice = world.row('SELECT sale_id FROM returns WHERE id=?', byBank).sale_id
      const again = await giveBack(twice, 1, [aba(2), cash(10.5)])
      const held = async () => ok(await shop.call('GET', '/api/sales?page_size=50'), 'sales').find((row) => row.id === twice).refund_payments
      assert.deepEqual(JSON.parse(await held()).map((row) => [row.method, row.amount_usd]), [['ABA', 12.5], ['ABA', 2], ['Cash', 10.5]], 'two returns of one sale: the parts of both')
      world.exec(`UPDATE returns SET refund_payments=NULL,refund_rate=NULL,refund_cash_usd=NULL,refund_cash_khr=NULL WHERE id=${again}`); world.fresh()
      assert.equal(await held(), undefined, 'one of them does not say: the receipt names no method rather than a part of them')
      ok(await shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('no'), field: 'status', source: 'completed', target: 'cancelled', items: [{ id: again, expected_status: 'completed', expected_method: world.row('SELECT return_type FROM returns WHERE id=?', again).return_type, expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', again).updated_at }] }), 'cancel')
      log('list, details, export and the receipt of the sale carry what was stored')

      const impact = async (from, to) => ok(await shop.call('GET', `/api/settings/payment-methods/impact?from=${from}&to=${encodeURIComponent(to)}`), 'impact')
      const rename = async (from, to) => ok(await shop.call('POST', '/api/settings/payment-methods/replace', { from, to, scope: 'linked', currentPassword: PASSWORD }), 'rename')
      assert.equal((await impact('ABA', 'ABA Bank')).live_snapshots.refunds, 2)
      assert.equal((await rename('ABA', 'ABA Bank')).linkedRefunds, 2)
      assert.deepEqual(parts(byBank), [{ method: 'ABA Bank', amount_usd: 12.5, amount_khr: 0, cash: 0 }])
      assert.deepEqual(parts(mixed), [{ method: 'ABA Bank', amount_usd: 5, amount_khr: 0, cash: 0 }, { method: 'Cash', amount_usd: 0, amount_khr: 30600, cash: 1 }])
      await agree(shift, { methods: { 'ABA Bank': 7.5, Cash: 25, Wing: 30 }, drawer, refunds }, 'renamed')
      log('renamed: the refunds follow the new name, no money moves')
      await rename('ABA Bank', 'Wing')
      await agree(shift, { methods: { Cash: 25, Wing: 37.5 }, drawer, refunds }, 'merged')
      log('merged into another method: one row with both')
    })
    // A method only refunds were paid with: the page asks for the linked rename only when the preview counts something.
    await world.run(async () => {
      const sale = ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [cash(25)] }), 'sell').id
      const id = await giveBack(sale, 1, [part('acleda')(12.5)])
      const before = world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at
      const preview = ok(await shop.call('GET', '/api/settings/payment-methods/impact?from=Acleda&to=Bakong'), 'impact')
      assert.equal(preview.linked_records, 1, 'a refund alone counts as a linked record, whatever its capitals')
      const scope = { from: 'Acleda', to: 'Bakong', scope: 'linked', currentPassword: PASSWORD }
      assert.equal((await shop.call('POST', '/api/settings/payment-methods/replace', { ...scope, currentPassword: 'wrong' })).status, 403)
      assert.equal(parts(id)[0].method, 'acleda', 'refused: nothing changed')
      assert.equal(ok(await shop.call('POST', '/api/settings/payment-methods/replace', scope), 'rename').linkedRefunds, 1)
      assert.equal(parts(id)[0].method, 'Bakong')
      assert.notEqual(world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at, before, 'an edit window that is open sees the change')
      log('a method used by refunds only is counted and renamed')
    })
  } finally { world.dispose() }
}

;(async () => {
  await suite()
  for (const [name, edit] of [
    ['the rename leaves the refunds', ["{ sql: REFUND_RENAME_SQL, params: { from, target: to, stamp } }", "{ sql: 'SELECT 1', params: {} }"]],
    ['the sale does not carry the methods', ["group.parts && typeof row.refund_payments === \"string\"", 'false']],
    ['the preview leaves the refunds out',['impact.linkedSales + impact.linkedDetails + refunds', 'impact.linkedSales + impact.linkedDetails']],
  ]) {
    await assert.rejects(suite({ bundle: [edit] }), { code: 'ERR_ASSERTION' }, `control: ${name}: this test must fail`)
    console.log(`PASS control: ${name}`)
  }
  console.log('refund methods, every reader: all checks passed')
})().catch((error) => { console.error(error); process.exit(1) })
