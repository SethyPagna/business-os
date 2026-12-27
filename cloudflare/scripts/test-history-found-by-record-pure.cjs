'use strict'
// The Records window of one contact, product or received date asks for the history of that one record (entity + id). A row whose id was handed over as a number must be
// found there like one whose id was text; a number bound into the text column can be stored as "703.0". Whole Worker, full schema, no network (harness/exact-world.cjs).
// Run: node scripts/test-history-found-by-record-pure.cjs
const { createExactShop, assert } = require('./harness/exact-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createExactShop()
  const { world } = shop
  const call = async (method, url, body) => {
    const answer = await shop.call(method, url, body)
    assert.ok(answer.status >= 200 && answer.status < 300, `${method} ${url}: ${answer.status} ${answer.text.slice(0, 300)}`)
    return answer.json
  }
  const records = async (entity, id) => (await call('GET', `/api/system/audit-logs?entity=${entity}&entityId=${id}&page=1&pageSize=100`)).items.map((row) => row.action)

  await world.run(async () => {
    for (const [entity, path] of [['customer', '/api/customers'], ['supplier', '/api/suppliers'], ['delivery_contact', '/api/delivery-contacts']]) {
      const made = await call('POST', path, { name: `New ${entity}`, phone: '012 555 777' })
      assert.deepEqual(await records(entity, made.id), ['create'], `${entity}: its creation is in its own records`)
      assert.equal(world.row('SELECT entity_id FROM audit_logs WHERE entity=? AND action=?', entity, 'create').entity_id, String(made.id), `${entity}: the id is stored as its digits`)
      await call('PUT', `${path}/${made.id}`, { name: `New ${entity}`, notes: 'Calls at noon' })
      assert.deepEqual(await records(entity, made.id), ['update', 'create'], `${entity}: with the later edit, newest first`)
    }
  })
  pass('a contact shows its creation and its edits in its own records')

  // Rows from before, whose id was stored with a decimal point: still this record's history, and nobody else's.
  await world.run(async () => {
    const add = (entityId, recordId, action) => world.raw.prepare("INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,table_name,record_id) VALUES(1,'admin',?,'product',?,'product',?)").run(action, entityId, recordId)
    add('101.0', '101.0', 'earlier'); add('101', '101', 'plain'); add('RCPT-1', '101.0', 'by_record'); add('1010', '1010', 'other'); add('101.05', null, 'other'); add('1.0', null, 'other')
    assert.deepEqual((await records('product', 101)).sort(), ['by_record', 'earlier', 'plain'])
    assert.deepEqual(await records('product', '101.0'), ['by_record', 'earlier'], 'an id asked for as it is stored is matched as it is')
    assert.deepEqual(await records('product', 'RCPT-1'), ['by_record'], 'a text id is matched as it is')
  })
  pass('rows stored earlier are found under their record, and only theirs')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
