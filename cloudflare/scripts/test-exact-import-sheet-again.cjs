'use strict'
// A counted stock sheet with several days, in any order of its rows, stopped half-way, tried again, or sent a second time:
// each product ends at its newest count, and nothing that was written once is written again.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const HEAD = 'date,name,barcode,action,shop,warehouse,selling_price,cost_price,supplier'
const sheet = (rows, fileName = 'count.csv') => ({ type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: 'reconcile', auto_approve: true }, csv: `${HEAD}\n${rows.join('\n')}\n`, fileName })
const night = (day, shop, store, action = '') => `12/${day}/2026,Night Cream,8850000105,${action},${shop},${store},21.99,9,Supplier One`
const oat = (day, shop, action = '') => `12/${day}/2026,Oat Soap,8850000104,${action},${shop},,0.35,0.12,Supplier One`
const NOBODY = '12/20/2026,Body Oil,8850000999,,5,,3,,'
const held = (s, id) => [s.stock(id, SHOP), s.stock(id, STORE)]
const YES = { confirm_stock_actions: true }
const written = (w) => w.rows('SELECT product_id AS product, branch_id AS branch, movement_type AS type, quantity FROM inventory_movements ORDER BY id').map((row) => `${row.product}:${row.branch} ${row.type} ${row.quantity}`)
const receipts = (w) => w.row('SELECT COUNT(*) AS n FROM sales').n
const stepOf = async (s, id) => (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
const refused = (s, id) => s.imports.rowsOf(id, 'apply').filter((row) => row.action === 'error').map((row) => row.line)
/** The person presses Retry or Resume, looks at the step and confirms. */
async function again(s, id, body = YES) {
  const answer = await s.call('POST', `/api/import-jobs/${id}/retry`, {})
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  await s.imports.drain()
  const step = await stepOf(s, id)
  let yes = await s.imports.approve(id, body)
  for (let ask = 0; ask < 3 && yes.status === 409 && yes.json.confirm; ask += 1) yes = await s.imports.approve(id, { ...body, ...yes.json.confirm })
  assert.equal(yes.status, 200, JSON.stringify(yes.json))
  return step
}
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
const cases = {}

const THREE_DAYS = [night(20, 9, 2), night(15, 3, 18), night(10, 20, 4)]
cases['three days, both branches on one row, in any order: the newest count of each branch, as the step says'] = async (s, w) => {
  for (const order of ORDERS) {
    w.exec('SAVEPOINT one')
    const id = await s.imports.prepare(sheet(order.map((index) => THREE_DAYS[index])))
    const step = await stepOf(s, id)
    assert.deepEqual(step.lines.map((line) => line.to), [9, 2], `${order}`)
    assert.equal((await s.imports.approve(id, YES)).status, 200)
    assert.deepEqual([refused(s, id), held(s, 105)], [[], [9, 2]], `${order}`)
    s.assertLedgers(`${order}`)
    w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
  }
}
for (const road of ['handed over again', 'Retry']) {
  cases[`three days, stopped after each movement, then ${road}: the same end and the same movements`] = async (s, w) => {
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
      const rows = [...order.map((index) => THREE_DAYS[index]), oat(12, 50), oat(18, 57), oat(19, 45, 'sale')]
      w.exec('SAVEPOINT whole')
      await s.imports.run(sheet(rows), YES)
      const whole = [held(s, 105), held(s, 104), receipts(w), written(w).sort()]
      assert.deepEqual(whole.slice(0, 3), [[9, 2], [45, 60], 1])
      w.exec('ROLLBACK TO whole'); w.exec('RELEASE whole')
      for (let after = 0; after <= 7; after += 1) {
        const label = `${order}, after ${after}`
        w.exec('SAVEPOINT part')
        const id = await s.imports.prepare(sheet(rows))
        const before = w.row('SELECT COUNT(*) AS n FROM inventory_movements').n
        w.exec(`CREATE TRIGGER lost_line BEFORE INSERT ON inventory_movements WHEN (SELECT COUNT(*) FROM inventory_movements) >= ${before + after} BEGIN SELECT RAISE(ABORT, 'D1_ERROR: Network connection lost.'); END`)
        await s.imports.approve(id, YES).catch(() => {})
        w.exec('DROP TRIGGER lost_line')
        if (road === 'Retry') await again(s, id)
        else { s.imports.messages.push({ jobId: id, kind: 'apply' }); await s.imports.drain() }
        assert.deepEqual([held(s, 105), held(s, 104), receipts(w), written(w).sort()], whole, label)
        assert.equal(s.imports.jobRow(id).status, 'completed', label)
        s.assertLedgers(label)
        w.exec('ROLLBACK TO part'); w.exec('RELEASE part')
      }
    }
  }
}
cases['Retry after a refused row: what was counted and written stays, also when goods were sold since'] = async (s, w) => {
  const id = (await s.imports.run(sheet([oat(10, 50), oat(20, 45), night(20, 12, 12), NOBODY]), YES)).id
  assert.deepEqual([refused(s, id), held(s, 104), held(s, 105)], [[5], [45, 60], [12, 12]])
  await s.sell({ items: [{ product: 105, quantity: 1 }, { product: 104, quantity: 5 }], payment: [{ method: 'Cash', amount_usd: 23.74 }] })
  const before = written(w)
  const step = await again(s, id)
  assert.deepEqual([step.lineCount, held(s, 104), held(s, 105), written(w)], [0, [40, 60], [11, 12], before])
  await again(s, id)
  assert.deepEqual([held(s, 104), held(s, 105), written(w)], [[40, 60], [11, 12], before], 'a third time')
  s.assertLedgers('retry')
}
cases['the reviewer\'s sheet: two days, a typed sale, one row without its supplier; corrected and sent again']  = async (s, w) => {
  const rows = (supplier) => [oat(10, 65), oat(20, 60, 'sale'), `12/20/2026,Mint Balm,8850000102,,45,,3.5,2.05,${supplier}`]
  const first = (await s.imports.run(sheet(rows('')), YES)).id
  assert.deepEqual([refused(s, first), held(s, 104), receipts(w)], [[4], [60, 60], 1])
  const [before, balm] = [written(w).length, held(s, 102)[0]]
  const id = await s.imports.prepare(sheet(rows('Supplier One')))
  const step = await stepOf(s, id)
  assert.deepEqual([step.known.count, step.sold.count, step.lines.map((line) => [line.name, line.from, line.to])], [2, 0, [['Mint Balm', balm, 45]]])
  assert.equal((await s.imports.approve(id, YES)).status, 200)
  assert.deepEqual([held(s, 104), held(s, 102)[0], receipts(w), written(w).length], [[60, 60], 45, 1, before + 1], 'no second delivery and no second receipt')
  // An older count that is corrected later says nothing about the stock of now: the count of the 20th stands.
  const older = await s.imports.prepare(sheet([oat(10, 50), ...rows('Supplier One').slice(1)]))
  assert.deepEqual([(await stepOf(s, older)).lineCount, (await s.imports.approve(older, YES)).status, held(s, 104), written(w).length], [0, 200, [60, 60], before + 1])
  s.assertLedgers('corrected')
}
cases['the same counted file sent again: it says when and by whom, and writes no line a second time'] = async (s, w) => {
  const rows = [oat(10, 65), oat(20, 60, 'sale'), night(15, 14, 9), night(18, 12, 12), NOBODY]
  for (const cleaned of [false, true]) {
    w.exec('SAVEPOINT one')
    const first = (await s.imports.run(sheet(rows), YES)).id
    assert.deepEqual([refused(s, first), held(s, 104), held(s, 105), receipts(w)], [[6], [60, 60], [12, 12], 1])
    if (cleaned) w.exec(`DELETE FROM import_job_rows WHERE job_id='${first}'; DELETE FROM import_job_source_rows WHERE job_id='${first}'`)
    // A sale of the 19th that comes into the books later: the count of the 20th did not hold those units.
    await s.sell({ items: [{ product: 104, quantity: 4 }], payment: [{ method: 'Cash', amount_usd: 1.4 }] })
    w.exec("UPDATE inventory_movements SET created_at='2026-12-19 03:00:00' WHERE id=(SELECT MAX(id) FROM inventory_movements)")
    const before = written(w)
    const id = await s.imports.prepare(sheet(rows, 'the same.csv'))
    const step = await stepOf(s, id)
    assert.deepEqual([step.sameFile, step.known.count, step.known.imports.map((entry) => entry.id), step.lineCount, step.sold?.count ?? 0], [undefined, 4, [first], 0, 0], JSON.stringify(step))
    assert.equal((await s.imports.approve(id, YES)).status, 200)
    assert.deepEqual([held(s, 104), held(s, 105), written(w), receipts(w)], [[56, 60], [12, 12], before, 2], `cleaned ${cleaned}`)
    const third = await s.imports.prepare(sheet(rows))
    assert.deepEqual((await stepOf(s, third)).known.imports.map((entry) => entry.id), [first], 'the second one wrote nothing')
    assert.equal((await s.imports.approve(third, YES)).status, 200)
    assert.deepEqual(written(w), before, 'nor a third time')
    // The person has the rows written once more: 60 lay there on the 20th and nothing moved since, so the 4 come back.
    const recount = await s.imports.prepare(sheet(rows))
    assert.equal((await s.imports.approve(recount, { ...YES, write_again: true })).json.code, 'import_rows_again')
    assert.deepEqual((await stepOf(s, recount)).lines.map((line) => [line.name, line.from, line.to]), [['Oat Soap', 56, 60]])
    assert.equal((await s.imports.approve(recount, YES)).status, 200)
    assert.equal(held(s, 104)[0], 60)
    s.assertLedgers('again')
    w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
  }
}
cases['the same counted file while the first import still runs: it has to wait'] = async (s, w) => {
  const rows = [oat(10, 65), oat(20, 60)]
  const [first, second] = [await s.imports.prepare(sheet(rows)), await s.imports.prepare(sheet(rows))]
  assert.equal((await s.call('POST', `/api/import-jobs/${first}/approve`, YES)).status, 200)
  await s.imports.drain(1)
  const early = await s.call('POST', `/api/import-jobs/${second}/approve`, { ...YES, confirm_same_file: first })
  assert.deepEqual([early.status, early.json.code], [409, 'import_sheet_running'])
  await s.imports.drain()
  const before = written(w)
  assert.equal((await s.imports.approve(second, { ...YES, confirm_same_file: first })).status, 200)
  assert.deepEqual([held(s, 104), written(w)], [[60, 60], before])
}
cases['Retry of a day of sales next to a refused row: one receipt, also when the shelf was filled again since'] = async (s, w) => {
  const id = (await s.imports.run(sheet([oat(19, 55, 'sale'), '12/19/2026,Night Cream,8850000105,sale,,10,21.99,9,Supplier One']), YES)).id
  assert.deepEqual([refused(s, id), held(s, 104), held(s, 105), receipts(w)], [[3], [55, 60], [12, 12], 1])
  await s.imports.run({ type: 'inventory', policy: { inventory_action: 'add' }, csv: 'sku,branch,quantity,unit_cost_usd,supplier\nSKU-104,Shop,20,0.12,Supplier One\n' })
  await again(s, id)
  assert.deepEqual([held(s, 104), held(s, 105), receipts(w)], [[75, 60], [12, 12], 1])
  s.assertLedgers('sales')
}
cases['a count that is refused while it is written does not bend the later count of the same product'] = async (s, w) => {
  const noSupplier = '12/10/2026,Oat Soap,8850000104,,70,,0.35,0.12,'
  for (const [label, rows, lines, end] of [
    ['a delivery without a supplier, then a lower count', [noSupplier, oat(20, 45)], [2, 3], 60],
    ['a delivery without a supplier, then the same count', [noSupplier, oat(20, 70)], [2, 3], 60],
    ['a delivery without a supplier, then a sale', [noSupplier, oat(20, 45, 'sale')], [2, 3], 60],
    ['a received date nobody knows, then a higher count', ['12/10/2026,Oat Soap,8850000104,,50,,0.35,0.12,Supplier One,1/1/2020', `${oat(20, 55)},`], [2, 3], 60],
  ]) {
    w.exec('SAVEPOINT one')
    const file = sheet(rows)
    if (rows[0].endsWith('2020')) file.csv = file.csv.replace('supplier\n', 'supplier,batch\n')
    const id = (await s.imports.run(file, YES)).id
    assert.deepEqual([refused(s, id), s.stock(104, SHOP)], [lines, end], label)
    s.assertLedgers(label)
    w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
  }
}

runImportCases(cases).then(() => console.log('PASS exact import, a counted sheet again'), (error) => { console.error(error); process.exitCode = 1 })
