// The expiry alerts on a real local Worker: an expiry typed on Add stock reaches the bell, the Dashboard card and its full list, and leaves them when the date is corrected.
// The alert statement on the read-budget catalogue (36,870 received dates, all with an expiry; 3,978 hold stock) stays under its pinned rows.
//
// Run: node scripts/test-expiry-alerts-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { bootWorld } = require('./read-budget/world.cjs')

const MAX_ROWS = 20000

async function main() {
  const world = await bootWorld({ tier: 'paid' })
  const today = world.ctx.anchorDate
  const day = (offset) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86400e3).toISOString().slice(0, 10)
  try {
    const ask = async (url) => { const r = await world.send('GET', url); assert.equal(r.status, 200, `${url} ${r.text.slice(0, 200)}`); return r }
    const bell = async () => (await ask('/api/notifications/summary?fresh=1')).json.sections.find((section) => section.id === 'expiry')
    const board = async () => (await ask(`/api/dashboard?startDate=${today}&endDate=${today}&v=${Math.random()}`)).json
    const count = (json) => Number(json.expiring_count ?? json.summary?.expiring_count)
    const rows = (json) => json.expiring_products ?? json.summary?.expiring_products

    // A product with stock whose received dates and own date are far away.
    const [{ id, name }] = await world.all(`SELECT p.id, p.name FROM products p WHERE p.is_active = 1 AND p.expiry_date IS NULL AND p.stock_quantity > 0
      AND NOT EXISTS (SELECT 1 FROM product_batches pb JOIN branch_batch_stock s ON s.batch_id = pb.id WHERE pb.variant_product_id = p.id AND s.quantity > 0 AND date(pb.expiry_date) <= '${day(40)}') ORDER BY p.id LIMIT 1`)
    const bellBefore = (await bell())?.count ?? 0, boardBefore = count(await board())
    assert.equal(bellBefore, boardBefore, 'the bell and the Dashboard count the same products (every product has the usual 30 days)')

    const added = await world.send('POST', '/api/inventory/adjust', { productId: id, branchId: 1, quantity: 2, type: 'add', reason: 'Stock in', unitCostUsd: 2, supplierName: 'Test supplier', receivedDate: day(-400), expiryDate: day(-3), client_request_id: 'expiry-alert-1' })
    assert.ok(added.status < 300, `add stock ${added.status} ${added.text.slice(0, 300)}`)
    const [saved] = await world.all('SELECT p.expiry_date AS own, pb.id AS batch, pb.expiry_date AS lot FROM products p JOIN product_batches pb ON pb.variant_product_id = p.id WHERE p.id = ? AND pb.expiry_date = ?', id, day(-3))
    assert.deepEqual([saved?.own, saved?.lot], [null, day(-3)], 'the date is on the received date and nowhere on the product')

    const measured = await ask('/api/notifications/summary?fresh=1'), statement = (await world.last()).stmts.find((entry) => /WITH own_dates\(id, day, shown\)/.test(entry.raw))
    const section = measured.json.sections.find((entry) => entry.id === 'expiry'), dashboard = await board(), full = (await ask('/api/dashboard/insight-list?insight=expiring_products')).json
    assert.equal(section.count, bellBefore + 1)
    assert.equal(count(dashboard), boardBefore + 1)
    const item = section.items.find((entry) => entry.id === `expiry-${id}`)
    assert.deepEqual([item?.label, item?.kind, item?.metaParams?.days], [name, 'product_expired', 3])
    for (const list of [rows(dashboard), full.items]) assert.deepEqual(list.filter((row) => row.id === id).map((row) => [row.expiry_date, row.days_until_expiry]), [[day(-3), -3]])
    console.log(`ok  the expiry typed on Add stock is in the bell, the Dashboard card and its list (${section.count} products)`)

    const read = Number(statement?.rr)
    console.log(`    the alert statement read ${read} rows; the whole bell ${measured.rr}`)
    assert.ok(read > 0 && read <= MAX_ROWS, `${read} rows for the alerts`)

    const fixed = await world.send('PATCH', `/api/batches/${saved.batch}`, { expiry_date: day(400) })
    assert.ok(fixed.status < 300, `correct the date ${fixed.status} ${fixed.text.slice(0, 300)}`)
    assert.equal((await bell())?.count ?? 0, bellBefore, 'a corrected date leaves the bell')
    assert.equal(count(await board()), boardBefore, 'and the Dashboard')
    console.log('ok  a corrected date leaves both')
    console.log('PASS test-expiry-alerts-native')
  } finally { await world.dispose() }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
