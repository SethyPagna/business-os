'use strict'
// Old notes and reasons stay readable in the record's own history: a branch note, the note of a customer photo review, contacts removed together, and the reason of a
// rejected request that was sent again. Every change goes through the Worker's own routes; full schema, no network (harness/exact-world.cjs).
// Run: node scripts/test-notes-kept-other-records-pure.cjs
const { createExactShop, assert } = require('./harness/exact-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createExactShop({ accounts: { helper: { permissions: { branches: 'review', contacts: true } } } })
  const { world, SHOP } = shop
  let betweenReadAndSave = null
  const proto = Object.getPrototypeOf(world.raw), prepare = proto.prepare
  proto.prepare = function (sql) {
    const statement = prepare.call(this, sql)
    if (sql.includes('review_note FROM customer_share_submissions WHERE id = ')) {
      const all = statement.all.bind(statement)
      statement.all = (...bind) => { const rows = all(...bind); const act = betweenReadAndSave; betweenReadAndSave = null; act?.(); return rows }
    }
    return statement
  }
  const ok = (answer, at) => { assert.ok(answer.status >= 200 && answer.status < 300, `${at}: ${answer.status} ${answer.text.slice(0, 400)}`); return answer.json }
  const call = async (method, url, body, options) => ok(await shop.call(method, url, body, options), `${method} ${url}`)
  const records = async (entity, id) => (await call('GET', `/api/system/audit-logs?entity=${entity}&entityId=${id}&page=1&pageSize=100`)).items.reverse()
  const values = (row) => [JSON.parse(row.old_value || 'null'), JSON.parse(row.new_value || 'null'), row.user_name]
  const branch = async (as) => (await call('GET', '/api/branches', undefined, { as })).find((row) => row.id === SHOP)
  const editBranch = async (fields, as = 'admin') => { const { edit_etag } = await branch(as); return call('PUT', `/api/branches/${SHOP}`, { ...fields, expectedEditEtag: edit_etag }, { as }) }

  await world.run(async () => {
    await editBranch({ notes: 'Gate code 11', phone: '012 100 100' })
    await editBranch({ notes: 'Gate code 22', phone: '012 100 100' })
    await editBranch({ notes: '' })
    assert.deepEqual((await records('branch', SHOP)).map(values), [
      [{ phone: null, notes: 'Default branch created during setup.' }, { phone: '012 100 100', notes: 'Gate code 11' }, 'admin'],
      [{ notes: 'Gate code 11' }, { notes: 'Gate code 22' }, 'admin'],
      [{ notes: 'Gate code 22' }, { notes: null }, 'admin'],
    ])
  })
  pass('every note a branch had is in its history, with who changed it')

  await world.run(async () => {
    await editBranch({ notes: 'Gate code 11' })
    const { pendingActionId } = await editBranch({ notes: 'Gate code 33' }, 'helper')
    await call('POST', `/api/review/${pendingActionId}/reject`, { reason: 'Ask the guard first' })
    await call('POST', `/api/review/${pendingActionId}/resubmit`, {}, { as: 'helper' })
    assert.equal(world.row('SELECT reject_reason AS r FROM pending_actions WHERE id=?', pendingActionId).r, null, 'the request is open again')
    const rejected = (await records('pending_action', pendingActionId)).find((row) => row.action === 'reject')
    assert.equal(JSON.parse(rejected.details).reject_reason, 'Ask the guard first', 'why it was rejected is still in its history')
    await call('POST', `/api/review/${pendingActionId}/approve`, {})
    assert.deepEqual(values((await records('branch', SHOP)).at(-1)), [{ notes: 'Gate code 11' }, { notes: 'Gate code 33' }, 'admin'], 'an approved edit keeps the note it replaced')
  })
  pass('a rejection keeps its reason after the request is sent again, and its approval keeps the replaced note')

  await world.run(async () => {
    const id = Number(world.raw.prepare("INSERT INTO customer_share_submissions(customer_id,customer_name,platform) VALUES(701,'Member One','facebook')").run().lastInsertRowid)
    const review = (body) => call('PATCH', `/api/portal/submissions/${id}/review`, body)
    await review({ status: 'rejected', review_note: 'The photo is not of our shop' })
    await review({ status: 'approved', review_note: 'New photo is fine' })
    const [, second] = (await records('portal_submission', id)).map(values)
    assert.deepEqual(second, [{ status: 'rejected', review_note: 'The photo is not of our shop' }, { status: 'approved', review_note: 'New photo is fine' }, 'admin'])

    const send = (note) => shop.call('PATCH', `/api/portal/submissions/${id}/review`, { status: 'approved', review_note: note })
    const kept = 'Somebody else was faster'
    betweenReadAndSave = () => world.raw.prepare('UPDATE customer_share_submissions SET review_note=? WHERE id=?').run(kept, id)
    assert.equal((await send('Too late')).status, 409, 'a review that somebody else replaced in between is refused')
    assert.equal(betweenReadAndSave, null, 'the other review came between reading and saving')
    assert.equal(world.row('SELECT review_note AS note FROM customer_share_submissions WHERE id=?', id).note, kept)
    assert.equal((await records('portal_submission', id)).length, 2, 'and leaves no history row')

    world.exec("CREATE TRIGGER no_history BEFORE INSERT ON audit_logs WHEN NEW.entity='portal_submission' BEGIN SELECT RAISE(ABORT,'history failed'); END")
    assert.ok((await send('Lost words')).status >= 500)
    assert.equal(world.row('SELECT review_note AS note FROM customer_share_submissions WHERE id=?', id).note, kept, 'no review without its history row')
  })
  pass('a second photo review keeps the first note and decision')

  for (const [entity, path] of [['customer', '/api/customers'], ['supplier', '/api/suppliers'], ['delivery_contact', '/api/delivery-contacts']]) await world.run(async () => {
    const [one, two] = [await call('POST', path, { name: 'Dara', phone: '012 555 777', notes: 'Pays on Friday' }), await call('POST', path, { name: 'Sok', phone: '012 555 888' })]
    await call('POST', `${path}/bulk-delete-jobs`, { ids: [one.id, two.id], reason: 'Not used any more' })
    const table = path.slice('/api/'.length).replace('-', '_')
    assert.equal(world.row(`SELECT COUNT(*) AS n FROM ${table} WHERE id IN (?,?)`, one.id, two.id).n, 0, `${entity}: both are removed`)
    const removed = (await records(entity, one.id)).filter((row) => row.action === 'delete')
    assert.equal(removed.length, 1)
    const old = JSON.parse(removed[0].old_value || '{}')
    assert.deepEqual([old.name, old.notes, JSON.parse(removed[0].details).reason], ['Dara', 'Pays on Friday', 'Not used any more'], `${entity}: name, note and why`)
    assert.match(String(old.phone), /555 ?777/)
    assert.equal(JSON.parse((await records(entity, two.id)).at(-1).old_value).name, 'Sok', `${entity}: each contact in its own history`)
  })
  pass('contacts removed together keep their note, phone and the reason in their history')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
