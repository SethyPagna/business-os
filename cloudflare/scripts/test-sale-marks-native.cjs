'use strict'
// Three marks on a sale, on the real Worker and database. They show; they change no amount, no status and no stock.
//   1. A full return waits until a person confirms it (owner, 20 Oct 2026). Filter, confirmation, rights, pressed twice.
//   2. The amount a return lowered the debt by, as the sales list answers it, against the same amount worked out from the raw rows.
//   3. A sale saved while no shift was open says so, with no database trip more than before (owner, 23 Nov 2026).
// MUTANT=<name> bundles one deliberate fault; BASE_COMMIT=<sha> bundles the Worker as that commit had it.
const assert = require('node:assert/strict')
const H = require('./harness/al_money_native.cjs')

const MUTANTS = {
  'confirm-without-right': { file: 'src/routes/sales.ts', from: "if (getActionTier(user, 'sales', 'status') !== 'full' && getActionTier(user, 'returns', 'add') === 'none') {", to: 'if (false) {' },
  'second-person-overwrites': { file: 'src/routes/sales.ts', from: "WHERE id=@id AND return_review_state='pending' AND COALESCE(sale_status,'')<>'cancelled'", to: "WHERE id=@id AND return_review_state IN ('pending','confirmed')" },
  'filter-shows-confirmed': { file: 'src/lib/salesStatus.ts', from: "AND ${alias}.return_review_state = 'pending' ", to: '' },
  'shift-mark-always': { file: 'src/lib/shiftCurrentProbe.ts', from: "return probe !== null && currentShiftState(probe.shift) !== 'open'", to: 'return probe !== null' },
  'refund-instead-of-debt': { file: 'src/routes/sales.ts', from: 'return_owed_reduction_usd: Number(sumRefundsUsd((refund?.debtLowered??[]) as Array<number|string>)),', to: 'return_owed_reduction_usd: refundUsd.toNumber(4),' },
}

const MARK_COLUMNS = ['return_review_state', 'return_reviewed_at', 'return_reviewed_by_id', 'return_reviewed_by_name', 'updated_at']
const without = (row, names) => Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)))
const cash = (usd) => [{ method: 'Cash', amount_usd: usd, amount_khr: 0 }]

async function main() {
  const name = process.env.MUTANT
  if (name && !MUTANTS[name]) throw new Error(`unknown MUTANT ${name}; known: ${Object.keys(MUTANTS).join(', ')}`)
  const h = await H.startWorker({ patches: name ? [{ name: `mutant:${name}`, ...MUTANTS[name] }] : process.env.BASE_COMMIT ? H.basePatches(process.env.BASE_COMMIT) : [] })
  const r = H.recorder('SALE-MARKS')
  const list = async (query, options = {}) => (await h.call('GET', H.fresh(`/api/sales?${query}`), undefined, `list ${query}`, { observe: true, ...options })).body
  const listed = async (id, options) => (await list(`id=${id}`, options)).find((row) => Number(row.id) === id)
  const raw = (id) => h.one('SELECT * FROM sales WHERE id=?', id)
  const stock = () => h.all('SELECT product_id,branch_id,quantity FROM branch_stock ORDER BY product_id,branch_id')
  const confirm = (id, options = {}) => h.call('POST', `/api/sales/${id}/confirm-return`, {}, `confirm ${id}`, options)
  const made = async (answer) => { assert.equal(answer.status, 200, JSON.stringify(answer.body).slice(0, 300)); const id = Number(answer.body.id); return { id, lines: await h.all('SELECT id,product_id,quantity FROM sale_items WHERE sale_id=? ORDER BY id', id) } }
  const giveBack = async (key, sale, quantity) => {
    const answer = await H.customerReturn(h, { key, saleId: sale.id, lines: [{ saleItemId: sale.lines[0].id, productId: sale.lines[0].product_id, quantity }], label: key })
    assert.equal(answer.created.status, 200, JSON.stringify(answer.created.body).slice(0, 300))
  }
  try {
    await H.seedProduct(h, 9801, 'SM Cream', 10, 500)
    const cashier = await h.addEmployee(1981, 'sm-till-only', { pos: true })
    const seller = await h.addEmployee(1982, 'sm-returns', { returns: true, sales: true })

    // ---- 1. a full return waits for a person ------------------------------------------------------------
    const half = await made(await H.createSale(h, { key: 'sm-half', lines: [{ productId: 9801, quantity: 2 }], paymentDetails: cash(20) }))
    const whole = await made(await H.createSale(h, { key: 'sm-whole', lines: [{ productId: 9801, quantity: 2 }], paymentDetails: cash(20) }))
    await giveBack('sm-half-back', half, 1)
    await giveBack('sm-whole-back', whole, 2)
    const waiting = async () => (await list('status=return_to_confirm&limit=200')).map((row) => Number(row.id))
    const first = [await waiting(), (await listed(whole.id)).return_review_state, (await listed(half.id)).return_review_state]
    r.check(`only the sale whose items all came back waits, in the list and in the filter -- ${JSON.stringify(first)}`, () => assert.deepEqual(first, [[whole.id], 'pending', null]))

    const before = { sale: await raw(whole.id), stock: await stock() }
    const refused = await confirm(whole.id, { cookie: cashier })
    const untouched = await raw(whole.id)
    r.check(`who may neither change a sale nor record a return may not confirm one -- ${refused.status}`, () => { assert.equal(refused.status, 403); assert.deepEqual(untouched, before.sale) })
    const pressed = await confirm(whole.id, { cookie: seller })
    const after = { sale: await raw(whole.id), stock: await stock() }
    r.check(`confirmed: nothing of the sale but the mark changed, and no stock -- ${pressed.status}`, () => {
      assert.equal(pressed.status, 200, JSON.stringify(pressed.body))
      assert.deepEqual([after.sale.return_review_state, Number(after.sale.return_reviewed_by_id)], ['confirmed', 1982])
      assert.deepEqual(without(after.sale, MARK_COLUMNS), without(before.sale, MARK_COLUMNS))
      assert.deepEqual(after.stock, before.stock)
    })
    const again = await confirm(whole.id)
    const twice = await raw(whole.id)
    const written = await h.all("SELECT user_id FROM audit_logs WHERE action='return_confirmed' AND entity='sale' AND entity_id=?", String(whole.id))
    r.check(`pressed again by another person: the first one stands, one entry in the records -- ${again.status} ${JSON.stringify(written)}`, () => {
      assert.equal(again.status, 200)
      assert.equal(again.body.return_reviewed_by_name, pressed.body.return_reviewed_by_name)
      assert.deepEqual(twice, after.sale)
      assert.deepEqual(written.map((row) => Number(row.user_id)), [1982])
    })
    const nothing = await confirm(half.id)
    const gone = [await waiting(), nothing.status, nothing.body.code, (await confirm(99999999)).status]
    r.check(`it leaves the filter, and a sale without a full return has nothing to confirm -- ${JSON.stringify(gone)}`, () => assert.deepEqual(gone, [[], 409, 'no_return_to_confirm', 404]))
    const kinds = (await h.call('GET', `/api/sales/${whole.id}/records`, undefined, 'records', { observe: true })).body
    const rows = Array.isArray(kinds) ? kinds : kinds.records ?? kinds.items ?? []
    r.check('the records of the sale name the confirmation', () => assert.equal(rows.filter((row) => row.kind === 'return_confirmed').length, 1, JSON.stringify(rows.map((row) => row.kind))))

    // ---- 2. what the debt really moved by ---------------------------------------------------------------
    // The second way: what was still owed before and after, from the prices of the sale's lines, the units back, and the money taken.
    const owedFromRows = async (id) => {
      const sale = await raw(id)
      const lines = await h.all(`SELECT si.quantity,si.total_usd,COALESCE((SELECT SUM(ri.quantity) FROM return_items ri JOIN returns x ON x.id=ri.return_id
        WHERE ri.sale_item_id=si.id AND COALESCE(x.status,'completed')<>'cancelled'),0) AS back FROM sale_items si WHERE si.sale_id=?`, id)
      const kept = lines.reduce((sum, line) => sum + Number(line.total_usd) * (1 - Number(line.back) / Number(line.quantity)), 0)
      return Math.max(0, Math.round((kept - Number(sale.amount_paid_usd)) * 100) / 100)
    }
    const debts = []
    let nothingOwed = 0
    for (const [key, quantity, fixedDiscount, paid, back, total, expected] of [
      ['sm-owed-part', 3, 0, 0, 1, 30, 10],
      ['sm-owed-discount', 3, 6, 0, 1, 12, 4], // 6 off every piece of 10
      ['sm-owed-all', 2, 0, 0, 2, 20, 20],
      // 30 sold, 5 paid, all 3 back: only the 25 still owed can go away; the 5 is money back, not debt.
      ['sm-owed-partpaid', 3, 0, 5, 3, 30, 25],
    ]) {
      const sale = await made(await H.createSale(h, { key, status: 'awaiting_payment', lines: [{ productId: 9801, quantity, fixedDiscount }], ...(paid ? { paymentDetails: cash(paid) } : {}) }))
      const owedBefore = await owedFromRows(sale.id)
      await giveBack(`${key}-back`, sale, back)
      const owedAfter = await owedFromRows(sale.id)
      const row = await listed(sale.id)
      if (key === 'sm-owed-all') nothingOwed = sale.id
      debts.push({ key, total, expected, sold: Number(row.total_usd), moved: Math.round((owedBefore - owedAfter) * 100) / 100, shown: row.return_owed_reduction_usd, status: row.sale_status })
    }
    r.check(`the amount shown is the amount the debt moved by -- ${JSON.stringify(debts)}`, () => {
      for (const debt of debts) assert.deepEqual([debt.sold, debt.moved, Number(debt.shown), debt.status], [debt.total, debt.expected, debt.expected, 'awaiting_payment'], debt.key)
    })
    // Owner, 27 Oct 2026: with nothing left to pay a person may set it to Completed, $0 paid; it never happens by itself.
    const closed = await h.call('PATCH', `/api/sales/${nothingOwed}/status`, { sale_status: 'completed', client_request_id: 'sm-zero-debt', expected_exchange_rate: 4000 }, 'nothing owed to Completed')
    const zero = await raw(nothingOwed)
    r.check(`a sale with nothing left to pay can be set to Completed by hand, and no money is written -- ${closed.status}`, () => {
      assert.equal(closed.status, 200, JSON.stringify(closed.body).slice(0, 300))
      assert.deepEqual([zero.sale_status, Number(zero.amount_paid_usd), Number(zero.amount_paid_khr), zero.return_review_state], ['completed', 0, 0, 'pending'])
    })
    const settled = await listed(whole.id)
    r.check('a return on a paid sale lowered no debt', () => assert.equal(Number(settled.return_owed_reduction_usd), 0))

    // ---- 3. saved while no shift was open ---------------------------------------------------------------
    const statements = (label) => h.metrics.filter((entry) => entry.label === label).at(-1)?.statements
    await made(await H.createSale(h, { key: 'sm-no-shift', lines: [{ productId: 9801, quantity: 1 }], paymentDetails: cash(10), label: 'sale without shift' }))
    await H.openShift(h, 901)
    const withShift = await made(await H.createSale(h, { key: 'sm-with-shift', lines: [{ productId: 9801, quantity: 1 }], paymentDetails: cash(10), label: 'sale with shift' }))
    const marks = [(await listed(half.id)).no_open_shift, (await listed(withShift.id)).no_open_shift, (await listed(half.id, { cookie: seller })).no_open_shift]
    r.check(`marked when no shift was open, not marked with one, and an employee sees the same -- ${JSON.stringify(marks)}`, () => assert.deepEqual(marks, [true, false, true]))
    const trips = [statements('sale without shift'), statements('sale with shift')]
    r.check(`the mark costs no database trip: the same number with and without a shift, and no more than before it existed -- ${JSON.stringify(trips)}`, () => { assert.equal(trips[0], trips[1]); assert.ok(trips[0] > 0 && trips[0] <= 34) })
  } finally {
    await h.mf.dispose()
  }
  const failed = r.results.filter((result) => !result.ok)
  console.log(failed.length ? `\n${failed.length} of ${r.results.length} checks FAILED` : `\n${r.results.length} checks passed`)
  process.exitCode = failed.length ? 1 : 0
}

main().catch((error) => { console.error(error); process.exit(1) })
