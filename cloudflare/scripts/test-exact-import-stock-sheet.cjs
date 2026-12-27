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

const cases = {}
// Mint Balm holds 40 at the Shop and 30 at the Warehouse.
for (const [shape, row] of [
  ['up at the Shop', `${DAY},${MINT},,45,15,4.75,2.05,Supplier One`], ['up at the Warehouse', `${DAY},${MINT},,35,45,4.75,2.05,Supplier One`],
  ['up at the Shop, action add', `${DAY},${MINT},add,45,15,4.75,2.05,Supplier One`], ['up at the Warehouse, action sale', `${DAY},${MINT},sale,35,45,4.75,2.05,Supplier One`],
]) {
  cases[`counted ${shape}, down at the other branch: refused whole, the day's other rows go on`] = async (s, w) => {
    const done = await run(s, 'reconcile', [row, `${DAY},${OAT},${shape.endsWith('sale') ? 'sale' : ''},50,,0.35,0.12,Supplier One`])
    assert.deepEqual(done.rows.map((entry) => [entry.line, entry.action]), [[2, 'error'], [3, 'update']], 'said before anything is written')
    assert.deepEqual([refused(done), done.job.status, done.job.failed_rows], [[[2, UP_AND_DOWN]], 'completed_with_errors', 1])
    assert.deepEqual([held(s, 102), held(s, 104), sold(w)], [[40, 30], [50, 60], [[104, SHOP, 10]]])
    s.assertLedgers(shape)
  }
}
cases['the same count on two rows, one for each branch, is written in full'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},,35,,4.75,2.05,Supplier One`, `${DAY},${MINT},,,45,4.75,2.05,Supplier One`])
  assert.deepEqual([refused(done), done.job.status, held(s, 102), sold(w)], [[], 'completed', [35, 45], [[102, SHOP, 5]]])
  s.assertLedgers('two rows')
}
cases['a numbered sale is one receipt: a row of it that is refused holds the whole receipt back'] = async (s, w) => {
  const done = await run(s, 'reconcile', [`${DAY},${MINT},sale1,35,45,4.75,2.05,Supplier One`, `${DAY},${OAT},sale1,50,,0.35,0.12,Supplier One`])
  assert.deepEqual([refused(done).map(([line]) => line), held(s, 102), held(s, 104), sold(w)], [[2, 3], [40, 30], [60, 60], []])
}
const NO_SALE_THERE = 'Warehouse does not sell, so a drop there cannot be written as a sale. To lower its stock use Inventory, Import, Set exact count.'
for (const [mode, action, count, drop] of [['reconcile', '', '35,25', '50'], ['direct', 'sale', '5,5', '10'], ['reconcile', 'sale', ',25', '50']]) {
  cases[`${mode}${action && `, action ${action}`}: a drop at a branch that does not sell is refused alone, the day's other sales go on`] = async (s, w) => {
    const done = await run(s, mode, [`${DAY},${MINT},${action},${count},4.75,2.05,`, `${DAY},${OAT},${action},${drop},,0.35,0.12,`])
    assert.deepEqual(done.rows.map((entry) => [entry.line, entry.action]), [[2, 'error'], [3, 'update']], 'said before anything is written')
    assert.deepEqual([refused(done), held(s, 102), held(s, 104), sold(w)], [[[2, NO_SALE_THERE]], [40, 30], [50, 60], [[104, SHOP, 10]]])
    s.assertLedgers(mode)
  }
}
cases['a row that sells at two selling branches is one receipt line for each, and written once'] = async (s, w) => {
  w.exec("UPDATE branches SET canonical_key=LOWER(name), role='shop' WHERE id IN (1,2)")
  const done = await run(s, 'reconcile', [`${DAY},${MINT},,35,25,4.75,2.05,`, `${DAY},${OAT},,50,,0.35,0.12,`])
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
