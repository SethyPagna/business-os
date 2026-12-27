'use strict'
// The stock sheet (Stock movements in the import window) on the exact shop, with the real requests: a row is written whole or
// refused whole, and one refused row leaves the other rows of its day alone.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const DAY = '12/20/2026'
const HEAD = 'date,name,barcode,action,shop,warehouse,selling_price,cost_price,supplier'
const sheet = (mode, rows) => ({ type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: mode, auto_approve: true }, csv: `${HEAD}\n${rows.join('\n')}\n` })
const MINT = 'Mint Balm,8850000102', OAT = 'Oat Soap,8850000104'
const held = (s, id) => [s.stock(id, SHOP), s.stock(id, STORE)]
const run = (s, mode, rows) => s.imports.run(sheet(mode, rows), { confirm_stock_actions: true })
const refused = (done) => done.applied.filter((row) => row.action === 'error').map((row) => [row.line, row.message])
const UP_AND_DOWN = 'One branch goes up and the other goes down. Put each branch on its own row.'
const sold = (w) => w.rows("SELECT si.product_id AS product, si.branch_id AS branch, si.quantity AS quantity FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.cashier_name='Unified stock import' ORDER BY 1,2").map((row) => [row.product, row.branch, row.quantity])

/** Stock corrections: product, branch, units, the line of the file they came from. */
const lowered = (w) => w.rows("SELECT product_id AS product, branch_id AS branch, quantity, reason, substr(created_at,1,10) AS day FROM inventory_movements WHERE movement_type='out' ORDER BY 1,2").map((row) => {
  assert.equal(row.day, '2026-12-20', 'on the day of the count')
  return [row.product, row.branch, row.quantity, row.reason]
})
const receipts = (w) => w.row('SELECT COUNT(*) AS n FROM sales').n

const cases = {}
// Mint Balm holds 40 at the Shop and 30 at the Warehouse. A count is never a sale; only the word "sale" on a row makes one.
for (const [shape, row, now, down] of [
  ['up at the Shop', `${DAY},${MINT},,45,15,4.75,2.05,Supplier One`, [45, 15], [STORE, 15]], ['up at the Warehouse', `${DAY},${MINT},,35,45,4.75,2.05,Supplier One`, [35, 45], [SHOP, 5]],
  ['up at the Shop, action add', `${DAY},${MINT},add,45,15,4.75,2.05,Supplier One`, [45, 15], [STORE, 15]],
]) {
  cases[`counted ${shape}, down at the other branch: both are written, nothing is sold`] = async (s, w) => {
    const done = await run(s, 'reconcile', [row, `${DAY},${OAT},,50,,0.35,0.12,Supplier One`])
    assert.deepEqual([refused(done), done.job.status], [[], 'completed'])
    assert.deepEqual([held(s, 102), held(s, 104), receipts(w)], [now, [50, 60], 0])
    assert.deepEqual(lowered(w), [[102, ...down, 'file.csv, line 2'], [104, SHOP, 10, 'file.csv, line 3']])
    s.assertLedgers(shape)
  }
}
cases['counted up at one branch and down at the other with the word sale: refused whole, the day\'s other sales go on'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},sale,35,45,4.75,2.05,Supplier One`, `${DAY},${OAT},sale,50,,0.35,0.12,Supplier One`])
  assert.deepEqual(done.rows.map((entry) => [entry.line, entry.action]), [[2, 'error'], [3, 'update']], 'said before anything is written')
  assert.deepEqual([refused(done), done.job.status, done.job.failed_rows], [[[2, UP_AND_DOWN]], 'completed_with_errors', 1])
  assert.deepEqual([held(s, 102), held(s, 104), sold(w), lowered(w)], [[40, 30], [50, 60], [[104, SHOP, 10]], []])
  s.assertLedgers('sale')
}
cases['a row that goes up and down is written whole or not at all, also when it is handed over twice'] = async (s, w) => {
  // The rise has no cost: a delivery without one is refused, so the fall of the same row must not be written either.
  const refusedRow = await run(s, 'reconcile', [`${DAY},${MINT},,45,15,4.75,,`, `${DAY},${OAT},,50,,0.35,0.12,`])
  assert.deepEqual([refused(refusedRow).map(([line]) => line), held(s, 102), held(s, 104)], [[2], [40, 30], [50, 60]])
  const id = await s.imports.prepare(sheet('reconcile', [`${DAY},${MINT},,45,15,4.75,2.05,Supplier One`, `${DAY},${OAT},,45,,0.35,0.12,`]))
  assert.equal((await s.call('POST', `/api/import-jobs/${id}/approve`, { confirm_stock_actions: true })).status, 200)
  await s.imports.drain(1) // planned, nothing written yet
  const message = { ...s.imports.messages[0] }
  const job = w.row('SELECT status, phase, chunk_cursor, chunk_state_json FROM import_jobs WHERE id=?', id)
  const rows = w.rows("SELECT row_number, action, result_json FROM import_job_rows WHERE job_id=? AND phase='apply'", id)
  assert.deepEqual([held(s, 102), held(s, 104)], [[40, 30], [50, 60]])
  await s.imports.drain()
  assert.deepEqual([held(s, 102), held(s, 104)], [[45, 15], [45, 60]])
  // The part died before it could say what it had written, and one more is sold before it is handed over again.
  w.exec(`UPDATE import_jobs SET status='${job.status}', phase='${job.phase}', chunk_cursor=${job.chunk_cursor}, chunk_state_json='${job.chunk_state_json.replaceAll("'", "''")}' WHERE id='${id}'`)
  for (const row of rows) w.exec(`UPDATE import_job_rows SET action='${row.action}', result_json='${row.result_json.replaceAll("'", "''")}' WHERE job_id='${id}' AND phase='apply' AND row_number=${row.row_number}`)
  const items = [{ product: 104, quantity: 1 }]
  assert.ok((await s.sell({ items, payment: [{ method: 'Cash', amount_usd: 1 }] })).status < 300)
  s.imports.messages.push(message)
  await s.imports.drain()
  assert.deepEqual([s.imports.jobRow(id).status, held(s, 102), held(s, 104)], ['completed', [45, 15], [44, 60]], 'nothing is written twice')
  s.assertLedgers('twice')
}
// One product on several rows of a counted sheet.
for (const [shape, rows, now, moved, errors] of [
  ['the same count twice', [[DAY, 35], [DAY, 35]], 35, [[5, 2]], []],
  ['two days, the later one below', [['12/10/2026', 38], [DAY, 35]], 35, [[2, 2], [3, 3]], []],
  ['two days, the later one first in the file', [[DAY, 35], ['12/10/2026', 38]], 35, [[3, 2], [2, 3]], []],
  ['two different counts of one day', [[DAY, 35], [DAY, 33]], 35, [[5, 2]], [[3, 'Row 2 already counts this product at Shop. Keep one count per product and branch.']]],
  ['the first of two counts cannot be read', [[DAY, 'many'], [DAY, 33]], 33, [[7, 3]], [2]],
]) {
  cases[`one product on two rows, ${shape}: it ends at the last count`] = async (s, w) => {
    const id = await s.imports.prepare(sheet('reconcile', rows.map(([day, count]) => `${day},${MINT},,${count},,4.75,2.05,`)))
    const step = (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
    assert.deepEqual([step.lines.map((line) => [line.from, line.to]), step.refused.count], [[[40, now]], errors.length])
    const answer = await s.imports.approve(id, { confirm_stock_actions: true })
    assert.equal(answer.status, 200, JSON.stringify(answer.json))
    const errored = s.imports.rowsOf(id, 'apply').filter((row) => row.action === 'error').map((row) => [row.line, row.message])
    assert.deepEqual(errors.every(Number.isInteger) ? errored.map(([line]) => line) : errored, errors)
    assert.deepEqual([held(s, 102), w.rows("SELECT quantity, reason FROM inventory_movements WHERE movement_type='out' ORDER BY id").map((row) => [row.quantity, Number(row.reason.split('line ')[1])])], [[now, 30], moved])
    s.assertLedgers(shape)
  }
}
cases['the step says what is booked as a sale and for how much, and what is only corrected; that is what is written'] = async (s, w) => {
  for (const [mode, rows, sale, corrected] of [
    ['reconcile', [`${DAY},${MINT},,35,,4.75,2.05,`, `${DAY},Clay Mask,8850000103,,33,,3.68,1.4,`, `${DAY},${OAT},sale,50,,0.35,0.12,`], { count: 1, usd: 3.5 }, { count: 2 }],
    ['direct', [`${DAY},${MINT},sale,5,,4.75,2.05,`, `${DAY},${OAT},sale,10,,0.35,0.12,`, `${DAY},${OAT},add,,3,0.35,0.12,Supplier One`], { count: 2, usd: 27.25 }, { count: 0 }],
  ]) {
    w.exec('SAVEPOINT road')
    const id = await s.imports.prepare(sheet(mode, rows))
    const step = (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
    assert.deepEqual([step.sold, step.lowered], [sale, corrected], mode)
    assert.ok(step.lines.every((entry) => !('soldUsd' in entry)))
    assert.equal((await s.imports.approve(id, { confirm_stock_actions: true })).status, 200)
    assert.deepEqual([w.row('SELECT COALESCE(SUM(total_usd),0) AS usd FROM sales').usd, lowered(w).length], [sale.usd, corrected.count], mode)
    s.imports.messages.length = 0
    w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
  }
}
cases['the newest day first in the file: a fall waits for the rise of the day before it'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},,10,,4.75,2.05,Supplier One`, `12/10/2026,${MINT},,60,,4.75,2.05,Supplier One`, `${DAY},${OAT},,45,,0.35,0.12,`])
  assert.deepEqual([refused(done), done.job.status, held(s, 102), held(s, 104)], [[], 'completed', [10, 30], [45, 60]])
  assert.deepEqual(w.rows("SELECT movement_type AS type, quantity FROM inventory_movements WHERE product_id=102 AND movement_type IN ('add','out') ORDER BY created_at, id").map((row) => [row.type, row.quantity]), [['add', 20], ['out', 50]])
  s.assertLedgers('newest first')
}
cases['the newest day first, with the word sale: the sale waits for the rise of the day before it too'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},sale,10,,4.75,2.05,`, `12/10/2026,${MINT},,60,,4.75,2.05,Supplier One`])
  assert.deepEqual([refused(done), done.job.status, held(s, 102), receipts(w), w.row('SELECT SUM(quantity) AS n FROM sale_items').n], [[], 'completed', [10, 30], 1, 50])
  s.assertLedgers('newest first, sold')
}
cases['a new product on two rows of a counted sheet: it is made once, with the count of the last day'] = async (s, w) => {
  const fresh = (day, shop, warehouse) => `${day},Rose Mask,8850000999,,${shop},${warehouse},5,2,Supplier One`
  const done = await run(s, 'reconcile', [fresh(DAY, 5, ''), fresh(DAY, 5, 3)])
  const id = w.row("SELECT id FROM products WHERE name='Rose Mask'")?.id
  assert.deepEqual([refused(done), done.job.status, w.row("SELECT COUNT(*) AS n FROM products WHERE name='Rose Mask'").n, held(s, id)], [[], 'completed', 1, [5, 3]])
  s.assertLedgers('new on two rows')
}
cases['a product counted above and then counted again: the rise is one delivery'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},,45,,4.75,2.05,Supplier One`, `${DAY},${MINT},,45,,4.75,2.05,Supplier One`])
  assert.deepEqual([refused(done), done.job.status, held(s, 102)], [[], 'completed', [45, 30]])
  assert.equal(w.row("SELECT COALESCE(SUM(quantity),0) AS n FROM inventory_movements WHERE movement_type='add'").n, 5)
  s.assertLedgers('rise')
}
cases['a count that is lower leaves what "Set exact count" leaves: the same units of the same received dates at the same cost'] = async (s, w) => {
  // Clay Mask holds 5, 5 and 30 of three received dates.
  const left = () => [s.lots(103, SHOP), w.rows("SELECT product_id, branch_id, movement_type, quantity, unit_cost_usd, total_cost_usd, batch_id FROM inventory_movements ORDER BY id"), w.row('SELECT cost_price_usd FROM products WHERE id=103')]
  w.exec('SAVEPOINT road')
  await s.imports.run({ type: 'inventory', policy: { inventory_action: 'set' }, csv: 'sku,branch,quantity\nSKU-103,Shop,33\n' })
  const byCount = left()
  s.imports.messages.length = 0
  w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
  const done = await run(s, 'reconcile', [`${DAY},Clay Mask,8850000103,,33,,3.68,1.4,`])
  assert.deepEqual([refused(done), done.job.status], [[], 'completed'])
  assert.deepEqual(left(), byCount)
  s.assertLedgers('same as Set')
  // And the line can be taken back like any other.
  const movement = w.row('SELECT id FROM inventory_movements ORDER BY id DESC LIMIT 1').id
  const back = await s.revertMovement(movement)
  assert.equal(back.status, 200, JSON.stringify(back.json))
  assert.deepEqual(s.lots(103, SHOP).map((lot) => lot.quantity), [5, 5, 30])
  s.assertLedgers('taken back')
}
cases['Direct: a word the sheet does not know is refused, it never becomes a delivery'] = async (s, w) => {
  const done = await run(s, 'direct', [`${DAY},${MINT},broken,5,,4.75,2.05,Supplier One`, `${DAY},${OAT},sale,7,,0.35,0.12,`])
  assert.deepEqual(refused(done), [[2, 'The action "broken" is not known. Write add or sale, or leave it empty.']])
  assert.deepEqual([held(s, 102), held(s, 104)], [[40, 30], [53, 60]])
}
cases['the same count on two rows, one for each branch, is written in full'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},,35,,4.75,2.05,Supplier One`, `${DAY},${MINT},,,45,4.75,2.05,Supplier One`])
  assert.deepEqual([refused(done), done.job.status, held(s, 102), receipts(w), lowered(w)], [[], 'completed', [35, 45], 0, [[102, SHOP, 5, 'file.csv, line 2']]])
  s.assertLedgers('two rows')
}
cases['a numbered sale is one receipt: a row of it that is refused holds the whole receipt back'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},sale1,35,45,4.75,2.05,Supplier One`, `${DAY},${OAT},sale1,50,,0.35,0.12,Supplier One`])
  assert.deepEqual([refused(done).map(([line]) => line), held(s, 102), held(s, 104), sold(w)], [[2, 3], [40, 30], [60, 60], []])
}
const NO_SALE_THERE = 'Warehouse does not sell, so a drop there cannot be written as a sale. To lower its stock use Inventory, Import, Set exact count.'
cases['counted lower at both branches, one of which does not sell: both are written'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},,35,25,4.75,2.05,`, `${DAY},${OAT},,,0,0.35,0.12,`])
  assert.deepEqual([refused(done), done.job.status, held(s, 102), held(s, 104), receipts(w)], [[], 'completed', [35, 25], [60, 0], 0])
  assert.deepEqual(lowered(w), [[102, SHOP, 5, 'file.csv, line 2'], [102, STORE, 5, 'file.csv, line 2'], [104, STORE, 60, 'file.csv, line 3']])
  s.assertLedgers('both lower')
}
for (const [mode, action, count, drop] of [['direct', 'sale', '5,5', '10'], ['reconcile', 'sale', ',25', '50']]) {
  cases[`${mode}${action && `, action ${action}`}: a drop at a branch that does not sell is refused alone, the day's other sales go on`] = async (s, w) => {
    const done = await run(s, mode, [`${DAY},${MINT},${action},${count},4.75,2.05,`, `${DAY},${OAT},${action},${drop},,0.35,0.12,`])
    assert.deepEqual(done.rows.map((entry) => [entry.line, entry.action]), [[2, 'error'], [3, 'update']], 'said before anything is written')
    assert.deepEqual([refused(done), held(s, 102), held(s, 104), sold(w)], [[[2, NO_SALE_THERE]], [40, 30], [50, 60], [[104, SHOP, 10]]])
    s.assertLedgers(mode)
  }
}
cases['a row that sells at two selling branches is one receipt line for each, and written once'] = async (s, w) => {
  w.exec("UPDATE branches SET canonical_key=LOWER(name), role='shop' WHERE id IN (1,2)")
  const done = await run(s, 'reconcile', [`${DAY},${MINT},sale,35,25,4.75,2.05,`, `${DAY},${OAT},sale,50,,0.35,0.12,`])
  assert.deepEqual([refused(done), done.job.status, held(s, 102), held(s, 104)], [[], 'completed', [35, 25], [50, 60]])
  assert.deepEqual(sold(w), [[102, SHOP, 5], [102, STORE, 5], [104, SHOP, 10]])
  s.assertLedgers('two selling branches')
}
cases['a column that names no one active branch: refused by its row, no product without its stock, the other rows go on'] = async (s, w) => {
  // Two selling branches, the second one outside the sheet's columns.
  w.exec("UPDATE branches SET canonical_key='shop' WHERE id=1")
  w.exec("UPDATE branches SET role='shop' WHERE id=2")
  const products = w.row('SELECT COUNT(*) AS n FROM products').n
  const done = await run(s, 'direct', [`${DAY},New Thing,8850000777,,,5,3,1,Supplier One`, `${DAY},${MINT},sale,,2,4.75,2.05,`, `${DAY},${OAT},sale,7,,0.35,0.12,`, `${DAY},${OAT},,3,,0.35,0.12,Supplier One`])
  assert.deepEqual(refused(done), [2, 3].map((line) => [line, 'Branch "Warehouse" must uniquely match an existing active Shop or Warehouse.']))
  assert.deepEqual([w.row('SELECT COUNT(*) AS n FROM products').n, held(s, 102), held(s, 104), sold(w)], [products, [40, 30], [56, 60], [[104, SHOP, 7]]])
  s.assertLedgers('unknown branch')
}

runImportCases(cases).then(() => console.log('PASS exact import, the stock sheet'), (error) => { console.error(error); process.exitCode = 1 })
