'use strict'
// Owner, 27 Dec 2026: "A customer changes phone or address: Old sales keep what they were made with". A sale keeps the name, phone and address it was made with, after an
// edit of the customer and after a merge. It stays linked to its customer, so it is found by the present name and phone as well as by its own, and a changed number is
// not a wrong link: it does not appear under Conflicts. Whole Worker, full schema, no network (harness/exact-world.cjs).
// Run: node scripts/test-old-sales-keep-contact-details-pure.cjs
const { createExactShop, assert } = require('./harness/exact-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createExactShop()
  const { world } = shop
  const asked = [], proto = Object.getPrototypeOf(world.raw), prepare = proto.prepare
  proto.prepare = function (sql) { if (sql.includes('family(id, phone)') && !sql.startsWith('EXPLAIN')) asked.push(sql); return prepare.call(this, sql) }
  const ok = (answer, at) => { assert.ok(answer.status >= 200 && answer.status < 300, `${at}: ${answer.status} ${answer.text.slice(0, 400)}`); return answer.json }
  const call = async (method, url, body) => ok(await shop.call(method, url, body), `${method} ${url}`)
  const customer = (fields) => call('POST', '/api/customers', fields)
  const sell = async (who, phone, address) => {
    ok(await shop.sell({ items: [{ product: 101, quantity: 1 }], payment: [{ method: 'Cash', amount_usd: 12.5 }], customer: who.id }), 'sale')
    const { id } = world.row('SELECT MAX(id) AS id FROM sales')
    world.raw.prepare('UPDATE sales SET customer_phone=?, customer_address=? WHERE id=?').run(phone, address, id)
    return id
  }
  const saved = (id) => { const row = world.row('SELECT customer_id,customer_name,customer_phone,customer_address FROM sales WHERE id=?', id); return [row.customer_id, row.customer_name, row.customer_phone, row.customer_address] }
  const list = async (text) => { const answer = await call('GET', `/api/sales?search=${encodeURIComponent(text)}`); return answer.items || answer }
  const found = async (text) => (await list(text)).map((row) => row.id).sort((a, b) => a - b)
  const reported = async (text) => (await call('GET', `/api/reports/business-summary/sales?q=${encodeURIComponent(text)}`)).rows.map((row) => row.id).sort((a, b) => a - b)
  const byCustomer = async () => (await call('GET', '/api/reports/grouped?by=customer')).rows.map((row) => [row.label, row.phone, row.tx_count])
  const conflicts = async () => (await call('GET', '/api/customers/link-conflicts')).mismatches.map((row) => [row.customer_id, row.phone_key]).sort()
  const history = (id) => world.rows("SELECT old_value,new_value FROM audit_logs WHERE entity='customer' AND action='update' AND entity_id=? ORDER BY id", String(id)).map((row) => [JSON.parse(row.old_value), JSON.parse(row.new_value)])

  await world.run(async () => {
    const dara = await customer({ name: 'Dara Test', phone: '012 555 777', address: 'Street 5' })
    const old = await sell(dara, '012 555 777', 'Street 5')
    await call('PUT', `/api/customers/${dara.id}`, { name: 'Dara New', phone: '012 999 888', address: 'Street 9', __rename_cascade: 'carry' })
    assert.deepEqual(saved(old), [dara.id, 'Dara Test', '012 555 777', 'Street 5'], 'the old sale keeps the name, phone and address it was made with')
    const [shown] = await list('012 999 888')
    assert.deepEqual([shown.customer_phone, shown.customer_present_phone], ['012 555 777', '012 999 888'], 'the list gives both numbers')
    for (const text of ['012 555 777', '012555777', 'Dara Test', '012 999 888', '012999888', 'Dara New']) {
      assert.deepEqual(await found(text), [old], `Sales finds it by ${text}`)
      assert.deepEqual(await reported(text), [old], `Reports finds it by ${text}`)
    }
    assert.deepEqual([await found('012 666 444'), await reported('012 666 444')], [[], []], 'and by nothing else')
    assert.deepEqual(await conflicts(), [], 'a changed number is not a conflict')
    const now = await sell(dara, '012 999 888', 'Street 9')
    assert.deepEqual([saved(now)[1], await byCustomer()], ['Dara New', [['Dara New', '012 999 888', 2]]], 'a new sale has the new name, and the report keeps one row per customer')
    const [line] = shop.saleItems(old)
    ok(await shop.returnItems(old, [{ item: line.id, quantity: 1 }]), 'return')
    assert.equal(world.row('SELECT customer_name FROM returns WHERE sale_id=?', old).customer_name, 'Dara Test', 'a return has the name of its sale')
    await call('PUT', `/api/customers/${dara.id}`, { name: 'Dara Third', __rename_cascade: 'carry' })
    assert.equal(world.row('SELECT customer_name FROM returns WHERE sale_id=?', old).customer_name, 'Dara Test', 'and keeps it after a rename')
    for (const text of ['Dara Test', 'Dara Third']) {
      assert.equal((await call('GET', `/api/returns?search=${encodeURIComponent(text)}`)).length, 1, `Returns finds it by ${text}`)
      assert.equal((await call('GET', `/api/reports/business-summary/returns?q=${encodeURIComponent(text)}`)).rows.length, 1, `the returns report finds it by ${text}`)
    }
    assert.equal((await call('GET', '/api/returns?search=Nobody')).length, 0)
    const [[before, after]] = history(dara.id)
    assert.deepEqual([before.name, before.phone, after.name, after.phone], ['Dara Test', '012 555 777', 'Dara New', '012 999 888'], 'the history of the customer has both')
  })
  pass('a changed name, phone and address leave the old sales alone; both the old and the present ones find them')

  await world.run(async () => {
    const dara = await customer({ name: 'Dara Test', phone: '012 555 777' })
    world.exec("CREATE TRIGGER no_history BEFORE INSERT ON audit_logs WHEN NEW.entity='customer' BEGIN SELECT RAISE(ABORT,'history failed'); END")
    const answer = await shop.call('PUT', `/api/customers/${dara.id}`, { name: 'Dara Test', phone: '012 999 888' })
    assert.ok(answer.status >= 500, `answer ${answer.status}`)
    assert.equal(world.row('SELECT phone FROM customers WHERE id=?', dara.id).phone, '012 555 777', 'no change without its history row')
  })
  pass('the old number and its history row are saved together or not at all')

  await world.run(async () => {
    const dara = await customer({ name: 'Dara Test', phone: '012 555 777' })
    await sell(dara, '012 333 444', null)
    assert.deepEqual(await conflicts(), [[dara.id, '12333444']], 'a number the customer never had is a conflict')
    await call('PUT', `/api/customers/${dara.id}`, { name: 'Dara Test', phone: '012 999 888' })
    assert.deepEqual(await conflicts(), [[dara.id, '12333444']], 'also after a real change of number')
    const sok = await customer({ name: 'Sok Test', phone: '012 222 111' })
    await call('PUT', `/api/customers/${sok.id}`, { name: 'Sok Test', phone: '012 222 112' })
    await sell(dara, '012 222 111', null)
    assert.deepEqual(await conflicts(), [[dara.id, '12222111'], [dara.id, '12333444']], 'an earlier number of somebody else does not count')
    const all = await call('GET', '/api/customers/link-conflicts')
    assert.equal(all.pagination.mismatches.total, 2, 'the count agrees with the list')

    assert.ok(asked.length >= 2, 'the list and its count read the earlier numbers')
    for (const sql of asked) {
      const reads = world.raw.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/@\w+/g, '50')}`).all().map((row) => row.detail).filter((detail) => /^(SCAN|SEARCH) a\b/.test(detail))
      assert.ok(reads.length >= 2 && reads.every((detail) => detail.includes('(entity=? AND entity_id=?)')), `the history is read by customer only: ${reads}`)
    }
  })
  pass('Conflicts still lists the sales whose number the customer never had')

  await world.run(async () => {
    const keep = await customer({ name: 'Dara Keep', phone: '012 555 777', address: 'Street 5' })
    const gone = await customer({ name: 'Dara Twin', phone: '012 888 111', address: 'Street 9' })
    const [one, two] = [await sell(keep, '012 555 777', 'Street 5'), await sell(gone, '012 888 111', 'Street 9')]
    await call('PUT', `/api/customers/${gone.id}`, { name: 'Dara Twin', phone: '012 999 888' })
    world.raw.prepare("UPDATE customers SET name='Dara Keep' WHERE id=?").run(gone.id)
    const version = (id) => world.row('SELECT updated_at AS v FROM customers WHERE id=?', id).v
    await call('POST', '/api/customers/merge', { keepId: keep.id, mergeIds: [gone.id], client_request_id: 'old-sales-merge-0001',
      expected: [{ id: keep.id, updated_at: version(keep.id) }, { id: gone.id, updated_at: version(gone.id) }], membership_source_id: keep.id })
    assert.equal(world.row('SELECT COUNT(*) AS n FROM customers WHERE id=?', gone.id).n, 0, 'the twin is merged')
    assert.deepEqual(saved(one), [keep.id, 'Dara Keep', '012 555 777', 'Street 5'])
    assert.deepEqual(saved(two), [keep.id, 'Dara Twin', '012 888 111', 'Street 9'], 'the moved sale belongs to the kept customer and keeps its own name, phone and address')
    assert.deepEqual(await conflicts(), [], 'no number the merged customer ever had is a conflict')
    assert.deepEqual([await found('012 555 777'), await found('Dara Twin')], [[one, two], [two]], 'found by the kept phone, and by its own name')
    assert.deepEqual(await byCustomer(), [['Dara Keep', '012 555 777', 2]], 'one customer in the report, under the kept name')
  })
  pass('a merge moves the sales to the kept customer; each keeps its own name, phone and address')

  const changedCustomer = async () => {
    const dara = await customer({ name: 'Dara Test', phone: '012 555 777', address: 'Street 5' })
    const old = await sell(dara, '012 555 777', 'Street 5')
    await call('PUT', `/api/customers/${dara.id}`, { name: 'Dara New', phone: '012 999 888', address: 'Street 9', __rename_cascade: 'carry' })
    return { dara, old, line: shop.saleItems(old)[0] }
  }
  const newest = () => world.row('SELECT MAX(id) AS id FROM sales').id

  await world.run(async () => {
    const { dara, old, line } = await changedCustomer()
    ok(await shop.returnItems(old, [{ item: line.id, quantity: 1 }], { replacements: [{ product: 102, quantity: 2 }], customer_name: 'Dara Test' }), 'exchange')
    assert.notEqual(newest(), old)
    assert.deepEqual(saved(newest()), [dara.id, 'Dara New', '012 999 888', 'Street 9'], 'the sale made today has the details of today')
    assert.deepEqual(saved(old), [dara.id, 'Dara Test', '012 555 777', 'Street 5'], 'the exchanged sale keeps its own')
  })
  await world.run(async () => {
    const { dara, old, line } = await changedCustomer()
    world.raw.prepare('UPDATE sales SET money_precision_version=0 WHERE id=?').run(old)
    await call('POST', '/api/returns', { client_request_id: 'old-exchange-0001', sale_id: old, customer_name: 'Dara Test', reason: 'Exact walk', return_type: 'restock',
      items: [{ sale_item_id: line.id, product_id: 101, quantity: 1, applied_price_usd: 12.5, stock_action: 'restock', branch_id: 1 }],
      replacement_items: [{ product_id: 102, quantity: 1, branch_id: 1, applied_price_usd: Number(world.row('SELECT selling_price_usd AS p FROM products WHERE id=102').p) }] })
    assert.notEqual(newest(), old)
    assert.deepEqual(saved(newest()), [dara.id, 'Dara New', '012 999 888', 'Street 9'], 'also on the road of an older sale')
  })
  pass('an exchange made today takes the present name, phone and address of the customer')

  await world.run(async () => {
    const dara = await customer({ name: 'Dara Test', phone: '012 555 777', address: 'Street 5' })
    ok(await shop.sell({ items: [{ product: 101, quantity: 1 }], status: 'awaiting_payment', customer: dara.id, extra: { customer_name: 'Dara Test', customer_phone: '012 555 777', customer_address: 'Street 5' } }), 'open sale')
    const open = newest()
    await call('PUT', `/api/customers/${dara.id}`, { name: 'Dara Test', phone: '012 999 888', address: 'Street 9' })
    assert.deepEqual(saved(open), [dara.id, 'Dara Test', '012 555 777', 'Street 5'], 'an open sale keeps its details until a person changes them')
    const present = async () => { const [row] = await list('Dara Test'); return [row.customer_present_phone, row.customer_present_address] }
    assert.deepEqual(await present(), ['012 999 888', 'Street 9'], 'the list gives the present phone and, for an open sale, the present address')
    const choose = () => shop.call('POST', '/api/sales/bulk-update', { client_request_id: shop.key('same'), items: [{ id: open, expected_updated_at: shop.saleRow(open).updated_at }], action: { kind: 'customer', source_id: dara.id, target_id: dara.id } })
    assert.equal(ok(await choose(), 'the same customer again').changedCount, 1)
    assert.deepEqual(saved(open), [dara.id, 'Dara Test', '012 999 888', 'Street 9'], 'the same customer chosen again brings the present details')
    const [event] = world.rows("SELECT changes_json FROM sale_record_events WHERE sale_id=? AND kind='customer_changed'", open)
    assert.deepEqual(JSON.parse(event.changes_json), [{ field: 'customer_details', before: { state: 'known_value', value: { phone: 'not_recorded', address: 'not_recorded' } }, after: { state: 'known_value', value: { phone: 'changed', address: 'changed' } } }], 'the records of the sale name what changed, without the number')
    const audited = () => JSON.parse(world.row("SELECT details FROM audit_logs WHERE entity='sale' AND details LIKE '%\"action\":\"customer\"%' ORDER BY id DESC LIMIT 1").details).sales
    const [brief] = audited()
    assert.deepEqual([brief.id, brief.before.phone, brief.before.address, brief.after.phone, brief.after.address], [open, '012 555 777', 'Street 5', '012 999 888', 'Street 9'], 'the history has the old and the new values')
    assert.equal(ok(await choose(), 'once more').changedCount, 0, 'nothing differs any more')
    await call('PUT', `/api/customers/${dara.id}`, { name: 'Dara Test', phone: '', address: '' })
    assert.deepEqual(await present(), ['', ''], 'a removed phone or address is an empty answer, not a missing one')
  })
  await world.run(async () => {
    const { old } = await changedCustomer()
    const [row] = await list('Dara Test')
    assert.deepEqual([row.id, row.customer_present_phone, row.customer_present_address], [old, '012 999 888', null], 'a finished sale does not carry the present address')
    ok(await shop.sell({ items: [{ product: 101, quantity: 1 }], payment: [{ method: 'Cash', amount_usd: 12.5 }] }), 'general sale')
    assert.equal((await call('GET', `/api/sales?id=${newest()}`)).map((sale) => sale.customer_present_phone)[0], null, 'no customer, no present phone')
  })
  pass('an open sale keeps its details, shows the present ones, and takes them when the same customer is chosen again')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
