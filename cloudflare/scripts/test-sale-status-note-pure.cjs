'use strict'
// A status change leaves the sale's note alone unless a person typed one; Undo and Redo bring back the note that was there; the history keeps the note before and
// after. An older page that sends an empty note, or its own Undo and Redo text, does no harm. Whole Worker, full schema (harness/exact-world.cjs).
// Run: node scripts/test-sale-status-note-pure.cjs
const { createDamagedLineShop, SERUM, assert } = require('./harness/damaged-line-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const NOTE = 'Gift box, call before 5pm'

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const note = (id = 1) => shop.saleRow(id).notes
  // A sale has a note from the import, from an exchange, or from an earlier status change; the till itself writes none.
  const sell = async (notes = NOTE) => {
    shop.ok(await shop.saleOf([{ product: SERUM, quantity: 1 }]), 'sell')
    if (notes !== null) world.exec(`UPDATE sales SET notes='${notes}' WHERE id=1`)
    assert.equal(note(), notes)
  }
  const lastEvent = (id = 1) => { const row = world.row('SELECT kind,via,changes_json FROM sale_record_events WHERE sale_id=? ORDER BY occurred_at DESC,id DESC LIMIT 1', id); return { ...row, changes: JSON.parse(row.changes_json) } }
  const noteChange = (id = 1) => lastEvent(id).changes.find((change) => change.field === 'notes')
  const value = (text) => text == null ? { state: 'known_none' } : { state: 'known_value', value: text }
  const UNDO = 'Undo sale status update', REDO = 'Redo sale status update'

  // Every status change with no note, as a new page sends it (nothing) and as an older page sends it (empty text, blanks, null).
  for (const [name, extra] of Object.entries({ 'no note': {}, 'an empty note': { notes: '' }, blanks: { notes: '  ' }, 'a null note': { notes: null } })) await world.run(async () => {
    await sell()
    for (const status of ['awaiting_payment', 'cancelled']) {
      shop.ok(await shop.status(1, status, { ...extra, ...(status === 'cancelled' ? { cancel_reason: 'mistake' } : {}) }), `${status}, ${name}`)
      assert.equal(note(), NOTE, `${status} with ${name}: the note stays`)
      assert.equal(noteChange(), undefined, `${status} with ${name}: the history names no note`)
    }
    shop.ok(await shop.status(1, 'awaiting_payment', extra), `bring back, ${name}`)
    assert.equal(note(), NOTE, `brought back with ${name}`)
    shop.ok(await shop.groupStatus(1, 'cancelled', extra.notes === null ? {} : extra), `group, ${name}`)
    assert.equal(note(), NOTE, `cancelled in a group with ${name}`)
  })
  pass('a status change without a typed note keeps the sale note: new page, older page, single and group')

  // A typed note replaces it; the history has both; Undo and Redo give back what was there.
  for (const start of [NOTE, null]) await world.run(async () => {
    await sell(start)
    shop.ok(await shop.status(1, 'awaiting_payment', { notes: 'Pays Friday' }), 'typed')
    assert.equal(note(), 'Pays Friday')
    assert.deepEqual(noteChange(), { field: 'notes', before: value(start), after: value('Pays Friday') })
    shop.ok(await shop.status(1, 'completed', { notes: UNDO }), 'Undo')
    assert.equal(note() ?? null, start ?? null, 'Undo gives back the note that was there')
    assert.deepEqual(noteChange(), { field: 'notes', before: value('Pays Friday'), after: value(start) }, 'and the history says so')
    shop.ok(await shop.status(1, 'awaiting_payment', { notes: 'Pays Friday' }), 'Redo sends the typed note again')
    assert.equal(note(), 'Pays Friday')
    shop.ok(await shop.status(1, 'completed', { notes: UNDO }), 'Undo again')
    assert.equal(note() ?? null, start ?? null)
    shop.ok(await shop.status(1, 'awaiting_payment', { notes: REDO }), 'the Redo of a change with no note')
    assert.equal(note() ?? null, start ?? null, 'Redo writes no machine text')
  })
  pass('a typed note is kept in the history, before and after, and Undo and Redo bring back the exact note')

  await world.run(async () => {
    await sell()
    shop.ok(await shop.status(1, 'awaiting_payment'), 'no note')
    shop.ok(await shop.status(1, 'completed', { notes: UNDO }), 'Undo of a change that wrote no note')
    assert.equal(note(), NOTE)
    // Somebody wrote another note in between: an Undo does not take it away.
    shop.ok(await shop.status(1, 'awaiting_payment', { notes: 'Pays Friday' }), 'typed')
    world.exec(`UPDATE sales SET notes='Written later' WHERE id=1`)
    shop.ok(await shop.status(1, 'completed', { notes: UNDO }), 'Undo after a later note')
    assert.equal(note(), 'Written later')
  })
  pass('Undo leaves alone a note that change did not write')

  // The group change keeps the whole note for its own Undo and Redo.
  await world.run(async () => {
    await sell()
    shop.ok(await shop.groupStatus(1, 'awaiting_payment', { notes: 'All of Monday' }), 'group with a note')
    assert.equal(note(), 'All of Monday')
    assert.deepEqual(noteChange(), { field: 'notes', before: value(NOTE), after: value('All of Monday') })
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo'); assert.equal(note(), NOTE)
    assert.deepEqual([lastEvent().via, noteChange()], ['undo', { field: 'notes', before: value('All of Monday'), after: value(NOTE) }])
    shop.ok(await shop.step(action, 'redo'), 'redo'); assert.equal(note(), 'All of Monday')
  })
  pass('a group change with a note undoes and redoes it exactly')

  // A note too long for the history never blocks the change, and is never cut short.
  await world.run(async () => {
    const long = 'ក'.repeat(3000)
    await sell(); world.exec(`UPDATE sales SET notes='${long}' WHERE id=1`)
    shop.ok(await shop.status(1, 'awaiting_payment', { notes: 'Short' }), 'typed over a long note')
    assert.deepEqual(noteChange(), { field: 'notes', before: { state: 'unknown' }, after: value('Short') })
    shop.ok(await shop.status(1, 'completed', { notes: UNDO }), 'Undo')
    assert.equal(note(), 'Short', 'a note the history could not keep is not guessed')
  })
  pass('a very long note neither blocks a status change nor is cut short in the history')

  // The same request twice, two people at once.
  await world.run(async () => {
    await sell()
    const key = shop.key('st'), body = { notes: 'Pays Friday', client_request_id: key, expected_updated_at: shop.saleRow(1).updated_at }
    const first = await shop.status(1, 'awaiting_payment', body)
    const once = shop.everything()
    const again = await shop.status(1, 'awaiting_payment', body)
    assert.deepEqual([again.status, again.json], [first.status, first.json])
    shop.assertUntouched(once, 'the same request again')
    const stamp = shop.saleRow(1).updated_at
    const both = await Promise.all([shop.status(1, 'completed', { notes: 'One', expected_updated_at: stamp }), shop.status(1, 'cancelled', { cancel_reason: 'mistake', expected_updated_at: stamp })])
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'one of the two')
    assert.equal(note(), both[0].status === 200 ? 'One' : 'Pays Friday')
  })
  pass('the same request twice changes nothing more, and of two people one is refused')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
