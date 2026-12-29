'use strict'
// Goods a customer brings back broken cost the shop once. Their cost stays in the sale's cost of goods, so profit carries it; throwing the goods away, inside the
// return or later from the held row, is no second cost. The units and their value are shown beside the losses, never in the sum.
// Only while the sale counts: with a cancelled sale, or no sale at all, profit carries nothing, and throwing the goods away is a loss like any other.
// Every migration on a real SQLite, the real plans of the return's and the disposal's rows, the real report function; all names are invented.
// Run (from cloudflare/): node scripts/test-returned-goods-counted-once-pure.cjs
const assert = require('node:assert/strict')
const { isDeepStrictEqual } = require('node:util')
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
function sold({ status = 'completed', value = PRICE } = {}) {
  const f = w.world()
  f.raw.exec('PRAGMA foreign_keys=OFF')
  w.seed(f, `INSERT INTO sales(id,receipt_number,sale_status,branch_id,total_usd,subtotal_usd,amount_paid_usd,exchange_rate,created_at)
      VALUES(500,'R500','${status}',1,${value},${value},${status === 'awaiting_payment' ? 0 : value},4100,'2026-10-05 03:00:00');
    INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,branch_id,batch_id) VALUES(600,500,1,'Serum',1,${PRICE},${PRICE},${COST},1,10);`)
  return f
}
function returned(f, { action, refund, sale = 500, cost = COST }) {
  w.seed(f, `INSERT INTO returns(id,return_number,sale_id,status,return_scope,return_type,total_refund_usd,refund_currency,exchange_rate,branch_id,created_at)
      VALUES(700,'RT700',${sale},'completed','customer','manual',${refund},'USD',4100,1,'2026-10-06 03:00:00');
    INSERT INTO return_items(id,return_id,sale_item_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,stock_action,return_to_stock,branch_id)
      VALUES(800,700,${sale === 'NULL' ? 'NULL' : 600},1,'Serum',1,${refund},${refund},${cost},'${action}',${action === 'restock' ? 1 : 0},1);`)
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
    unvaluedUnits: t.removal_loss_unvalued_qty, returned: [t.removal_loss_returned_qty, t.removal_loss_returned_usd], unvalued: [t.removal_loss_unvalued_rows, t.removal_loss_returned_unvalued_rows] }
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

/*
 * One removed unit, one place. With a known cost it stands either in profit (as the cost of its sale) or in the losses; without one it is a unit "without a cost" in the note.
 *   cost   'line' the sale line has one (4), 'date' only the received date has one (5), 'none' nobody recorded one
 *   sale   a price, $0 beside a paid line, or a sale of $0 (profit leaves such a sale out, with its cost); two discounts that make up the whole price (8.10 - 2.70 - 5.40:
 *          profit keeps that sale, with its cost); or a price, and the return names the product but not its sale line
 *   back   'broken' and thrown away (in the return or later), or 'whole': back on the shelf, which takes the cost out of profit again, and removed from there
 */
const PLACES = [
  ['line', 'a price', 'broken', 'profit'],
  ['line', '$0 beside a paid line', 'broken', 'profit'],
  ['line', 'a sale of $0', 'broken', 'losses'],
  ['date', 'a price', 'broken', 'losses'],
  ['date', '$0 beside a paid line', 'broken', 'losses'],
  ['date', 'a sale of $0', 'broken', 'losses'],
  ['none', 'a price', 'broken', 'without a cost'],
  ['none', '$0 beside a paid line', 'broken', 'without a cost'],
  ['none', 'a sale of $0', 'broken', 'without a cost'],
  ['line', 'a price', 'whole', 'losses'],
  ['line', '$0 beside a paid line', 'whole', 'losses'],
  ['line', 'a sale of $0', 'whole', 'losses'],
  ['date', 'a price', 'whole', 'losses'],
  ['date', '$0 beside a paid line', 'whole', 'losses'],
  ['date', 'a sale of $0', 'whole', 'losses'],
  ['none', 'a price', 'whole', 'without a cost'],
  ['none', '$0 beside a paid line', 'whole', 'without a cost'],
  ['none', 'a sale of $0', 'whole', 'without a cost'],
  ['line', 'free by two discounts', 'broken', 'profit'],
  ['date', 'free by two discounts', 'broken', 'losses'],
  ['none', 'free by two discounts', 'broken', 'without a cost'],
  ['line', 'free by two discounts', 'whole', 'losses'],
  ['line', 'no sale line named', 'broken', 'profit'],
  ['date', 'no sale line named', 'broken', 'losses'],
  ['none', 'no sale line named', 'broken', 'without a cost'],
  ['line', 'no sale line named', 'whole', 'losses'],
]
const PRICED = ['a price', 'free by two discounts', 'no sale line named']

;(async () => {
  for (const [paid, status] of [['a paid sale', 'completed'], ['a Not Paid sale', 'awaiting_payment']]) {
    for (const [refundName, refund] of [['full refund', PRICE], ['part refund', 6], ['no refund', 0]]) {
      await check(`${paid}, ${refundName}: the cost counts once in each of the four cases`, async () => {
        for (const [name, { action, cost, returned: units, run }] of Object.entries(CASES)) {
          const f = sold({ status })
          returned(f, { action, refund })
          await run?.(f)
          const profit = PRICE - refund - cost
          assert.deepEqual(await figures(f), { revenue: PRICE - refund, cost, profit, loss: 0, lossUnits: 0, after: profit, unvaluedUnits: 0, returned: units, unvalued: [0, 0] }, name)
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

  await check('every removed unit is counted in exactly one place', async () => {
    const wrong = []
    for (const [cost, sale, back, place] of PLACES) {
      const unit = { line: COST, date: 5, none: null }[cost]
      for (const throwAway of back === 'broken' ? ['in the return', 'later'] : ['from the shelf']) {
        const f = sold({ value: sale === 'a sale of $0' ? 0 : PRICE })
        // The unit's received date, its sale line, and beside it an unrelated sale (price 20, cost 3): a cost that is wrongly taken off cannot hide in a figure that stops at zero.
        w.seed(f, `UPDATE product_batches SET unit_cost_usd=${unit ?? 'NULL'} WHERE id=10;
          UPDATE sale_items SET cost_price_usd=${cost === 'line' ? COST : 'NULL'}${PRICED.includes(sale) ? '' : ',applied_price_usd=0,total_usd=0'} WHERE id=600;
          ${sale === 'free by two discounts' ? 'UPDATE sales SET subtotal_usd=8.1,discount_usd=2.7,membership_discount_usd=5.4,total_usd=0,amount_paid_usd=0 WHERE id=500; UPDATE sale_items SET applied_price_usd=8.1,total_usd=8.1 WHERE id=600;' : ''}
          ${sale === '$0 beside a paid line' ? `INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,branch_id,batch_id) VALUES(601,500,1,'Serum',1,${PRICE},${PRICE},0,1,11);` : ''}
          INSERT INTO sales(id,receipt_number,sale_status,branch_id,total_usd,subtotal_usd,amount_paid_usd,exchange_rate,created_at) VALUES(501,'R501','completed',1,20,20,20,4100,'2026-10-05 04:00:00');
          INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,branch_id,batch_id) VALUES(602,501,1,'Serum',1,20,20,3,1,11);`)
        const lineCost = cost === 'line' ? COST : null
        returned(f, { action: back === 'broken' ? 'damaged' : 'restock', refund: 0, cost: lineCost })
        if (sale === 'no sale line named') w.seed(f, 'UPDATE return_items SET sale_item_id=NULL WHERE id=800')
        if (throwAway === 'from the shelf') {
          const answer = await w.call(f, 'POST', '/api/inventory/adjust', { productId: 1, branchId: 1, type: 'remove', quantity: 1, batchId: 10, stock_reason: 'Broken', reason: 'fell', client_request_id: 'shelf-0001' })
          assert.equal(answer.status, 200, JSON.stringify(answer.body))
        } else {
          await write(f, line(throwAway === 'later' ? 'keep' : 'remove', { unitCostUsd: lineCost }))
          if (throwAway === 'later') await dispose(f, 1)
        }
        const now = await figures(f)
        const counted = { profit: now.cost - 3, losses: now.loss, lossUnits: now.lossUnits, unitsWithoutCost: now.unvaluedUnits, withoutCost: now.unvalued, beside: now.returned }
        const right = { profit: place === 'profit' ? unit : 0, losses: place === 'losses' ? unit : 0, lossUnits: place === 'profit' ? 0 : 1, unitsWithoutCost: place === 'without a cost' ? 1 : 0,
          withoutCost: [place === 'without a cost' ? 1 : 0, 0], beside: place === 'profit' ? [1, unit] : [0, 0] }
        if (!isDeepStrictEqual(counted, right)) wrong.push(`${cost}, ${sale}, ${back}, thrown away ${throwAway}: ${place}, but ${JSON.stringify(counted)}`)
      }
    }
    assert.deepEqual(wrong, [])
  })

  // 3 units of the first received date have no cost, 7 of the second cost 5 each.
  const removeAll = { productId: 1, branchId: 1, quantity: 10, reason: 'gone', client_request_id: 'all-dates-0001' }
  for (const [name, run] of Object.entries({
    'removed without naming a date': (f) => w.call(f, 'POST', '/api/inventory/adjust', { ...removeAll, type: 'remove', stock_reason: 'Missing' }),
    'set to 0': (f) => w.call(f, 'POST', '/api/inventory/adjust', { ...removeAll, type: 'set', quantity: 0, stock_reason: 'Broken' }),
    'set aside and thrown away later': async (f) => {
      const aside = await w.call(f, 'POST', '/api/inventory/adjust', { ...removeAll, type: 'remove', conditionTag: 'broken' })
      assert.equal(aside.status, 200, JSON.stringify(aside.body))
      return w.call(f, 'POST', '/api/inventory/tagged-lots/dispose', { productId: 1, branchId: 1, quantity: 10, conditionTag: 'broken', reason: 'thrown away', client_request_id: 'all-dates-0002' })
    },
  })) {
    await check(`units of several received dates, ${name}: the known cost is a loss, the other units are without a cost`, async () => {
      const f = w.world()
      w.seed(f, 'UPDATE product_batches SET unit_cost_usd=NULL WHERE id=10')
      const answer = await run(f)
      assert.equal(answer.status, 200, JSON.stringify(answer.body))
      const now = await figures(f)
      assert.deepEqual([now.loss, now.lossUnits, now.unvaluedUnits], [35, 10, 3])
    })
  }

  await check('two lines of one product in one return, one with a cost and one without: each unit goes to its own place', async () => {
    const f = sold()
    w.seed(f, `UPDATE product_batches SET unit_cost_usd=5 WHERE id=10;
      INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,branch_id,batch_id) VALUES(601,500,1,'Serum',1,0,0,NULL,1,10);`)
    returned(f, { action: 'damaged', refund: 0 })
    w.seed(f, `INSERT INTO return_items(id,return_id,sale_item_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,stock_action,return_to_stock,branch_id) VALUES(801,700,601,1,'Serum',1,0,0,NULL,'damaged',0,1);`)
    await write(f, [...line('remove'), ...line('remove', { unitCostUsd: null })])
    const now = await figures(f)
    assert.deepEqual([now.cost, now.loss, now.returned], [COST, 5, [1, COST]])
  })

  await check('no sale line named and the product stands on two lines of the sale: one line decides, the one with the same cost, and the unit counts once', async () => {
    // second line's cost, the return line's cost -> cost in profit, losses, beside
    for (const [second, came, right] of [
      [0, COST, [COST, 0, [1, COST]]], // one paid, one given away: both costs are in profit
      [6, 6, [COST + 6, 0, [1, 6]]],
      [6, COST, [COST + 6, 0, [1, COST]]],
      ['NULL', COST, [COST, 0, [1, COST]]],
      ['NULL', null, [COST, 5, [0, 0]]], // the unit without a cost on its line: a loss at the cost of its received date
    ]) {
      const f = sold()
      w.seed(f, `UPDATE product_batches SET unit_cost_usd=5 WHERE id=10;
        INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd,total_usd,cost_price_usd,branch_id,batch_id) VALUES(601,500,1,'Serum',1,0,0,${second},1,10);`)
      returned(f, { action: 'damaged', refund: 0, cost: came })
      w.seed(f, 'UPDATE return_items SET sale_item_id=NULL WHERE id=800')
      await write(f, line('remove', { unitCostUsd: came }))
      const now = await figures(f)
      assert.deepEqual([now.cost, now.loss, now.returned], right, `second line ${second}, came back with ${came}`)
    }
  })

  await check('an old return line that spells its action in another way is read as profit reads it', async () => {
    const f = sold()
    returned(f, { action: 'Damaged ', refund: 0 })
    await write(f, line('remove'))
    const now = await figures(f)
    assert.deepEqual([now.cost, now.loss, now.returned], [COST, 0, [1, COST]])
  })

  await check('a cost typed in at the return is not in profit: the sale line has none', async () => {
    const f = sold()
    w.seed(f, 'UPDATE sale_items SET cost_price_usd=NULL WHERE id=600')
    returned(f, { action: 'damaged', refund: 0 })
    await write(f, line('remove'))
    const now = await figures(f)
    assert.deepEqual([now.cost, now.loss, now.returned], [0, COST, [0, 0]])
  })

  await check('the sale a cost is looked for in is one that profit counts: the same two rules as in salesAnalytics.ts', () => {
    const { REMOVAL_LOSS_SELECT } = w.load('lib/removalLosses.ts'), { valuedSaleExpr, recognizedExpr } = w.load('lib/salesAnalytics.ts')
    assert.ok(REMOVAL_LOSS_SELECT.includes(`${recognizedExpr('sl.')} AND ${valuedSaleExpr('sl.')}`))
  })

  await check('a return and a stock movement can have the same number: taking the movement back leaves the loss of the return alone', async () => {
    const f = sold()
    returned(f, { action: 'damaged', refund: 0, sale: 'NULL' })
    await write(f, line('remove'))
    const loss = (await figures(f)).loss
    assert.equal(loss, COST)
    w.seed(f, `INSERT INTO inventory_movements(id,product_id,product_name,branch_id,movement_type,quantity,unit_cost_usd,total_cost_usd,reason,reference_id) VALUES
      (700,1,'Serum',1,'add',5,3,15,'received',NULL),(701,1,'Serum',1,'remove',5,3,15,'taken back','revert:700')`)
    assert.equal((await figures(f)).loss, loss, 'movement 700 was taken back, return 700 was not')
    const own = f.raw.prepare("SELECT id FROM inventory_movements WHERE movement_type='write_off'").get().id
    w.seed(f, `INSERT INTO inventory_movements(id,product_id,product_name,branch_id,movement_type,quantity,unit_cost_usd,total_cost_usd,reason,reference_id) VALUES(702,1,'Serum',1,'damage_in',1,4,4,'return taken back','revert:${own}')`)
    assert.equal((await figures(f)).loss, 0, 'the return itself was taken back')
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
