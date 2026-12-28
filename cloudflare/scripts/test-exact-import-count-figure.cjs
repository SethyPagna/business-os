'use strict'
// A stock count from a file, by the count window and by a sheet (exact shop, the real requests): the stock ends at the figure of
// the file, whatever day it names and whatever moved since. No movement is added to it or taken from it.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const CREAM = 105 // 12 at the Shop, 12 at the Warehouse
const day = (ago) => new Date(Date.now() + 7 * 3600_000 - ago * 86_400_000).toISOString().slice(0, 10)
const ok = (answer, what) => { assert.ok(answer.status >= 200 && answer.status < 300, `${what}: ${answer.status} ${JSON.stringify(answer.json)}`); return answer.json }
const sell = async (s) => ok(await s.sell({ items: [{ product: CREAM, quantity: 4 }], payment: [{ method: 'Cash', amount_usd: 87.96 }] }), 'sell')

const MOVED = {
  'nothing moved': async () => {},
  'four sold': sell,
  'a sale cancelled': async (s) => ok(await s.cancel((await sell(s)).id), 'cancel'),
  'five received': async (s) => ok(await s.adjust({ productId: CREAM, branchId: SHOP, type: 'add', quantity: 5, unitCostUsd: 9, supplierName: 'Supplier One' }), 'receive'),
  'three moved to the Warehouse': async (s) => ok(await s.transfer({ product: CREAM, from: SHOP, to: STORE, quantity: 3, batch: 1051 }), 'transfer'),
  'three removed by hand': async (s) => ok(await s.adjust({ productId: CREAM, branchId: SHOP, type: 'remove', quantity: 3, batchId: 1051, stock_reason: 'Broken' }), 'remove'),
  'set to seven by hand': async (s) => ok(await s.setLot(CREAM, SHOP, 1051, 7), 'set'),
}
const ROADS = {
  async 'the count window'(s, counts) {
    const entries = counts.map(([ago, count]) => ({ date: day(ago), productId: CREAM, branchId: SHOP, count }))
    const seen = ok(await s.call('POST', '/api/inventory/dated-stock-count/preview', { entries }), 'preview')
    ok(await s.call('POST', '/api/inventory/dated-stock-count/apply', { entries, confirm_zero_key: seen.stock.zero.key }), 'apply')
  },
  async 'a sheet'(s, counts) {
    const rows = counts.map(([ago, count]) => `${day(ago)},Night Cream,8850000105,,${count},9.8755,Supplier One`)
    const id = await s.imports.prepare({ type: 'stock_actions', policy: { stock_action_mode: 'reconcile' }, csv: `date,name,barcode,action,shop,cost_price,supplier\n${rows.join('\n')}\n` })
    ok(await s.imports.approve(id, { confirm_stock_actions: true }), 'approve')
  },
}

const cases = {}
for (const [road, count] of Object.entries(ROADS)) {
  for (const [what, move] of Object.entries(MOVED)) {
    cases[`${road}, ${what} since the counted day`] = async (s, w) => {
      await move(s)
      for (const [name, counts, figure] of [['yesterday', [[1, 9]], 9], ['a day in the past, more than is there', [[20, 30]], 30], ['two days', [[3, 2], [1, 14]], 14], ['today', [[0, 6]], 6]]) {
        w.exec('SAVEPOINT one')
        await count(s, counts)
        assert.equal(s.stock(CREAM, SHOP), figure, `counted ${name}`)
        s.assertLedgers(`${road}, ${what}, counted ${name}`)
        w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
      }
    }
  }
}
runImportCases(cases).then(() => console.log('PASS exact import, a count ends at its figure'), (error) => { console.error(error); process.exitCode = 1 })
