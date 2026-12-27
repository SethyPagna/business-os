'use strict'
// Sales that come from a file, on a shop whose rate is 4,000 (exact shop, the real requests): the record says the same as the
// till's record of the same sale.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const DAY = '12/20/2026'
const HEAD = 'date,name,barcode,action,shop,warehouse,selling_price,cost_price,supplier'
const sheet = (rows) => ({ type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: 'direct', auto_approve: true }, csv: `${HEAD}\n${rows.join('\n')}\n` })
const HEADER = ['exchange_rate', 'subtotal_usd', 'subtotal_khr', 'total_usd', 'total_khr', 'payment_currency', 'sale_status']
const LINE = ['product_id', 'quantity', 'applied_price_usd', 'applied_price_khr', 'base_price_usd', 'base_price_khr', 'total_usd', 'total_khr']
const record = (w) => {
  const sale = w.row(`SELECT id, ${HEADER.join(', ')} FROM sales ORDER BY id DESC LIMIT 1`)
  return { header: Object.fromEntries(HEADER.map((name) => [name, sale[name]])), lines: w.rows(`SELECT ${LINE.join(', ')} FROM sale_items WHERE sale_id=? ORDER BY product_id`, sale.id) }
}

const cases = {}
cases['a sale in a stock sheet carries the shop\'s rate and its riel amounts, as at the till'] = async (s, w) => {
  const items = [{ product: 102, quantity: 5 }, { product: 103, quantity: 3 }]
  w.exec('SAVEPOINT till')
  const sold = await s.sell({ items, payment: [{ method: 'Cash', amount_usd: s.saleTotal(items) }] })
  assert.ok(sold.status < 300, JSON.stringify(sold.json))
  const till = record(w)
  w.exec('ROLLBACK TO till'); w.exec('RELEASE till')
  assert.deepEqual([till.header.exchange_rate, till.header.total_khr > 0], [4000, true])
  const done = await s.imports.run(sheet([`${DAY},Mint Balm,8850000102,sale,5,,4.75,2.05,`, `${DAY},Clay Mask,8850000103,sale,3,,3.68,1.4,`]), { confirm_stock_actions: true })
  assert.equal(done.job.status, 'completed', String(done.job.last_error))
  assert.deepEqual(record(w), till)
  s.assertLedgers('sheet')
}
cases['a shop without a stored rate: 4,100, as at the till'] = async (s, w) => {
  w.exec("DELETE FROM settings WHERE key='exchange_rate'")
  const done = await s.imports.run(sheet([`${DAY},Mint Balm,8850000102,sale,2,,4.75,2.05,`]), { confirm_stock_actions: true })
  assert.equal(done.job.status, 'completed', String(done.job.last_error))
  const { header } = record(w)
  assert.deepEqual([header.exchange_rate, header.total_khr], [4100, 38950])
}
cases['a file of old sales without a rate takes the shop\'s rate, one that names its rate keeps it'] = async (s, w) => {
  for (const [rate, expected] of [['', 4000], ['4050', 4050]]) {
    w.exec('SAVEPOINT road')
    const done = await s.imports.run({ type: 'sales', policy: {}, csv: `receipt_number,created_at,product_name,quantity,unit_price_usd,exchange_rate,branch_name\nOLD-1,2026-11-20,Mint Balm,2,4.5,${rate},Shop\n` })
    assert.equal(done.job.status, 'completed', JSON.stringify(done.applied))
    const { header, lines } = record(w)
    // 4.50 in the file, 4.75 (19,000 riel) at the shop today.
    assert.deepEqual([header.exchange_rate, header.subtotal_khr, header.total_khr, lines[0].applied_price_khr, lines[0].total_khr], [expected, 9 * expected, 9 * expected, 4.5 * expected, 9 * expected], `rate ${rate || 'empty'}`)
    s.imports.messages.length = 0
    w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
  }
}

runImportCases(cases, { rate: 4000 }).then(() => console.log('PASS exact import, sales from a file'), (error) => { console.error(error); process.exitCode = 1 })
