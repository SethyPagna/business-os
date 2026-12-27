'use strict'
// Goods a customer brings back broken cost the shop once. Their cost stays in the sale's cost of goods, so profit carries it; throwing the goods away, inside the
// return or later from the held row, is no second cost. The units and their value are shown beside the losses, never in the sum.
// Only while the sale counts: with a cancelled sale, or no sale at all, profit carries nothing, and throwing the goods away is a loss like any other.
// Every migration on a real SQLite, the real plans of the return's and the disposal's rows, the real report function; all names are invented.
// Run (from cloudflare/): node scripts/test-returned-goods-counted-once-pure.cjs
const assert = require('node:assert/strict')
const { createLotSetWorld } = require('./harness/lot_set_world.cjs')

const w = createLotSetWorld({ admin: true })
const { planDamagedReturnLine } = w.load('lib/returnsStock.ts')
const { allocateTaggedLots, planDisposeTagged, planHoldAsTagged, readOpenTaggedLots } = w.load('lib/damagedLotActions.ts')
const { getSalesTotals, removalLossReportFor } = w.load('lib/salesAnalytics.ts')
const { executeStockTransaction } = w.load('lib/stockTransaction.ts')

const OCTOBER = { startDate: '2026-10-01', endDate: '2026-10-31' }
const ACTOR = { userId: 7, userName: 'Stock User' }
const PRICE = 10, COST = 4

// One unit, cost 4, sold for 10 on 5 October; the return is on 6 October.
function sold({ status = 'completed' } = {}) {
  const f = w.world()
  f.raw.exec('PRAGMA foreign_keys=OFF')
  w.seed(f, `INSERT INTO sales(id,receipt_number,sale_status,branch_id,total_usd,subtotal_usd,amount_paid_usd,exchange_rate,created_at)
      VALUES(500,'R500','${status}',1,${PRICE},${PRICE},${status === 'awaiting_payment' ? 0 : PRICE},4100,'2026-10-05 03:00:00');
    INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,branch_id,batch_id) VALUES(600,500,1,'Serum',1,${PRICE},${PRICE},${COST},1,10);`)
  return f
}
function returned(f, { action, refund, sale = 500 }) {
  w.seed(f, `INSERT INTO returns(id,return_number,sale_id,status,return_scope,return_type,total_refund_usd,refund_currency,exchange_rate,branch_id,created_at)
      VALUES(700,'RT700',${sale},'completed','customer','manual',${refund},'USD',4100,1,'2026-10-06 03:00:00');
    INSERT INTO return_items(id,return_id,sale_item_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,stock_action,return_to_stock,branch_id)
      VALUES(800,700,${sale === 'NULL' ? 'NULL' : 600},1,'Serum',1,${refund},${refund},${COST},'${action}',${action === 'restock' ? 1 : 0},1);`)
}
const write = (f, statements) => executeStockTransaction(f.db, statements, 'retry')
const line = (disposition, extra = {}) => planDamagedReturnLine({ productId: 1, productName: 'Serum', branchId: 1, batchId: 10, returnIdSql: '700', quantity: 1, reason: 'cracked', userId: 7, userName: 'Stock User',
  tag: 'broken', disposition, unitCostUsd: COST, unitCostKhr: null, ...extra })
async function dispose(f, quantity) {
  const { takes, uncovered } = allocateTaggedLots(await readOpenTaggedLots(f.db, { productId: 1, branchId: 1, tag: 'broken' }), quantity)
  assert.equal(uncovered, 0)
  await write(f, planDisposeTagged({ productId: 1, productName: 'Serum', branchId: 1, branchName: 'Shop', tag: 'broken', reason: 'thrown away', takes, actor: ACTOR }))
}
async function figures(f) {
  w.seed(f, "UPDATE inventory_movements SET created_at='2026-10-06 03:00:00'")
  const t = await getSalesTotals({ ...f.env }, OCTOBER)
  return { revenue: t.revenue_usd, cost: t.cost_usd, profit: t.profit_usd, loss: t.removal_loss_usd, lossUnits: t.removal_loss_qty, after: t.profit_after_losses_usd,
    returned: [t.removal_loss_returned_qty, t.removal_loss_returned_usd], unvalued: [t.removal_loss_unvalued_rows, t.removal_loss_returned_unvalued_rows] }
}
const writeOffs = (f) => f.raw.prepare("SELECT quantity, total_cost_usd, removal_kind, reference_id FROM inventory_movements WHERE movement_type='write_off' ORDER BY id").all().map((row) => ({ ...row }))

let failed = 0
async function check(name, fn) {
  try { await fn(); console.log('PASS ' + name) } catch (error) { failed += 1; console.error('FAIL ' + name + '\n', error) }
}

const CASES = {
  'back on the shelf': { action: 'restock', cost: 0, returned: [0, 0] },
  'broken and kept aside': { action: 'damaged', cost: COST, returned: [0, 0], run: (f) => write(f, line('keep')) },
  'broken and thrown away in the return': { action: 'damaged', cost: COST, returned: [1, COST], run: (f) => write(f, line('remove')) },
  'broken, kept aside and thrown away later': { action: 'damaged', cost: COST, returned: [1, COST], run: async (f) => { await write(f, line('keep')); await dispose(f, 1) } },
}

;(async () => {
  for (const [paid, status] of [['a paid sale', 'completed'], ['a Not Paid sale', 'awaiting_payment']]) {
    for (const [refundName, refund] of [['full refund', PRICE], ['part refund', 6], ['no refund', 0]]) {
      await check(`${paid}, ${refundName}: the cost counts once in each of the four cases`, async () => {
        for (const [name, { action, cost, returned: units, run }] of Object.entries(CASES)) {
          const f = sold({ status })
          returned(f, { action, refund })
          await run?.(f)
          const profit = PRICE - refund - cost
          assert.deepEqual(await figures(f), { revenue: PRICE - refund, cost, profit, loss: 0, lossUnits: 0, after: profit, returned: units, unvalued: [0, 0] }, name)
        }
      })
    }
  }

  await check('the row says Broken in both places', async () => {
    for (const name of ['broken and thrown away in the return', 'broken, kept aside and thrown away later']) {
      const f = sold()
      returned(f, { action: 'damaged', refund: PRICE })
      await CASES[name].run(f)
      assert.deepEqual(writeOffs(f).map((row) => [row.quantity, row.total_cost_usd, row.removal_kind]), [[1, COST, 'broken']], name)
    }
  })

  await check('the sale is cancelled afterwards: profit carries no cost any more, so the goods are a loss', async () => {
    const f = sold()
    returned(f, { action: 'damaged', refund: PRICE })
    await write(f, line('remove'))
    w.seed(f, "UPDATE sales SET sale_status='cancelled' WHERE id=500")
    const now = await figures(f)
    assert.deepEqual([now.cost, now.profit, now.loss, now.lossUnits, now.after, now.returned], [0, 0, COST, 1, -COST, [0, 0]])
  })

  await check('a return without a sale: profit never carried the cost, so the goods are a loss', async () => {
    const f = sold()
    returned(f, { action: 'damaged', refund: 0, sale: 'NULL' })
    await write(f, line('remove'))
    const now = await figures(f)
    assert.deepEqual([now.profit, now.loss, now.after, now.returned], [PRICE - COST, COST, PRICE - COST - COST, [0, 0]])
  })

  await check('one disposal of goods from a return and from our own shelf: each is saved on its own, and only ours is a loss', async () => {
    const f = sold()
    returned(f, { action: 'damaged', refund: PRICE })
    await write(f, line('keep'))
    await write(f, planHoldAsTagged({ productId: 1, productName: 'Serum', branchId: 1, branchName: 'Shop', batchId: 10, quantity: 2, tag: 'broken', source: 'remove', reason: 'fell',
      cost: { unitCostUsd: 3, unitCostKhr: null, totalCostUsd: 6, totalCostKhr: null }, referenceId: null, actor: ACTOR }))
    await dispose(f, 3)
    assert.deepEqual(writeOffs(f).map((row) => [row.quantity, row.total_cost_usd]).sort(), [[1, COST], [2, 6]])
    const now = await figures(f)
    assert.deepEqual([now.loss, now.lossUnits, now.returned, now.after], [6, 2, [1, COST], now.profit - 6])
    assert.equal(f.raw.prepare('SELECT SUM(quantity_remaining) AS n FROM damaged_stock_lots').get().n, 0)
  })

  await check('a cost that was never recorded is named beside the units, and does not make the losses incomplete', async () => {
    const f = sold()
    returned(f, { action: 'damaged', refund: PRICE })
    await write(f, line('remove', { batchId: null, unitCostUsd: null }))
    const now = await figures(f)
    assert.deepEqual([now.loss, now.returned, now.unvalued], [0, [1, 0], [0, 1]])
  })

  await check('per day and branch the same: the units beside the losses, the sum without them', async () => {
    const f = sold()
    returned(f, { action: 'damaged', refund: PRICE })
    await write(f, line('remove'))
    w.seed(f, "UPDATE inventory_movements SET created_at='2026-10-06 03:00:00'")
    const report = await removalLossReportFor({ ...f.env }, OCTOBER)
    assert.deepEqual([report.total.removal_loss_usd, report.total.removal_loss_broken_usd, report.total.removal_loss_returned_usd], [0, 0, COST])
    assert.deepEqual(report.days.map((day) => [day.day, day.branch_id, day.removal_loss_usd, day.removal_loss_returned_qty]), [['2026-10-06', 1, 0, 1]])
  })

  process.exitCode = failed ? 1 : 0
})().catch((error) => { console.error(error); process.exitCode = 1 })
