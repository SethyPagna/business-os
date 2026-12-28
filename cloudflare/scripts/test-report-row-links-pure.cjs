'use strict'
// A report row leads to the records it names: the sale of a return and of a courier expense, and the customer of a sale by id, because a sale keeps the
// name it was made with. A row without a customer's name carries no customer id. Whole Worker, full schema, no network (harness/exact-world.cjs).
// Run: node scripts/test-report-row-links-pure.cjs
const { createExactShop, assert } = require('./harness/exact-shop.cjs')

;(async () => {
  const shop = await createExactShop()
  const { world } = shop
  const ok = (answer, at) => { assert.ok(answer.status >= 200 && answer.status < 300, `${at}: ${answer.status} ${answer.text.slice(0, 400)}`); return answer.json }
  const call = async (method, url, body) => ok(await shop.call(method, url, body), `${method} ${url}`)
  const sell = async (customer) => {
    ok(await shop.sell({ items: [{ product: 101, quantity: 1 }], payment: [{ method: 'Cash', amount_usd: 12.5 }], ...(customer ? { customer } : {}) }), 'sale')
    return world.row('SELECT MAX(id) AS id FROM sales').id
  }
  const report = async (kind, query = '') => (await call('GET', `/api/reports/business-summary/${kind}?x=1${query}`)).rows
  const byId = (rows, id) => rows.find((row) => Number(row.id) === Number(id))

  await world.run(async () => {
    const dara = await call('POST', '/api/customers', { name: 'Dara Test', phone: '012 555 777' })
    const walkIn = await call('POST', '/api/customers', { name: 'Walk In', phone: '012 555 778' })
    const named = await sell(dara.id), general = await sell(null), anonymous = await sell(walkIn.id), typed = await sell(null)
    world.raw.prepare('UPDATE customers SET is_anonymous = 1 WHERE id = ?').run(walkIn.id)
    world.raw.prepare("UPDATE sales SET customer_name = 'Only A Name', customer_id = NULL WHERE id = ?").run(typed)
    await call('PUT', `/api/customers/${dara.id}`, { name: 'Dara New', phone: '012 555 777', __rename_cascade: 'carry' })
    const [line] = shop.saleItems(named)
    ok(await shop.returnItems(named, [{ item: line.id, quantity: 1 }]), 'return')
    world.raw.prepare("INSERT INTO fees (fee_type, label, amount_usd, amount_khr, fee_date, created_at, sale_id) SELECT 'delivery', 'Courier', 1, 0, date(created_at, '+7 hours'), created_at, id FROM sales WHERE id = ?").run(named)

    for (const [name, query] of [['the page', ''], ['the export', '&intent=export']]) {
      const sales = await report('sales', query)
      assert.deepEqual([byId(sales, named).customer, byId(sales, named).customer_id], ['Dara Test', dara.id], `${name}: the old name, and the record behind it`)
      for (const id of [general, anonymous]) assert.deepEqual([byId(sales, id).customer, byId(sales, id).customer_id], ['', null], `${name}: no name, no id`)
      assert.deepEqual([byId(sales, typed).customer, byId(sales, typed).customer_id], ['Only A Name', null], `${name}: a name of no record`)
      assert.deepEqual((await report('returns', query)).map((row) => row.sale_id), [named], name)
      assert.deepEqual((await report('expenses', query)).filter((row) => row.label === 'Courier').map((row) => row.linked_sale_id), [named], name)
    }
  })
  console.log('PASS the sale of a return and of an expense, and the customer of a sale, are in the rows of the page and of the export')
})().catch((error) => { console.error(`FAIL ${error.stack}`); process.exit(1) })
