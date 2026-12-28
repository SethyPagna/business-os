'use strict'
// The exact shop (harness/exact-shop.cjs: the whole Worker on the full schema) with torn units on the shelf, and the figures that must hold for them.
// A line sold from damaged stock (sale_items.damaged_lot_id) belongs to a held lot; the shelf (branch stock, received dates) never moves for it.
const assert = require('node:assert/strict')
const { createExactShop, SHOP, STORE, PRODUCTS } = require('./exact-shop.cjs')

const CREAM = 105
const SERUM = 101
const TORN = 501
const NO_QUOTE = { gross_usd: 0, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 0, total_khr: 0 }

async function createDamagedLineShop(options = {}) {
  const shop = await createExactShop(options)
  const { world } = shop

  /** 5 torn Night Creams at the shop (their own cost 7.5), received with lot 1051. */
  shop.tear = (units = 5) => world.stockWrite(() => world.exec(`INSERT INTO damaged_stock_lots(id,product_id,product_name,branch_id,batch_id,quantity,quantity_remaining,reason,condition_tag,source,unit_cost_usd)
    VALUES(${TORN},${CREAM},'Night Cream',${SHOP},1051,${units},${units},'torn box','opened','remove',7.5)`))
  shop.saleOf = (items, { payment = [{ method: 'ABA', amount_usd: 500 }], key = shop.key('sale'), extra = {}, ...rest } = {}) => shop.sell({ ...rest, items: [], payment, key,
    extra: { ...extra, items: items.map((item, index) => ({ product_id: item.product, quantity: item.quantity, branch_id: SHOP, ...(item.torn ? { damaged_lot_id: TORN } : {}), client_line_key: `${key}-l${index + 1}`, pricing_source: 'selling', pricing_quote: { ...NO_QUOTE } })) } })
  shop.groupStatus = (ids, target, extra = {}, key = shop.key('group')) => shop.call('POST', '/api/sales/bulk-status', { client_request_id: key, target_status: target, ...(target === 'cancelled' ? { cancel_reason: 'mistake' } : {}), ...extra,
    items: [].concat(ids).map((id) => { const row = shop.saleRow(id); return { id, expected_status: row.sale_status, expected_updated_at: row.updated_at } }) })
  shop.torn = () => { const row = world.row('SELECT quantity,quantity_remaining FROM damaged_stock_lots WHERE id=?', TORN); return row ? [row.quantity, row.quantity_remaining] : null }
  shop.damagedLots = () => world.rows('SELECT id,product_id,branch_id,batch_id,return_id,quantity,quantity_remaining,reason,condition_tag,source,unit_cost_usd FROM damaged_stock_lots ORDER BY id').map((row) => ({ ...row }))
  /** Every stock figure of the shop. Two ways to the same end give the same value here. */
  shop.shelf = () => ({
    branch: world.rows('SELECT product_id,branch_id,quantity FROM branch_stock ORDER BY product_id,branch_id').map((r) => `${r.product_id}@${r.branch_id}=${r.quantity}`).join(' '),
    dates: world.rows('SELECT batch_id,branch_id,quantity FROM branch_batch_stock WHERE quantity<>0 ORDER BY batch_id,branch_id').map((r) => `${r.batch_id}@${r.branch_id}=${r.quantity}`).join(' '),
    totals: world.rows('SELECT id,stock_quantity FROM products ORDER BY id').map((r) => `${r.id}=${r.stock_quantity}`).join(' '),
    damaged: shop.damagedLots(),
  })
  shop.movementMark = () => Number(world.row('SELECT COALESCE(MAX(id),0) AS id FROM inventory_movements').id)
  shop.movementsSince = (mark) => world.rows('SELECT movement_type,product_id,branch_id,batch_id,quantity,unit_cost_usd,total_cost_usd,reference_id FROM inventory_movements WHERE id>? ORDER BY id', mark).map((row) => ({ ...row }))
  /** What must be true after any action: branch stock is the sum of its received dates, a product's total the sum of its branches, and a held lot holds what live sales did not take. */
  shop.checkFigures = (at) => {
    for (const row of world.rows(`SELECT bs.product_id AS p,bs.branch_id AS b,bs.quantity AS stock,COALESCE((SELECT SUM(x.quantity) FROM branch_batch_stock x JOIN product_batches pb ON pb.id=x.batch_id
      WHERE pb.variant_product_id=bs.product_id AND x.branch_id=bs.branch_id),0) AS dated FROM branch_stock bs`)) assert.equal(row.stock, row.dated, `${at}: product ${row.p} at branch ${row.b}: stock equals its received dates`)
    for (const row of world.rows('SELECT p.id,p.stock_quantity AS total,(SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=p.id) AS branches FROM products p')) assert.equal(row.total, row.branches, `${at}: product ${row.id}: total equals its branches`)
    // Out of the lot: what live sales hold, less what a return put back into it; of a cancelled sale only what a return took elsewhere.
    const returned = (back) => `COALESCE((SELECT SUM(ri.quantity) FROM return_items ri JOIN returns r ON r.id=ri.return_id
        WHERE ri.sale_item_id=si.id AND COALESCE(r.status,'completed')<>'cancelled' AND (ri.stock_action='restock' AND ri.return_to_stock=0)=${back}),0)`
    const held = world.row(`SELECT dl.quantity-dl.quantity_remaining AS out,COALESCE((SELECT SUM(CASE WHEN s.sale_status='cancelled' THEN ${returned(0)} ELSE si.quantity-${returned(1)} END)
      FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE si.damaged_lot_id=dl.id),0) AS sold FROM damaged_stock_lots dl WHERE dl.id=?`, TORN)
    if (held) assert.equal(held.out, held.sold, `${at}: the torn units that are out are the ones live sales hold`)
    const wrongLine = world.row(`SELECT si.id FROM sale_items si JOIN sale_item_batch_allocations a ON a.sale_item_id=si.id WHERE si.damaged_lot_id IS NOT NULL LIMIT 1`)
    assert.equal(wrongLine, undefined, `${at}: a line sold from damaged stock names no received date of the shelf`)
  }
  /** Every row of the database but the session heartbeat: a refused request leaves all of it alone. */
  shop.everything = () => {
    const tables = world.rows("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").map((row) => row.name).filter((name) => !['user_sessions'].includes(name))
    return Object.fromEntries(tables.map((name) => [name, JSON.stringify(world.rows(`SELECT * FROM "${name}"`))]))
  }
  shop.assertUntouched = (before, at) => {
    const after = shop.everything()
    for (const name of Object.keys(before)) assert.equal(after[name], before[name], `${at}: table ${name} is untouched`)
  }
  shop.ok = (answer, at) => { assert.ok(answer.status >= 200 && answer.status < 300, `${at}: ${answer.status} ${JSON.stringify(answer.json ?? answer.text).slice(0, 400)}`); return answer.json }
  shop.refused = (answer, code, at) => { assert.equal(answer.status, 409, `${at}: ${answer.status} ${JSON.stringify(answer.json ?? answer.text).slice(0, 400)}`); assert.equal(answer.json.code, code, at); assert.ok(answer.json.error, `${at}: a sentence`) }
  return shop
}

module.exports = { createDamagedLineShop, CREAM, SERUM, TORN, SHOP, STORE, PRODUCTS, assert }
