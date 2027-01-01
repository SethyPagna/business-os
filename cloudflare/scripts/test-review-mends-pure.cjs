'use strict'
// The outside reading of "send back" (release 51), on the whole Worker: a Conflicts mark asked again waits for a reviewer
// again; the note and the answer stay with it; its figures cannot change while it waits; approving names the version
// that was seen; and a reviewer is not asked to send back to a person who can no longer answer.
const assert = require('node:assert/strict')
const { createExactWorld } = require('./harness/exact-world.cjs')

async function main() {
  const world = await createExactWorld({
    accounts: { clerk: { permissions: { products: 'review' } }, leaver: { permissions: { products: 'review' } } },
    seed(w) {
      const product = w.raw.prepare("INSERT INTO products(id,name,barcode,unit,is_active) VALUES(?,?,'','pcs',1)")
      product.run(100, 'No barcode one')
      product.run(101, 'No barcode two')
    },
  })
  const ok = (r, status = 200) => { assert.equal(r.status, status, r.text.slice(0, 300)); return r.json }
  const row = (id) => world.row('SELECT * FROM pending_actions WHERE id=?', id)
  const forMe = async () => ok(await world.send('GET', '/api/review?scope=for_me&page=1')).data.map((entry) => entry.id)
  const mark = (id, as = 'clerk') => world.send('POST', '/api/products/data-gaps/marks', { product_id: id, mark: 'no_barcode', set: true }, { as })

  const id = ok(await mark(100), 202).pendingActionId
  ok(await world.send('POST', `/api/review/${id}/send-back`, { reason: 'Look on the box' }))
  assert.ok(!(await forMe()).includes(id))
  assert.equal(ok(await mark(100), 202).pendingActionId, id, 'asked again, it is the same request')
  assert.deepEqual([row(id).status, row(id).reject_reason, row(id).reviewed_at], ['open', 'Look on the box', null], 'and it waits again, the note kept')
  assert.ok((await forMe()).includes(id), 'in the reviewer\'s list')
  console.log('PASS a mark asked again after it was sent back waits for a reviewer again')

  // The note and the answer; the figures stay.
  ok(await world.send('POST', `/api/review/${id}/send-back`, { reason: 'Which box?' }))
  const locked = await world.send('POST', `/api/review/${id}/resubmit`, { payload: { product_id: 101, mark: 'no_barcode', set: true } }, { as: 'clerk' })
  assert.deepEqual([locked.status, locked.json.code], [409, 'review_payload_locked'])
  assert.equal(JSON.parse(row(id).payload_json).product_id, 100)
  assert.equal((await world.send('POST', `/api/review/${id}/resubmit`, { answer: 'x'.repeat(201) }, { as: 'clerk' })).status, 400)
  ok(await world.send('POST', `/api/review/${id}/resubmit`, { answer: 'The  red one,\nsecond shelf ↳' }, { as: 'clerk' }))
  assert.equal(row(id).reject_reason, 'Which box?\n↳ The red one, second shelf')
  assert.ok(row(id).reviewed_by, 'who wrote the note stays')
  console.log('PASS a sent back request keeps its figures; one answer line goes back beside the note')

  // Approving names what was seen.
  for (const body of [undefined, { version: '2000-01-01 00:00:00' }]) {
    const stale = await world.send('POST', `/api/review/${id}/approve`, body)
    assert.deepEqual([stale.status, stale.json.code], [409, 'review_changed'], JSON.stringify(body))
  }
  assert.equal(row(id).status, 'open')
  ok(await world.send('POST', `/api/review/${id}/approve`, { version: row(id).updated_at }))
  assert.equal(row(id).status, 'approved')
  const fresh = ok(await mark(101), 202).pendingActionId
  assert.equal((await world.send('POST', `/api/review/${fresh}/approve`, { version: '2000-01-01 00:00:00' })).json.code, 'review_changed', 'a page that shows an older version is refused')
  console.log('PASS approve is refused unless the version shown is the version there')

  // An asker who can no longer answer.
  const gone = ok(await mark(101, 'leaver'), 202).pendingActionId
  world.raw.prepare("UPDATE users SET is_active=0 WHERE username='leaver'").run()
  const refused = await world.send('POST', `/api/review/${gone}/send-back`, { reason: 'x' })
  assert.deepEqual([refused.status, refused.json.code], [409, 'review_asker_gone'])
  world.raw.prepare("UPDATE users SET is_active=1 WHERE username='leaver'").run()
  ok(await world.send('POST', `/api/review/${gone}/send-back`, { reason: 'x' }))
  assert.ok(!(await forMe()).includes(gone))
  world.raw.prepare("UPDATE users SET is_active=0 WHERE username='leaver'").run()
  assert.ok((await forMe()).includes(gone), 'one already sent back comes to the reviewers when its asker is switched off')
  console.log('PASS nothing is left waiting for a person who can no longer answer')
  world.dispose()
}
main().catch((error) => { console.error(error); process.exit(1) })
