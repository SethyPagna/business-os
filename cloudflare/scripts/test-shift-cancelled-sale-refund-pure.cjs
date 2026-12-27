'use strict'
// A refund and the later cancel of the same sale must not take the same money out of a drawer twice.
//
// Every standing refund counts in full, in the shift and the currency that paid it. A cancelled sale keeps counting as cash received for what those refunds paid
// back: K, the smaller of the cash it took and the cash refunded for it (lib/shiftReconciliation.ts cashKeptByCancelledSale). So the two take off only what left.
//
// The REAL module on the REAL migration chain. The table is the one the rule was worked out on by hand: opening 100.00 and 0 riel, one sale of 25.00 at 4,100 riel,
// each unit 12.50, a riel refund of one unit 51,200 (whole notes). A row runs as payments version 0 (tender on the sale) and 1 (sale_payment_events) where both can
// hold it. Cash handed back at a cancel in a LATER shift is in no shift, so in such a row the two shifts together, not each, are what the box saw.
//
// Run (from cloudflare/): node scripts/test-shift-cancelled-sale-refund-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { transformSync } = require('esbuild')
const Database = require('better-sqlite3')
const { loadAll } = require('./harness/load_migrations.cjs')

const src = path.join(__dirname, '..', 'src')
const sql = new Database(':memory:')
sql.pragma('foreign_keys = OFF')
for (const text of loadAll()) sql.exec(text)
sql.exec('DROP TRIGGER sale_payment_events_append_only_delete') // the table is emptied between rows
sql.exec(`INSERT INTO settings(key,value) VALUES('pos_payment_methods','["Cash","ABA"]') ON CONFLICT(key) DO UPDATE SET value=excluded.value`)

const seen = []
const db = { prepare(text) { const run = (kind) => (params = {}) => { seen.push(text); return sql.prepare(text)[kind](params) }; return { get: run('get'), all: run('all') } } }
const modules = new Map()
function load(file) {
  if (file.endsWith('/lib/db.ts')) return { getDb: () => db }
  if (modules.has(file)) return modules.get(file).exports
  const mod = { exports: {} }; modules.set(file, mod)
  const code = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  new Function('require', 'module', 'exports', code)((id) => (id.startsWith('.') ? load(path.posix.join(path.posix.dirname(file), id) + '.ts') : require(id)), mod, mod.exports)
  return mod.exports
}
const recon = load(path.join(src, 'lib', 'shiftReconciliation.ts').replaceAll('\\', '/'))

const shiftOn = (day, more = {}) => ({
  scope_mode: 'shop_wide', user_id: 7, branch_id: 1, opened_at: `2026-12-0${day}T01:00:00.000Z`, closed_at: `2026-12-0${day}T10:00:00.000Z`,
  opening_float_usd: 100, opening_float_khr: 0, closing_counted_usd: 100, closing_counted_khr: 0, ...more,
})
const at = (day, minute) => `2026-12-0${day} 03:${String(minute).padStart(2, '0')}:00`
const NOW = Date.parse('2026-12-09T00:00:00.000Z')

// A payment: its day, its lines [method, dollars, riel], the change marked as given [dollars, riel].
const cash = (usd, khr = 0) => ['Cash', usd, khr]
const pay = (lines, { day = 1, change, details } = {}) => ({ day, lines, change, details })
const CASH = [pay([cash(25)])]
const RIEL = [pay([cash(0, 102500)])]
const MIXED = [pay([cash(10), ['ABA', 15, 0]])]

const ONE_RATE = { rate: 4100, changeRate: 4100 }
let RATES = ONE_RATE // the rate of the sale, and the rate its change was given at
function clear(rates = ONE_RATE) { RATES = rates; sql.exec('DELETE FROM sale_payment_events; DELETE FROM returns; DELETE FROM sales; DELETE FROM fees') }
const money = (payment) => ({
  method: [...new Set(payment.lines.map(([method]) => method))].join(' + '), usd: payment.lines.reduce((n, line) => n + line[1], 0), khr: payment.lines.reduce((n, line) => n + line[2], 0),
  details: payment.details ?? JSON.stringify(payment.lines.map(([method, amount_usd, amount_khr]) => ({ method, amount_usd, amount_khr }))),
  change: payment.change ?? [0, 0], actual: payment.change ? 1 : 0, rate: payment.change ? RATES.changeRate : null,
})
/** The sale is rung on day 1. Version 0 holds one tender on the sale, version 1 one event per payment. */
function sell(version, payments, { cashier = 7, id = 1, total = 25 } = {}) {
  const whole = payments.length === 1 ? payments[0] : pay(payments.flatMap((payment) => payment.lines))
  const m = whole.lines.length ? money(whole) : { method: null, usd: 0, khr: 0, details: null, change: [0, 0], actual: 0, rate: null }
  sql.prepare(`INSERT INTO sales(id,receipt_number,branch_id,cashier_id,sale_status,created_at,payment_method,payment_details,amount_paid_usd,amount_paid_khr,change_usd,change_khr,change_is_actual,
      change_exchange_rate,exchange_rate,total_usd,payments_version) VALUES(?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, `R-${id}`, cashier, m.usd || m.khr ? 'completed' : 'awaiting_payment', at(1, 1), m.method, m.details, m.usd, m.khr, m.change[0], m.change[1], m.actual, m.rate, RATES.rate, total, version)
  if (version === 1) payments.filter((payment) => payment.lines.length).forEach((payment, index) => {
    const e = money(payment)
    // An unreadable tender moved to version 1 as an opening event outside the drawer.
    sql.prepare(`INSERT INTO sale_payment_events(event_id,sale_id,direction,origin,payment_method,payment_details,amount_paid_usd,amount_paid_khr,change_usd,change_khr,change_is_actual,
        change_exchange_rate,exchange_rate,drawer_effect,received_at,branch_id,cashier_id) VALUES(?,?,'in',?,?,?,?,?,?,?,?,?,?,?,?,1,?)`)
      .run(`e-${id}-${index}`, id, index ? 'collect' : 'opening', e.method, payment.details ? '[]' : e.details, e.usd, e.khr, e.change[0], e.change[1], e.actual, e.rate, RATES.rate, payment.details ? 0 : 1, at(payment.day, 1), cashier)
  })
}
let returned = 0
/** One return: its value in dollars, less what only lowered a debt; paid in dollars, or in whole riel notes; or by the methods it names, [method, dollars, riel]. */
function refund(day, usd, { riel = false, owed = 0, cashier = 7, branch = 1, status = 'completed', sale = 1, parts } = {}) {
  returned += 1
  const cashOf = (column) => parts.reduce((sum, part) => sum + (part[0] === 'Cash' ? part[column] : 0), 0)
  const named = parts ? [JSON.stringify(parts.map(([method, amount_usd, amount_khr]) => ({ method, amount_usd, amount_khr, cash: method === 'Cash' ? 1 : 0 }))), RATES.rate, cashOf(1), cashOf(2)] : [null, null, null, null]
  sql.prepare(`INSERT INTO returns(id,sale_id,return_number,branch_id,cashier_id,status,return_scope,created_at,total_refund_usd,total_refund_khr,owed_reduction_usd,refund_currency,exchange_rate,
      refund_payments,refund_rate,refund_cash_usd,refund_cash_khr)
    VALUES(?,?,?,?,?,?,'customer',?,?,?,?,?,?,?,?,?,?)`).run(returned, sale, `RET-${returned}`, branch, cashier, status, at(day, 10), usd, usd * RATES.rate, owed, riel ? 'KHR' : 'USD', RATES.rate, ...named)
}
const cancel = (id = 1) => sql.prepare("UPDATE sales SET status_before_cancel=sale_status, sale_status='cancelled', cancelled_at=datetime('now') WHERE id=?").run(id)
const bringBack = (id = 1) => sql.prepare('UPDATE sales SET sale_status=status_before_cancel, status_before_cancel=NULL, cancelled_at=NULL WHERE id=?').run(id)
const drawer = (day, more) => recon.loadShiftReconciliation({}, shiftOn(day, more), NOW)
const effect = async (day, more) => { const r = await drawer(day, more); return [Math.round((r.expected.usd - 100) * 100) / 100, r.expected.khr] }

let passed = 0
const check = async (name, run) => { clear(); await run(); passed += 1; console.log(`PASS ${name}`) }

const H = 12.5
const BOTH = [0, 1]
// [what happened, payments, refunds [day, dollars, options], effect on shift 1 and shift 2, versions, more]; the sale is cancelled at the end.
const TABLE = [
  ['25 cash, cancel', CASH, [], [[0, 0], [0, 0]]],
  ['25 cash, 1 back, cancel', CASH, [[1, H]], [[0, 0], [0, 0]]],
  ['25 cash, both back, cancel', CASH, [[1, 25]], [[0, 0], [0, 0]]],
  ['25 cash, both back in two returns, cancel', CASH, [[1, H], [1, H]], [[0, 0], [0, 0]]],
  ['25 cash | 1 back, cancel', CASH, [[2, H]], [[12.5, 0], [-12.5, 0]]],
  ['25 cash | both back, cancel', CASH, [[2, 25]], [[25, 0], [-25, 0]]],
  ['25 cash, 1 back | 1 back, cancel', CASH, [[1, H], [2, H]], [[12.5, 0], [-12.5, 0]]],
  ['25 cash, its return cancelled, cancel', CASH, [[1, H, { status: 'cancelled' }]], [[0, 0], [0, 0]]],
  ['ABA 25, 1 back, cancel', [pay([['ABA', 25, 0]])], [[1, H]], [[-12.5, 0], [0, 0]]],
  ['ABA 25, both back, cancel', [pay([['ABA', 25, 0]])], [[1, 25]], [[-25, 0], [0, 0]]],
  ['ABA 25 | 1 back, cancel', [pay([['ABA', 25, 0]])], [[2, H]], [[0, 0], [-12.5, 0]]],
  ['10 cash + 15 ABA, 1 back, cancel', MIXED, [[1, H]], [[-2.5, 0], [0, 0]]],
  ['5 cash + 20 ABA, 1 back, cancel', [pay([cash(5), ['ABA', 20, 0]])], [[1, H]], [[-7.5, 0], [0, 0]]],
  ['10 cash + 15 ABA | 1 back, cancel', MIXED, [[2, H]], [[10, 0], [-12.5, 0]]],
  ['10 cash + 15 ABA, cancel', MIXED, [], [[0, 0], [0, 0]]],
  ['25 cash, 1 back in riel, cancel', CASH, [[1, H, { riel: true }]], [[12.5, -51200], [0, 0]]],
  ['102,500 riel, 1 back in dollars, cancel', RIEL, [[1, H]], [[-12.5, 51300], [0, 0]]],
  ['102,500 riel, 1 back in riel, cancel', RIEL, [[1, H, { riel: true }]], [[0, 100], [0, 0]]],
  ['102,500 riel, both back in riel in two returns, cancel', RIEL, [[1, H, { riel: true }], [1, H, { riel: true }]], [[0, 100], [0, 0]]],
  ['102,500 riel, both back in dollars, cancel', RIEL, [[1, 25]], [[-25, 102500], [0, 0]]],
  ['102,500 riel | 1 back in riel, cancel', RIEL, [[2, H, { riel: true }]], [[0, 51300], [0, -51200]]],
  ['102,500 riel | 1 back in dollars, cancel', RIEL, [[2, H]], [[0, 51300], [-12.5, 0]]],
  ['10 cash + 61,500 riel, 1 back in dollars, cancel', [pay([cash(10, 61500)])], [[1, H]], [[-2.5, 10300], [0, 0]]],
  ['61,500 riel, then 10 cash as a second line, 1 back in dollars, cancel', [pay([cash(0, 61500), cash(10)])], [[1, H]], [[-12.5, 51300], [0, 0]]],
  ['30 cash, change 5, 1 back, cancel', [pay([cash(30)], { change: [5, 0] })], [[1, H]], [[0, 0], [0, 0]]],
  ['30 cash, change 20,500 riel, 1 back, cancel', [pay([cash(30)], { change: [0, 20500] })], [[1, H]], [[5, -20500], [0, 0]]],
  ['30 cash, change 20,500 riel, both back, cancel', [pay([cash(30)], { change: [0, 20500] })], [[1, 25]], [[5, -20500], [0, 0]]],
  ['not paid, 1 back, cancel', [], [[1, H, { owed: H }]], [[0, 0], [0, 0]]],
  ['part paid 10, 1 back (debt only), cancel', [pay([cash(10)])], [[1, H, { owed: H }]], [[0, 0], [0, 0]]],
  ['part paid 10, both back (15 debt, 10 cash), cancel', [pay([cash(10)])], [[1, 25, { owed: 15 }]], [[0, 0], [0, 0]]],
  ['part paid 10 | both back, cancel', [pay([cash(10)])], [[2, 25, { owed: 15 }]], [[10, 0], [-10, 0]]],
  // A later payment of a version 0 sale counts in the shift the sale was rung in, one of version 1 where it was taken (owner, 21 Oct).
  ['not paid | paid 25, 1 back, cancel (version 0)', [pay([cash(25)], { day: 2 })], [[2, H]], [[12.5, 0], [-12.5, 0]], [0]],
  ['not paid | paid 25, 1 back, cancel (version 1)', [pay([cash(25)], { day: 2 })], [[2, H]], [[0, 0], [0, 0]], [1]],
  ['10 cash | 15 cash, 1 back, cancel (version 1)', [pay([cash(10)]), pay([cash(15)], { day: 2 })], [[2, H]], [[10, 0], [-10, 0]], [1]],
  ['10 cash | 61,500 riel, 1 back in riel, cancel (version 1)', [pay([cash(10)]), pay([cash(0, 61500)], { day: 2 })], [[2, H, { riel: true }]], [[10, 0], [0, -40900]], [1]],
  ['61,500 riel | 10 cash, 1 back in dollars, cancel (version 1)', [pay([cash(0, 61500)]), pay([cash(10)], { day: 2 })], [[2, H]], [[0, 51300], [-12.5, 0]], [1]],
  // The refund names its methods: only cash leaves a drawer, and the cancel hands the sale's money back the way it came in.
  ['25 cash, 1 back by ABA, cancel', CASH, [[1, H, { parts: [['ABA', 12.5, 0]] }]], [[12.5, 0], [0, 0]]],
  ['25 cash | 1 back by ABA, cancel', CASH, [[2, H, { parts: [['ABA', 12.5, 0]] }]], [[12.5, 0], [0, 0]]],
  ['25 cash | 1 back by 10 ABA and 10,200 riel, cancel', CASH, [[2, H, { parts: [['ABA', 10, 0], ['Cash', 0, 10200]] }]], [[12.5, 0], [0, -10200]]],
  ['ABA 25, 1 back by ABA, cancel', [pay([['ABA', 25, 0]])], [[1, H, { parts: [['ABA', 12.5, 0]] }]], [[0, 0], [0, 0]]],
  ['10 cash + 15 ABA, both back by ABA, cancel', MIXED, [[1, 25, { parts: [['ABA', 25, 0]] }]], [[10, 0], [0, 0]]],
  ['10 cash + 15 ABA, 1 back by ABA, 1 back in cash without a method, cancel', MIXED, [[1, H, { parts: [['ABA', 12.5, 0]] }], [1, H]], [[-2.5, 0], [0, 0]]],
  ['10 cash | 15 ABA, 1 back by ABA, cancel (version 1)', [pay([cash(10)]), pay([['ABA', 15, 0]], { day: 2 })], [[2, H, { parts: [['ABA', 12.5, 0]] }]], [[0, 0], [0, 0]], [1]],
  ['part paid 10, both back (15 debt, 10 ABA), cancel', [pay([cash(10)])], [[1, 25, { owed: 15, parts: [['ABA', 10, 0]] }]], [[10, 0], [0, 0]]],
  // The unit is exchanged: the replacement sale takes the refund as cash of its own, less the change given or with the cash added.
  ['exchange for 4.75, first sale cancelled', CASH, [[1, H]], [[4.75, 0], [0, 0]], BOTH, (version) => sell(version, [pay([cash(12.5)], { change: [7.75, 0] })], { id: 2, total: 4.75 })],
  ['exchange for 21.99, first sale cancelled', CASH, [[1, H]], [[21.99, 0], [0, 0]], BOTH, (version) => sell(version, [pay([cash(12.5), cash(9.49)])], { id: 2, total: 21.99 })],
  ['exchange, both sales cancelled', CASH, [[1, H]], [[0, 0], [0, 0]], BOTH, (version) => { sell(version, [pay([cash(12.5)], { change: [7.75, 0] })], { id: 2, total: 4.75 }); cancel(2) }],
  ['1 back, cancel with a lost fee of 2.00', CASH, [[1, H]], [[-2, 0], [0, 0]], BOTH, () => sql.prepare("INSERT INTO fees(id,fee_type,label,amount_usd,amount_khr,fee_date,created_at,branch_id) VALUES(1,'other','Lost fee',2,0,'2026-12-01',?,1)").run(at(1, 20))],
]

// The same at the shop's two rates: a sale at 4,080, change given at 4,000. Riel change counts back at the rate it was given at: 20,000 riel are 5.00.
const TWO_RATES = { rate: 4080, changeRate: 4000 }
const TABLE_TWO_RATES = [
  ['25 cash, 1 back, cancel', CASH, [[1, H]], [[0, 0], [0, 0]]],
  ['30 cash, change 20,000 riel, 1 back, cancel', [pay([cash(30)], { change: [0, 20000] })], [[1, H]], [[5, -20000], [0, 0]]],
  ['30 cash, change 20,000 riel, both back, cancel', [pay([cash(30)], { change: [0, 20000] })], [[1, 25]], [[5, -20000], [0, 0]]],
  ['30 cash, change 20,000 riel | 1 back, cancel', [pay([cash(30)], { change: [0, 20000] })], [[2, H]], [[17.5, -20000], [-12.5, 0]]],
  ['30 cash, change 20,000 riel, 1 back by ABA, cancel', [pay([cash(30)], { change: [0, 20000] })], [[1, H, { parts: [['ABA', 12.5, 0]] }]], [[17.5, -20000], [0, 0]]],
  ['100 cash for 2.10, change 391,600 riel, 1 back, cancel', [pay([cash(100)], { change: [0, 391600] })], [[1, 1.05]], [[97.9, -391600], [0, 0]]],
  ['50 cash for 37.50, change 50,000 riel | all back, cancel', [pay([cash(50)], { change: [0, 50000] })], [[2, 37.5]], [[50, -50000], [-37.5, 0]]],
  ['20 cash + 15 ABA, change 40,000 riel, 1 back, cancel', [pay([cash(20), ['ABA', 15, 0]], { change: [0, 40000] })], [[1, H]], [[7.5, -40000], [0, 0]]],
  ['102,000 riel, 1 back in riel, cancel', [pay([cash(0, 102000)])], [[1, H, { riel: true }]], [[0, 0], [0, 0]]],
  ['102,000 riel, 1 back in dollars, cancel', [pay([cash(0, 102000)])], [[1, H]], [[-12.5, 51000], [0, 0]]],
  // 120,000 riel are 29.41; the change of 4.41 is 17,600 riel, or 4.00 and 1,600 riel. The cancel hands back 25.00 as 102,000 riel, or its other half as 51,000.
  ['120,000 riel, change 17,600 riel, 1 back in riel, cancel', [pay([cash(0, 120000)], { change: [0, 17600] })], [[1, H, { riel: true }]], [[0, 400], [0, 0]]],
  ['120,000 riel, change 4.00 and 1,600 riel, 1 back in dollars, cancel', [pay([cash(0, 120000)], { change: [4, 1600] })], [[1, H]], [[-16.5, 67400], [0, 0]]],
  // Without a return the cancel gives the same answer: the money of the sale goes back the way it came in, the change stays given.
  ['30 cash, change 20,000 riel, cancel', [pay([cash(30)], { change: [0, 20000] })], [], [[5, -20000], [0, 0]]],
  ['30 cash, change 20,000 riel, its return cancelled, cancel', [pay([cash(30)], { change: [0, 20000] })], [[1, H, { status: 'cancelled' }]], [[5, -20000], [0, 0]]],
  ['30 cash, change 5.00, cancel', [pay([cash(30)], { change: [5, 0] })], [], [[0, 0], [0, 0]]],
  ['120,000 riel, change 17,600 riel, cancel', [pay([cash(0, 120000)], { change: [0, 17600] })], [], [[0, 400], [0, 0]]],
  ['120,000 riel, change 4.00 and 1,600 riel, cancel', [pay([cash(0, 120000)], { change: [4, 1600] })], [], [[-4, 16400], [0, 0]]],
  ['ABA 30, change 20,000 riel, cancel', [pay([['ABA', 30, 0]], { change: [0, 20000] })], [], [[0, -20000], [0, 0]]],
  ['102,040 riel, cancel', [pay([cash(0, 102040)])], [], [[0, 0], [0, 0]]],
  ['30 cash, change 20,000 riel | 12.50 for a unit added, cancel (version 1)', [pay([cash(30)], { change: [0, 20000] }), pay([cash(12.5)], { day: 2 })], [], [[5, -20000], [0, 0]], [1]],
]

;(async () => {
  for (const [name, payments, refunds, want, versions = BOTH, more, rates] of [...TABLE, ...TABLE_TWO_RATES.map((row) => [`4,080 and 4,000: ${row[0]}`, ...row.slice(1, 4), row[4] ?? BOTH, undefined, TWO_RATES])]) {
    await check(name, async () => {
      for (const version of versions) {
        clear(rates)
        sell(version, payments)
        for (const [day, usd, options] of refunds) refund(day, usd, options)
        if (more) more(version)
        cancel()
        assert.deepEqual([await effect(1), await effect(2)], want, `payments version ${version}`)
        // The per-sale list of a close adds up to the same cash, version by version.
        for (const day of [1, 2]) {
          const list = await recon.shiftSaleTenders({}, shiftOn(day), NOW)
          const line = (await drawer(day)).cash_sales
          assert.deepEqual([Math.round(list.reduce((n, entry) => n + entry[1], 0) * 100) / 100, list.reduce((n, entry) => n + entry[2], 0)], [line.usd, line.khr], `the close list, shift ${day}, version ${version}`)
        }
      }
    })
  }

  await check('the rule itself: earliest cash first, and nothing kept without a refund or without cash', () => {
    const kept = (moves, refunded, rate = 4100) => recon.cashKeptByCancelledSale(moves, refunded, rate)
    assert.deepEqual(kept([{ usd: 10, khr: 0 }, { usd: 0, khr: 61500 }], 12.5), [{ usd: 10, khr: 0 }, { usd: 0, khr: 10300 }])
    assert.deepEqual(kept([{ usd: 0, khr: 61500 }, { usd: 10, khr: 0 }], 12.5), [{ usd: 0, khr: 51300 }, { usd: 0, khr: 0 }])
    assert.deepEqual(kept([{ usd: 25, khr: 0 }], 30), [{ usd: 25, khr: 0 }], 'more refunded than taken: all of it')
    assert.deepEqual(kept([{ usd: 25, khr: 0 }], 0), [{ usd: 0, khr: 0 }])
    assert.deepEqual(kept([{ usd: 0, khr: 0 }], 12.5), [{ usd: 0, khr: 0 }])
    assert.deepEqual(kept([{ usd: 25, khr: 0 }, { usd: -25, khr: 0 }, { usd: 25, khr: 0 }], 12.5), [{ usd: 25, khr: 0 }, { usd: -25, khr: 0 }, { usd: 12.5, khr: 0 }], 'a payment taken back and paid again')
    for (const none of [null, 0, 'x']) {
      assert.deepEqual(kept([{ usd: 25, khr: 0 }], 12.5, none), [{ usd: 12.5, khr: 0 }], 'dollars need no rate')
      assert.deepEqual(kept([{ usd: 10, khr: 61500 }], 12.5, none), [{ usd: 10, khr: 10300 }], 'riel without a rate: 4,100, as everywhere')
    }
  })

  await check('bringing the sale back and cancelling again need no record of their own', async () => {
    for (const version of BOTH) {
      clear()
      sell(version, CASH); refund(1, H)
      const line = async () => { const r = await drawer(1); return [r.cash_sales.usd, r.refunds.usd, r.expected.usd] }
      assert.deepEqual(await line(), [25, 12.5, 112.5])
      cancel(); assert.deepEqual(await line(), [12.5, 12.5, 100])
      bringBack(); assert.deepEqual(await line(), [25, 12.5, 112.5])
      cancel(); assert.deepEqual(await line(), [12.5, 12.5, 100])
      sql.exec("UPDATE returns SET status='cancelled'"); assert.deepEqual(await line(), [0, 0, 100])
    }
  })

  await check('per account and per branch: the cash stays with the drawer that took it, the refund with the one that paid it', async () => {
    const own = (user) => ({ scope_mode: 'per_account', user_id: user })
    for (const version of BOTH) {
      clear()
      sell(version, CASH, { cashier: 7 }); refund(1, H, { cashier: 8 }); cancel()
      assert.deepEqual([await effect(1, own(7)), await effect(1, own(8))], [[12.5, 0], [-12.5, 0]], `payments version ${version}`)
      clear()
      sell(version, CASH); refund(1, H, { branch: 2 }); cancel()
      assert.deepEqual([await effect(1), await effect(1, { branch_id: 2 })], [[12.5, 0], [-12.5, 0]], `payments version ${version}`)
    }
  })

  await check('an unreadable tender keeps nothing and asks for a review instead of hiding it', async () => {
    for (const version of BOTH) {
      clear()
      sell(version, [pay([cash(25)], { details: '{broken' })]); refund(1, H); cancel()
      const r = await drawer(1)
      assert.deepEqual([r.expected.usd, r.needs_review], [87.5, true], `payments version ${version}`)
    }
  })

  // The day report passes a filter that leaves cancelled sales out (lib/telegram.ts), so there it counts none of this.
  await check('tenderWhere without a status filter counts the same cash, and bank money of a cancelled sale stays out', async () => {
    sell(0, MIXED); refund(1, H); cancel()
    sell(0, CASH, { id: 2 })
    const day = await recon.tenderWhere({}, ["sales.created_at >= '2026-12-01'", "sales.created_at < '2026-12-02'"], {})
    assert.deepEqual([day.usd, day.khr, day.digital, day.needsReview], [35, 0, { usd: 0, khr: 0 }, false])
  })

  await check('no read of its own: as many statements as a shift without a cancelled sale', async () => {
    const count = async () => { const start = seen.length; await drawer(1); return seen.length - start }
    sell(1, CASH); const plain = await count()
    refund(1, H); cancel()
    assert.equal(await count(), plain)
  })

  const close = async (formula) => {
    const shift = shiftOn(1, { id: 1 })
    const figures = recon.buildShiftCloseFigures({ takenAt: shift.closed_at, openedAt: shift.opened_at, closedAt: shift.closed_at,
      reconciliation: await recon.loadShiftReconciliation({}, shift, NOW), sales: await recon.shiftSaleTenders({}, shift, NOW) })
    return { shift, figures: { ...figures, formula: formula ?? figures.formula } }
  }
  // One memo for both reads, as the report route passes it.
  const drift = async ({ shift, figures }) => {
    const memo = recon.newShiftReadMemo()
    return recon.loadShiftCloseDrift({}, shift, figures, await recon.loadShiftReconciliation({}, shift, NOW, { memo }), NOW, memo)
  }

  await check('a close of an older formula is read with as many statements as one of today', async () => {
    sell(0, CASH); refund(1, H)
    const count = async (formula) => { const closed = await close(formula); const start = seen.length; await drift(closed); return seen.length - start }
    assert.equal(await count(2), await count())
  })

  await check('a closed shift whose sale is cancelled later names the sale and says 100.00 now, whichever formula it was closed with', async () => {
    for (const version of BOTH) for (const formula of [undefined, 2, 1]) {
      clear()
      sell(version, CASH); refund(1, H)
      const closed = await close(formula)
      assert.equal(closed.figures.reconciliation.expected.usd, 112.5)
      assert.equal(await drift(closed), null)
      cancel()
      const note = await drift(closed)
      assert.deepEqual([note.current.expected.usd, note.current.cash_sales.usd, note.current.refunds.usd], [100, 12.5, 12.5], `formula ${formula}`)
      assert.deepEqual(note.sales.map((s) => [s.sale_id, s.change, s.sale_status, s.before, s.after]), [[1, 'changed', 'cancelled', [25, 0, 0, 0], [12.5, 0, 0, 0]]], `formula ${formula}`)
      assert.deepEqual(note.components.map((c) => c.key), ['cash_sales', 'expected'])
    }
  })

  await check('a shift that sold and refunded one unit, the next shift refunds the other and cancels: the first keeps saying 112.50', async () => {
    sell(0, CASH); refund(1, H)
    const closed = await close()
    refund(2, H); cancel()
    assert.equal(await drift(closed), null, 'all of its cash was paid back by refunds, so nothing of this drawer changed')
    assert.equal((await drawer(1)).expected.usd, 112.5)
  })

  await check('a close of an older formula that already held the cancel shows no change: no record moved', async () => {
    sell(0, CASH); refund(1, H); cancel()
    const closed = await close()
    assert.equal(closed.figures.formula, 3)
    assert.equal(await drift(closed), null)
    const old = { ...closed.figures.reconciliation, cash_sales: { usd: 0, khr: 0 }, expected: { usd: 87.5, khr: 0 }, difference: { usd: 12.5, khr: 0 } }
    const asOld = { shift: closed.shift, figures: { ...closed.figures, formula: 2, sales: [[1, 0, 0, 0, 0]], reconciliation: old } }
    assert.equal(await drift(asOld), null)
    sell(0, CASH, { id: 2 })
    const note = await drift(asOld)
    assert.deepEqual([note.current.expected.usd, note.sales.map((s) => [s.sale_id, s.change])], [125, [[2, 'added']]], 'control: a real record still shows, with what the records say now')
  })

  await check('the same for a cancel without a return whose riel change stays given', async () => {
    clear(TWO_RATES)
    sell(0, [pay([cash(30)], { change: [0, 20000] })]); cancel()
    const closed = await close()
    assert.deepEqual(closed.figures.reconciliation.expected, { usd: 105, khr: -20000 })
    assert.equal(await drift(closed), null)
    const old = { ...closed.figures.reconciliation, cash_sales: { usd: 0, khr: 0 }, expected: { usd: 100, khr: 0 }, difference: { usd: 0, khr: 0 } }
    assert.equal(await drift({ shift: closed.shift, figures: { ...closed.figures, formula: 2, sales: [[1, 0, 0, 0, 0]], reconciliation: old } }), null)
  })

  await check('the count of older closes this rule reaches (ops/queries) names exactly those whose expected cash it moves', async () => {
    const query = fs.readFileSync(path.join(__dirname, '../../ops/queries/shift-closes-without-figures-cancelled-sales.sql'), 'utf8')
    for (const version of BOTH) {
      clear(TWO_RATES); sql.exec('DELETE FROM shift_sessions')
      for (const day of [1, 2, 3, 4]) sql.prepare(`INSERT INTO shift_sessions(id,shift_code,user_id,user_name,branch_id,branch_name,business_date,opened_at,closed_at,opening_float_usd,opening_float_khr,scope_mode)
        VALUES(?,?,7,'cashier',1,'Shop',?,?,?,100,0,'shop_wide')`).run(day, `S-${day}`, `2026-12-0${day}`, shiftOn(day).opened_at, shiftOn(day).closed_at)
      const sellOn = (day, amount, change) => { // sale and shift carry the number of the day
        sell(version, [pay([cash(amount)], { day, change })], { id: day })
        sql.prepare('UPDATE sales SET created_at=? WHERE id=?').run(at(day, 1), day)
      }
      sellOn(1, 25); refund(2, H, { sale: 1 }); cancel(1)
      sellOn(2, 30, [0, 20000]); cancel(2)
      sellOn(3, 25); cancel(3)
      sellOn(4, 30, [0, 20000]); refund(4, H, { sale: 4 })
      const read = () => sql.prepare(query).get()
      assert.deepEqual(read(), { closes_without_figures: 4, with_refunded_sale: 1, with_changed_sale: 1, shift_ids: '[2,1]' }, `payments version ${version}: a sale that stands, or cancelled whole, is not among them`)
      assert.deepEqual([(await drawer(1)).cash_sales.usd, (await drawer(2)).cash_sales.usd, (await drawer(3)).cash_sales.usd], [12.5, 5, 0])
      sql.exec("INSERT INTO shift_close_figures(shift_session_id,closed_at,figures_json,created_at) SELECT id,closed_at,'{}',closed_at FROM shift_sessions WHERE id=1")
      assert.deepEqual([read().closes_without_figures, read().shift_ids], [3, '[2]'], 'a close with stored figures keeps them')
      for (const { name } of sql.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='shift_close_figures'").all()) sql.exec(`DROP TRIGGER "${name}"`)
      sql.exec('DELETE FROM shift_close_figures')
    }
    sql.exec('DELETE FROM shift_sessions')
  })

  await check('the inputs check of a close moves with the cancel and with the cash refunded for a cancelled sale', async () => {
    for (const version of BOTH) {
      clear()
      sell(version, CASH); refund(2, H)
      const digest = recon.shiftCloseInputsDigestSql(shiftOn(1), NOW)
      const read = () => recon.readShiftCloseInputsDigest({}, digest)
      const open = await read(); cancel(); const cancelled = await read()
      assert.notEqual(cancelled, open)
      sql.exec("UPDATE returns SET total_refund_usd = 10")
      const lowered = await read()
      assert.notEqual(lowered, cancelled, 'a refund paid in another shift decides what this drawer keeps')
      sql.exec(`UPDATE returns SET refund_payments='[{"method":"ABA","amount_usd":10,"amount_khr":0,"cash":0}]',refund_rate=4100,refund_cash_usd=0,refund_cash_khr=0`)
      assert.notEqual(await read(), lowered, 'and so does its method')
    }
  })

  console.log(`${passed} groups passed`)
})().catch((error) => { console.error(error); process.exit(1) })
