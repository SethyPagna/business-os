'use strict'
// The same request sent twice at once: the first copy is saved while the second is on its way to the database, and by then a product of the sale was removed, so the
// second write is refused by the product guard. The second copy must be told what was saved, never "refused": a cashier who reads "refused" rings the sale up again.
// Whole Worker, full schema (harness/exact-shop.cjs): the till's checkout, a cancel, a payment, one more product, a changed line.
// Run: node scripts/test-sale-repeat-after-save-pure.cjs
const { createExactShop, assert } = require('./harness/exact-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const SERUM = 101 // 12.50
const CASH = [{ method: 'Cash', amount_usd: 25 }]

;(async () => {
  const shop = await createExactShop()
  const { world } = shop
  const ok = (answer, what) => { assert.ok(answer.status < 300, `${what}: ${answer.status} ${answer.text.slice(0, 300)}`); return answer.json }
  const lastSale = () => world.row('SELECT MAX(id) AS id FROM sales').id
  const lineOf = (id) => shop.saleItems(id)[0].id
  const key = () => shop.key('twice')

  // Sends a request whose write is refused by the product guard, every time it is tried; `first` runs in full just before the first try.
  const sendRefused = async (request, first) => {
    const { db } = world.live()
    const real = db.batch
    let tries = 0, free = false
    db.batch = async function (statements) {
      if (free || !statements.some(({ sql }) => /\b(INSERT INTO|UPDATE) sales\b/.test(sql))) return real.call(db, statements)
      tries += 1
      if (tries === 1 && first) { free = true; await first(); free = false }
      throw new Error('D1_ERROR: product_has_stock: SQLITE_CONSTRAINT')
    }
    try { return await world.send(...request) } finally { db.batch = real; assert.ok(tries >= 1, 'control: the write of the sale was reached') }
  }
  const facts = () => JSON.stringify([
    world.rows('SELECT id,sale_status,total_usd,amount_paid_usd FROM sales ORDER BY id'), world.rows('SELECT sale_id,product_id,quantity FROM sale_items ORDER BY id'),
    world.rows('SELECT product_id,branch_id,quantity FROM branch_stock ORDER BY product_id,branch_id'),
  ])

  const paidSale = async () => { ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: CASH }), 'sell'); return lastSale() }
  const openSale = async () => { ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], status: 'awaiting_payment' }), 'sell, not paid'); return lastSale() }
  const ROADS = {
    'the checkout': { prepare: async () => null, send: (id, k) => shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: CASH, key: k }) },
    'a cancel': { prepare: paidSale, send: (id, k) => shop.cancel(id, { client_request_id: k }) },
    'a payment': { prepare: openSale, send: (id, k) => shop.settle(id, CASH, { key: k }) },
    'one more product': { prepare: openSale, send: (id, k) => shop.addItems(id, [{ product: SERUM, quantity: 1 }], k) },
    'a changed line': { prepare: openSale, send: (id, k) => shop.replaceLine(id, lineOf(id), { product: SERUM, quantity: 1 }, k) },
  }
  const wrong = []
  for (const [name, road] of Object.entries(ROADS)) await world.run(async () => {
    const id = await road.prepare()
    // The request as the page sends it: recorded from a run that is taken back, so both copies are the same bytes.
    world.exec('SAVEPOINT rehearsal')
    const k = key()
    ok(await road.send(id, k), `${name}: control, it can be saved`)
    const { method, url, body } = shop.last
    world.exec('ROLLBACK TO rehearsal'); world.exec('RELEASE rehearsal')
    world.fresh()

    const before = facts()
    const refused = await sendRefused([method, url, body], null)
    assert.equal(refused.status, 409, `${name}: control, a write the guard refuses is refused: ${refused.text.slice(0, 200)}`)
    assert.equal(facts(), before, `${name}: control, and nothing was saved`)

    let first = null, saved = null
    const second = await sendRefused([method, url, body], async () => { first = await world.send(method, url, body); saved = facts() })
    assert.ok(first && first.status < 300, `${name}: control, the first copy is saved: ${first?.status} ${first?.text.slice(0, 200)}`)
    assert.equal(facts(), saved, `${name}: it is saved once`)
    if (second.status >= 300) wrong.push(`${name}: ${second.status} ${second.json?.code}`)
    else pass(`${name}: refused by the product guard after the first copy was saved, answered as saved, saved once`)
  })
  // The look for the saved answer, after a changed line was refused. The handler looks once itself; the last look comes when its refusal is ready (savedMeanwhile).
  // When that last one fails the refusal stands as it was; and a look that answers late still counts.
  const LAST_LOOK = /FROM sale_mutation_receipts WHERE actor_id/, ANY_LOOK = /FROM sale_mutation_receipts\s+WHERE actor_id/
  const withLook = async (which, before, run) => {
    const { db } = world.live()
    const prepare = db.prepare
    let refused = false, looks = 0
    const watched = (statement) => new Proxy(statement, { get: (own, name) => {
      const value = own[name]
      if (typeof value !== 'function') return value
      if (name === 'bind') return (...values) => watched(value.apply(own, values))
      return async (...values) => { if (refused) { looks += 1; await before() } return value.apply(own, values) }
    } })
    db.prepare = function (sql) { const statement = prepare.call(this, sql); return which.test(sql) ? watched(statement) : statement }
    try { return await run(() => { refused = true }) } finally { db.prepare = prepare; assert.ok(looks >= 1, 'control: the look was made') }
  }
  await world.run(async () => {
    const id = await openSale(), k = key()
    world.exec('SAVEPOINT rehearsal')
    ok(await shop.replaceLine(id, lineOf(id), { product: SERUM, quantity: 1 }, k), 'control, it can be saved')
    const { method, url, body } = shop.last
    world.exec('ROLLBACK TO rehearsal'); world.exec('RELEASE rehearsal')
    world.fresh()
    const failing = await withLook(LAST_LOOK, () => { throw new Error('D1_ERROR: Network connection lost.') }, (from) => sendRefused([method, url, body], async () => from()))
    assert.deepEqual([failing.status, failing.json?.code], [409, 'product_has_stock'], `a look that fails: ${failing.text.slice(0, 200)}`)
    pass('a look that fails leaves the refusal as it was, never an error 500')

    let first = null
    const late = await withLook(ANY_LOOK, () => new Promise((done) => setTimeout(done, 150)), (from) => sendRefused([method, url, body], async () => { first = await world.send(method, url, body); from() }))
    assert.ok(first && first.status < 300, 'control, the first copy is saved')
    assert.ok(late.status < 300, `a look that answers late: ${late.status} ${late.text.slice(0, 200)}`)
    pass('a look that answers late still tells the second copy it was saved')
  })
  world.dispose()
  assert.deepEqual(wrong, [], 'the second copy of a saved request is told it was saved')
  console.log(`${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
