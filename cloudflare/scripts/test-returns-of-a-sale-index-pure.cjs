'use strict'
// What asks for the returns of given sales finds them by the sale. The index on the scope names every customer return of the shop, so a read that takes it grows
// with the shop's history. Every text the real routes send is explained on the full schema (harness/exact-world.cjs).
// Run: node scripts/test-returns-of-a-sale-index-pure.cjs
const { createDamagedLineShop, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const texts = new Set()
  const { db } = world.live()
  const original = db.prepare
  db.prepare = function (sql) { if (/\breturns\b/i.test(sql) && /return_scope/.test(sql) && /\bsale_id\s*(?:=|IN\b)/i.test(sql)) texts.add(sql); return original.call(this, sql) }
  const sell = async () => shop.ok(await shop.sell({ items: [{ product: 103, quantity: 12 }], payment: [{ method: 'ABA', amount_usd: 100 }] }), 'sell').id
  const sale = await sell()
  const item = shop.saleItems(sale)[0].id
  const id = shop.ok(await shop.returnItems(sale, [{ item, quantity: 2 }]), 'return').id
  shop.ok(await shop.returnItems(sale, [{ item, quantity: 1 }], { replacements: [{ product: 101, quantity: 1 }] }), 'exchange')
  shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel the return')
  shop.ok(await shop.returnStatus(id, 'cancelled', 'completed'), 'restore it')
  shop.ok(await shop.cancel(sale), 'cancel the sale')
  shop.ok(await shop.bringBack(sale), 'bring it back')
  const other = await sell()
  shop.ok(await shop.groupStatus(other, 'cancelled'), 'group cancel')
  shop.ok(await shop.step(shop.lastHistory().id, 'undo'), 'undo')
  for (const url of [`/api/sales/${sale}/records`, '/api/sales?page=1', `/api/returns/${id}`]) shop.ok(await shop.call('GET', url), url)
  db.prepare = original

  const wide = []
  for (const sql of texts) {
    const steps = world.rows(`EXPLAIN QUERY PLAN ${sql}`, ...Array(new Set(sql.match(/\?\d+|\?|@\w+/g) || []).size).fill('[]')).map((row) => row.detail)
    if (steps.some((step) => /idx_returns_scope_created/.test(step))) wide.push(`${sql.replace(/\s+/g, ' ').trim().slice(0, 160)} :: ${steps.join(' | ')}`)
  }
  assert.ok(texts.size >= 8, `the routes ask for the returns of a sale (${texts.size} texts)`)
  assert.deepEqual(wide, [], 'found by the sale, not among every customer return of the shop')
  console.log(`PASS ${texts.size} reads of a sale's returns: each finds them by the sale (branch ${SHOP})`)
  world.dispose()
})().catch((error) => { console.error(error); process.exit(1) })
