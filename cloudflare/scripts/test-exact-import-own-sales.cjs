'use strict'
// The app's own sales export, imported again (exact shop, the real requests and the page's own file): a receipt the shop
// already has is listed as already there and never booked a second time; one with other content is refused by its line.
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const contract = import(pathToFileURL(path.join(__dirname, '../../frontend/src/utils/salesImportContract.ts')).href)
const PRESENT = /^Receipt \S+ is already in the shop\.$/
const DIFFERS = /^Receipt \S+ is already in the shop with other content\./

const day = (offset) => new Date(Date.now() + 7 * 3600e3 + offset * 86400e3).toISOString().slice(0, 10)
const exported = async (s) => (await s.call('GET', `/api/sales/export?startDate=${day(-400)}&endDate=${day(1)}&detailsOnly=true&pageSize=500`)).json.sales
const fileOf = async (rows) => (await contract).buildSalesExportCsv(rows)
const sales = (csv, fileName = 'sales.csv') => ({ type: 'sales', policy: { source: 'sales_modal' }, csv, fileName })
const books = (w) => JSON.stringify([
  w.rows('SELECT id, receipt_number, legacy_receipt_number, created_at, sale_status, total_usd, amount_paid_usd, amount_paid_khr FROM sales ORDER BY id'),
  w.rows('SELECT sale_id, product_id, quantity, applied_price_usd, returned_quantity FROM sale_items ORDER BY id'),
  w.rows('SELECT product_id, branch_id, quantity FROM branch_stock ORDER BY product_id, branch_id'),
  w.rows('SELECT id FROM inventory_movements'),
])
const actions = (s, id, phase = 'analyze') => s.imports.rowsOf(id, phase).map((row) => row.action)
const planOf = async (s, id) => (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
const spreadsheetDate = (text) => text.replace(/^(\d{4})-(\d\d)-(\d\d) (\d\d:\d\d):\d\d$/, (_, y, m, d, time) => `${Number(m)}/${Number(d)}/${y} ${time}`)

/** Four receipts of the till: two products, a discount, riel, one not paid. */
async function trade(s, w) {
  await s.sell({ items: [{ product: 104, quantity: 4 }, { product: 105, quantity: 1 }], payment: [{ method: 'Cash', amount_usd: 23.39 }] })
  await s.sell({ items: [{ product: 104, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 0, amount_khr: 2900 }] })
  await s.sell({ items: [{ product: 102, quantity: 1 }], status: 'awaiting_payment' })
  await s.sell({ items: [{ product: 105, quantity: 2 }], payment: [{ method: 'ABA', amount_usd: 43.98 }] })
  // Each at its own minute, as in a shop; the number names the shop's clock, the row keeps UTC.
  w.rows('SELECT id FROM sales ORDER BY id').forEach(({ id }, index) => {
    const moment = new Date(Date.now() - (index + 1) * 86400e3)
    const stamp = new Date(moment.getTime() + 7 * 3600e3).toISOString().slice(0, 19).replaceAll('-', '').replaceAll(':', '').replace('T', '-')
    w.exec(`UPDATE sales SET created_at='${moment.toISOString().slice(0, 19).replace('T', ' ')}', receipt_number='${stamp}' WHERE id=${id}`)
  })
}

runImportCases({
  async 'the export, unchanged: every receipt is already there, nothing is written and the step lists them'(s, w) {
    await trade(s, w)
    const rows = await exported(s)
    assert.equal(rows.length, 5)
    const before = books(w)
    for (const [label, file] of [
      ['as it was written', rows],
      ['after a spreadsheet saved it', rows.map((row) => ({ ...row, sale_date: spreadsheetDate(String(row.sale_date)), unit_price_usd: row.unit_price_usd === '' ? '' : String(Number(row.unit_price_usd)) }))],
    ]) {
      const id = await s.imports.prepare(sales(await fileOf(file)))
      assert.deepEqual(actions(s, id), ['skip', 'skip', 'skip', 'skip'], `${label}: ${JSON.stringify(s.imports.rowsOf(id, 'analyze').map((row) => row.message))}`)
      assert.ok(s.imports.rowsOf(id, 'analyze').every((row) => PRESENT.test(row.message) && row.code === 'sales_import_receipt_present' && row.params.receipt), label)
      const plan = await planOf(s, id)
      assert.deepEqual([plan.present.count, plan.present.rows.length, plan.refused.count, plan.created, plan.sameFile], [4, 4, 0, 0, undefined], label)
      assert.equal((await s.imports.approve(id)).status, 200)
      assert.equal(books(w), before, label)
    }
  },
  async 'the export of a shop whose product got another name, was taken off sale or came back: still already there'(s, w) {
    await trade(s, w)
    const rows = await exported(s)
    w.exec("UPDATE products SET name='Oat Soap Bar', sku='SKU-104-B' WHERE id=104")
    const id = await s.imports.prepare(sales(await fileOf(rows)))
    assert.deepEqual(actions(s, id), ['skip', 'skip', 'skip', 'skip'], JSON.stringify(s.imports.rowsOf(id, 'analyze').map((row) => row.message)))
  },
  async 'a receipt number that exists with other content is refused by its line; the others go on'(s, w) {
    await trade(s, w)
    const rows = await exported(s)
    const before = books(w)
    for (const [label, change] of [
      ['another quantity', { quantity: 9 }], ['another price', { unit_price_usd: 1.25 }], ['another product', { name: 'Clay Mask', sku: 'SKU-103', barcode: '8850000103' }],
      ['another day', { sale_date: '2026-01-05 10:00:00' }], ['another amount paid', { amount_paid_usd: 5 }], ['another status', { sale_status: 'awaiting_payment' }],
    ]) {
      const changed = rows.map((row, index) => index === 0 ? { ...row, ...change } : row)
      const id = (await s.imports.run(sales(await fileOf(changed)))).id
      const judged = s.imports.rowsOf(id, 'apply')
      assert.deepEqual(judged.map((row) => row.action), ['error', 'skip', 'skip', 'skip'], `${label}: ${JSON.stringify(judged.map((row) => row.message))}`)
      assert.match(judged[0].message, DIFFERS)
      assert.equal(books(w), before, label)
    }
  },
  async 'a receipt with one line more or less than the shop has is other content'(s, w) {
    await trade(s, w)
    const rows = await exported(s)
    const at = rows.findIndex((row, index) => index > 0 && row.receipt_number === '')
    const id = await s.imports.prepare(sales(await fileOf(rows.filter((_, index) => index !== at))))
    assert.deepEqual(actions(s, id).filter((action) => action === 'error').length, 1)
  },
  async 'our export sorted by product: lines that stand before the first number are refused, no sale of today is made up'(s, w) {
    await trade(s, w)
    const rows = await exported(s)
    const loose = rows.filter((row) => row.receipt_number === '')
    const sorted = await fileOf([...loose, ...rows.filter((row) => row.receipt_number !== '')])
    const before = books(w)
    const id = (await s.imports.run(sales(sorted))).id
    const judged = s.imports.rowsOf(id, 'apply')
    assert.deepEqual([judged[0].action, judged[0].code, judged[0].line], ['error', 'sales_import_line_without_receipt', 2], JSON.stringify(judged.map((row) => row.message)))
    assert.deepEqual([judged.filter((row) => row.action === 'create').length, books(w)], [0, before])
    // Without any number in the file a line is a sale of its own, as before; and so is one that has its own date.
    const own = await s.imports.prepare(sales('sale_date,name,quantity,unit_price_usd\n,Oat Soap,2,0.35\n'))
    assert.deepEqual(actions(s, own), ['create'])
    const dated = await s.imports.prepare(sales('receipt_number,sale_date,name,quantity,unit_price_usd\n,2026-11-05 10:00,Oat Soap,2,0.35\nR-1,2026-11-05 11:00,Oat Soap,1,0.35\n'))
    assert.deepEqual(actions(s, dated), ['create', 'create'])
  },
  async 'a line without a number below a new receipt: the step says for which receipt it was taken'(s, w) {
    await trade(s, w)
    const rows = await exported(s)
    // Every receipt is there already, so no line is taken for anything.
    assert.deepEqual((await planOf(s, await s.imports.prepare(sales(await fileOf(rows))))).attached, { count: 0, rows: [] })
    const last = rows.filter((row) => row.receipt_number !== '').at(-1)
    w.exec(`PRAGMA defer_foreign_keys=ON; DELETE FROM sale_items WHERE sale_id=(SELECT id FROM sales WHERE receipt_number='${last.receipt_number}'); DELETE FROM sales WHERE receipt_number='${last.receipt_number}'`)
    const plan = await planOf(s, await s.imports.prepare(sales(await fileOf(rows))))
    assert.deepEqual([plan.created, plan.present.count, plan.attached], [1, 3, { count: 1, rows: [{ rowNumber: 6, name: 'Night Cream', receipt: last.receipt_number }] }])
  },
  async 'the first number stands far below: a line without one is refused all the same'(s) {
    const lines = Array.from({ length: 640 }, () => ',,Oat Soap,1,0.35')
    const id = await s.imports.prepare(sales(`receipt_number,sale_date,name,quantity,unit_price_usd\n${lines.join('\n')}\nR-1,2026-11-05 11:00,Oat Soap,1,0.35\n`))
    const judged = s.imports.rowsOf(id, 'analyze')
    assert.deepEqual([judged.filter((row) => row.action === 'error').length, judged.at(-1).action], [640, 'create'])
  },
  async 'one number on two days, or at two times: never one sale'(s, w) {
    const head = 'receipt_number,sale_date,name,quantity,unit_price_usd'
    for (const [label, second, refused] of [['two days', '2026-12-21 10:00', true], ['two times', '2026-12-20 15:00', true], ['the same time on each line', '2026-12-20 10:00', false], ['the same time written in another way', '12/20/2026 10:00', false], ['no date on the second line', '', false]]) {
      const id = await s.imports.prepare(sales(`${head}\n1,2026-12-20 10:00,Oat Soap,10,0.35\n1,${second},Oat Soap,30,0.35\n2,2026-12-20 11:00,Oat Soap,1,0.35\n`))
      const [first, other] = s.imports.rowsOf(id, 'analyze')
      assert.deepEqual([first.action, other.action], [refused ? 'error' : 'create', 'create'], label)
      if (refused) assert.deepEqual([first.code, first.params], ['sales_import_number_on_two_dates', { receipt: '1', row: 3 }], label)
    }
    assert.equal(w.row('SELECT COUNT(*) n FROM sales').n, 0)
  },
  async 'one of several sales gets a number: it does not take the others with it'(s, w) {
    const file = (number, others = ['', '']) => sales(`receipt_number,sale_date,name,quantity,unit_price_usd,amount_paid_usd\n${number},2026-11-05,Oat Soap,2,0.35,0.70\n${others[0]},2026-11-05,Oat Soap,2,0.35,0.70\n${others[1]},2026-11-05,Night Cream,1,21.99,21.99\n`)
    await s.imports.run(file(''))
    assert.equal(w.row('SELECT COUNT(*) n FROM sales').n, 3)
    const id = (await s.imports.run(file('B1'))).id
    assert.deepEqual(s.imports.rowsOf(id, 'apply').map((row) => [row.action, row.code, row.params]), [['error', 'sales_import_line_with_own_date', { row: 3, receipt: 'B1' }]])
    assert.equal(w.row('SELECT COUNT(*) n FROM sales').n, 3)
    assert.deepEqual(actions(s, await s.imports.prepare(file('B1', ['B1', 'B2']))), ['create', 'create'], 'with a number on every line there is nothing to ask')
  },
  async 'sales without numbers, saved again by a spreadsheet: known by their time and lines, not by the text of the file'(s, w) {
    const head = 'sale_date,name,quantity,unit_price_usd,amount_paid_usd'
    await s.imports.run(sales(`${head}\n2026-11-05 10:00,Oat Soap,2,0.35,0.70\n2026-11-05 10:00,Oat Soap,2,0.35,0.70\n2026-11-05,Night Cream,1,21.99,21.99\n`))
    assert.equal(w.row('SELECT COUNT(*) n FROM sales').n, 3, 'two sales of one minute with the same lines are two sales')
    w.exec("UPDATE sales SET sale_status='awaiting_payment', amount_paid_usd=0 WHERE id=1")
    const before = books(w)
    // The last date says that the month comes first; without it "11/5/2026" is refused as unclear (test-exact-import-dates.cjs).
    const id = (await s.imports.run(sales(`${head}\n11/5/2026 10:00,Oat Soap,2.00,0.35,0.7\n11/5/2026 10:00,Oat Soap,2.00,0.35,0.7\n11/5/2026,Night Cream,1.00,21.99,21.99\n11/5/2026 10:00,Oat Soap,3.00,0.35,1.05\n11/5/2026 10:01,Oat Soap,2.00,0.35,0.7\n11/25/2026 09:00,Oat Soap,1.00,0.35,0.35\n`, 'saved.csv'))).id
    const judged = s.imports.rowsOf(id, 'apply')
    assert.deepEqual(judged.map((row) => row.action), ['error', 'error', 'error', 'create', 'create', 'create'], JSON.stringify(judged.map((row) => row.message)))
    assert.ok(judged.slice(0, 3).every((row) => row.code === 'sales_import_sale_present' && /^\d{8}-\d{6}/.test(row.params.receipt)))
    assert.equal(w.row('SELECT COUNT(*) n FROM sales').n, 6)
    assert.equal(JSON.parse(books(w))[0].slice(0, 3).length, JSON.parse(before)[0].length)
  },
  async 'an old system\'s file, sent twice under two names: the second time every numbered receipt is already there'(s, w) {
    const head = 'receipt_number,sale_date,name,quantity,unit_price_usd,amount_paid_usd'
    const file = (name) => sales(`${head}\nR-1,2026-11-05 10:00,Oat Soap,2,0.35,0.70\nR-2,2026-11-05 10:00,Night Cream,1,21.99,\n`, name)
    await s.imports.run(file('one.csv'))
    const before = books(w)
    assert.equal(w.row("SELECT COUNT(*) n FROM sales WHERE legacy_receipt_number IN ('R-1','R-2')").n, 2)
    const id = (await s.imports.run(file('two.csv'))).id
    assert.deepEqual([actions(s, id, 'apply'), books(w)], [['skip', 'skip'], before])
  },
  async 'the same file of sales without date or number, or whose sale was changed since: it says when and by whom, and asks'(s, w) {
    const file = sales('sale_date,name,quantity,unit_price_usd\n,Oat Soap,2,0.35\n')
    const first = (await s.imports.run(file)).id
    const id = await s.imports.prepare(file)
    const plan = await planOf(s, id)
    assert.deepEqual([plan.sameFile?.id, plan.sameFile?.sales], [first, true])
    const asked = await s.imports.approve(id)
    assert.deepEqual([asked.status, asked.json.code, w.row('SELECT COUNT(*) n FROM sales').n], [409, 'import_same_file', 1])
  },
  async 'two people send the same receipts at one moment: each receipt once'(s, w) {
    const csv = 'receipt_number,sale_date,name,quantity,unit_price_usd\n20261105-100000,2026-11-05 10:00,Oat Soap,2,0.35\nR-9,2026-11-06 10:00,Oat Soap,1,0.35\n'
    const ids = [await s.imports.prepare(sales(csv)), await s.imports.prepare(sales(`${csv}\n`))]
    for (const id of ids) assert.equal((await s.call('POST', `/api/import-jobs/${id}/approve`, {})).status, 200)
    await s.imports.drain()
    assert.deepEqual(w.rows('SELECT receipt_number, legacy_receipt_number FROM sales ORDER BY created_at').map((row) => [row.receipt_number, row.legacy_receipt_number]), [['20261105-100000', null], ['20261106-100000', 'R-9']])
  },
  async 'a sales file that is stopped after each step, handed over again or tried again: each receipt once'(s, w) {
    const csv = `receipt_number,sale_date,name,quantity,unit_price_usd\n${Array.from({ length: 12 }, (_, i) => `R-${i},2026-11-05 10:${10 + i},Oat Soap,${i + 1},0.35`).join('\n')}\n`
    const id = await s.imports.prepare(sales(csv))
    assert.equal((await s.call('POST', `/api/import-jobs/${id}/approve`, {})).status, 200)
    await s.imports.drain(1)
    s.imports.messages.push({ jobId: id, kind: 'apply' })
    await s.imports.drain()
    const before = books(w)
    assert.equal(w.row('SELECT COUNT(*) n FROM sales').n, 12)
    const again = await s.call('POST', `/api/import-jobs/${id}/retry`, {})
    assert.equal(again.status, 200, JSON.stringify(again.json))
    await s.imports.drain()
    if (s.imports.jobRow(id).status === 'awaiting_review') await s.imports.approve(id)
    assert.equal(books(w), before)
  },
  async 'the export brought into a shop without these sales: the same moment, number and money'(s, w) {
    await trade(s, w)
    const rows = await exported(s)
    const kept = () => w.rows('SELECT receipt_number, substr(replace(created_at,\'T\',\' \'),1,16) at, total_usd, amount_paid_usd, amount_paid_khr FROM sales ORDER BY receipt_number').map((row) => ({ ...row }))
    const before = kept()
    for (const file of [rows, rows.map((row) => ({ ...row, sale_date: spreadsheetDate(String(row.sale_date)) }))]) {
      w.exec('SAVEPOINT empty')
      w.exec('PRAGMA defer_foreign_keys=ON; DELETE FROM sale_items; DELETE FROM sales')
      await s.imports.run(sales(await fileOf(file)))
      assert.deepEqual(kept(), before)
      w.exec('ROLLBACK TO empty'); w.exec('RELEASE empty')
    }
  },
  async 'a sale paid in riel only is not also paid in dollars'(s, w) {
    await s.imports.run(sales('receipt_number,sale_date,name,quantity,unit_price_usd,exchange_rate,amount_paid_usd,amount_paid_khr\nR-1,2026-11-05 10:00,Night Cream,1,10,4000,,40000\nR-2,2026-11-05 11:00,Night Cream,1,10,4000,,\nR-3,2026-11-05 12:00,Night Cream,1,10,4000,5,20000\n'))
    assert.deepEqual(w.rows('SELECT amount_paid_usd, amount_paid_khr, change_usd FROM sales ORDER BY created_at').map((row) => Object.values(row)), [[0, 40000, 0], [10, 0, 0], [5, 20000, 0]])
  },
}).then(() => console.log('PASS exact import, the app\'s own sales export'), (error) => { console.error(error); process.exitCode = 1 })
