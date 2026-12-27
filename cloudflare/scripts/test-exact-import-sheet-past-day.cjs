'use strict'
// A stock sheet with counts of a past day (exact shop, the real requests): the figure is what lay there at the end of that day,
// so what was sold, received or moved after it stays, exactly as in a dated stock count.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const CREAM = 105, SOAP = 104
const iso = (ago) => new Date(Date.now() + 7 * 3600_000 - ago * 86_400_000).toISOString().slice(0, 10)
const HEAD = 'date,name,barcode,action,shop,warehouse,cost_price,supplier'
const cream = (ago, shop, store = '', action = '') => `${iso(ago)},Night Cream,8850000105,${action},${shop},${store},9.8755,Supplier One`
const sheet = (rows) => ({ type: 'stock_actions', policy: { stock_action_mode: 'reconcile' }, csv: `${HEAD}\n${rows.join('\n')}\n` })
const held = (s, branch = SHOP) => s.stock(CREAM, branch)
const count = async (s, rows, confirm = {}) => {
  const id = await s.imports.prepare(sheet(rows))
  const plan = (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
  let answer = await s.imports.approve(id, { confirm_stock_actions: true, ...confirm })
  if (answer.status === 409 && answer.json.confirm) answer = await s.imports.approve(id, { confirm_stock_actions: true, ...confirm, ...answer.json.confirm })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  const applied = s.imports.rowsOf(id, 'apply')
  // What was promised is what was written.
  if (!applied.some((row) => row.action === 'error')) for (const line of plan.lines) assert.equal(s.stock(line.productId, line.branch === 'Shop' ? SHOP : STORE), line.to, `${line.name} at ${line.branch}`)
  s.assertLedgers('after the sheet')
  return applied
}
const sell = async (s, quantity) => {
  const sold = await s.sell({ items: [{ product: CREAM, quantity }], payment: [{ method: 'Cash', amount_usd: 21.99 * quantity }] })
  assert.ok(sold.status < 300, JSON.stringify(sold.json))
}

runImportCases({
  async 'counted yesterday, sold today: the sales stay sold, also when the sheet comes again'(s) {
    await sell(s, 4)
    assert.equal(held(s), 8)
    await count(s, [cream(1, 12)])
    assert.equal(held(s), 8)
    await count(s, [cream(1, 12)])
    assert.equal(held(s), 8)
  },
  async 'counted yesterday two short and at the other branch one more, sold today: both differences once'(s) {
    await sell(s, 4)
    await count(s, [cream(1, 10, 13)])
    assert.deepEqual([held(s), held(s, STORE)], [6, 13])
  },
  async 'a count of two days ago and one of yesterday: the last count and what moved after it'(s) {
    await sell(s, 4)
    await count(s, [cream(2, 20), cream(1, 11)])
    assert.equal(held(s), 7)
  },
  async 'more was sold since than was counted: the row is refused in words, the other row is written'(s) {
    await sell(s, 5)
    const applied = await count(s, [cream(1, 3), `${iso(1)},Oat Soap,8850000104,,50,,0.12,Supplier One`])
    assert.deepEqual(applied.filter((row) => row.action === 'error').map((row) => [row.line, row.message]),
      [[2, `Night Cream at Shop: 3 were counted on ${iso(1)}, but 5 more went out than came in since. Count it again and use the date of today.`]])
    assert.deepEqual([held(s), s.stock(SOAP, SHOP)], [7, 50])
  },
  async 'a count of today is the stock of now'(s) {
    await sell(s, 4)
    await count(s, [cream(0, 12)])
    assert.equal(held(s), 12)
  },
}).then(() => console.log('PASS exact import, a sheet counted on a past day'), (error) => { console.error(error); process.exitCode = 1 })
