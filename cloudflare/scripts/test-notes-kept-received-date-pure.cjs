'use strict'
// The note of a received date (one delivery of a product). A new note replaces the one shown; the old one stays in the received date's own history with who, when and
// the new text, whichever way the new one came: an edit, a second delivery into the same received date, a stock-in session, a stock sheet.
// Whole Worker, full schema, no network (harness/exact-world.cjs).
// Run: node scripts/test-notes-kept-received-date-pure.cjs
const { createExactShop, assert } = require('./harness/exact-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const LOT = 1011 // Rose Serum (101) at the shop, received 2026-08-01, unit cost 5.10
const SUPPLIER = 'Seoul Supply'

;(async () => {
  const shop = await createExactShop({ accounts: { keeper: { permissions: { inventory: true, products: true, audit_log: true, product_costs: true } } } })
  const { world, SHOP } = shop
  const ok = (answer, at) => { assert.ok(answer.status >= 200 && answer.status < 300, `${at}: ${answer.status} ${answer.text.slice(0, 400)}`); return answer.json }
  const call = async (method, url, body, options) => ok(await shop.call(method, url, body, options), `${method} ${url}`)
  const noteOf = (lot = LOT) => world.row('SELECT notes FROM product_batches WHERE id=?', lot).notes
  const setNote = (text, lot = LOT) => world.raw.prepare('UPDATE product_batches SET notes=?, supplier_name=? WHERE id=?').run(text, SUPPLIER, lot)
  /** Every replaced note of one received date: [old, new, who], oldest first, as the History page reads them. */
  const replaced = async (lot = LOT) => (await call('GET', `/api/system/audit-logs?entity=product_batch&entityId=${lot}&page=1&pageSize=100`)).items.reverse()
    .map((row) => [JSON.parse(row.old_value || '{}').notes, JSON.parse(row.new_value || '{}').notes, row.user_name]).filter(([old]) => old !== undefined)

  // ---------------------------------------------------------------- an edit by hand
  await world.run(async () => {
    setNote('Box 3 was wet')
    await call('PATCH', `/api/batches/${LOT}`, { notes: 'Box 3 replaced', expiry_date: '2027-08-01' })
    await call('PATCH', `/api/batches/${LOT}`, { notes: null })
    assert.equal(noteOf(), null)
    assert.deepEqual(await replaced(), [['Box 3 was wet', 'Box 3 replaced', 'admin'], ['Box 3 replaced', null, 'admin']], 'an edited and an emptied note are both still there')
    const [row] = (await call('GET', `/api/system/audit-logs?entity=product_batch&entityId=${LOT}&page=1&pageSize=100`)).items.slice(-1)
    assert.deepEqual([JSON.parse(row.old_value).expiry_date, JSON.parse(row.new_value).expiry_date], [null, '2027-08-01'], 'every changed field has its old value')
    await call('PATCH', `/api/batches/${LOT}`, { expiry_date: '2027-09-01' })
    assert.equal((await replaced()).length, 2, 'an edit that leaves the note alone does not claim to have replaced one')
  })
  pass('an edit of a received date keeps the old note, also when the note is emptied')

  await world.run(async () => {
    setNote('Box 3 was wet')
    world.exec("CREATE TRIGGER no_lot_history BEFORE INSERT ON audit_logs WHEN NEW.entity='product_batch' BEGIN SELECT RAISE(ABORT,'history is closed'); END")
    const answer = await shop.call('PATCH', `/api/batches/${LOT}`, { notes: 'Box 3 replaced' })
    assert.ok(answer.status >= 400, 'the edit says that it failed')
    assert.equal(noteOf(), 'Box 3 was wet', 'and the note was not changed without its history')
  })
  pass('the note and its history are one save')

  await world.run(async () => {
    setNote('Box 3 was wet')
    const answer = await shop.call('PATCH', `/api/batches/${LOT}`, { notes: 'Gone', is_active: false })
    assert.equal(answer.status, 400, 'a received date with stock cannot be switched off')
    assert.deepEqual([noteOf(), await replaced()], ['Box 3 was wet', []], 'a refused edit leaves the note alone and writes no history')
  })
  pass('a refused edit writes no history')

  // ---------------------------------------------------------------- a second delivery into the same received date
  const receipt = (extra) => ({ client_request_id: shop.key('notes-kept-receipt'), product_id: 101, branch_id: SHOP, quantity: 2, batch_id: LOT, unit_cost_usd: 5.1, supplier_name: SUPPLIER, ...extra })
  await world.run(async () => {
    setNote('Box 3 was wet')
    await call('POST', '/api/batches', receipt({ notes: 'Two came later' }))
    assert.equal(noteOf(), 'Two came later')
    assert.deepEqual(await replaced(), [['Box 3 was wet', 'Two came later', 'admin']])
    await call('POST', '/api/batches', receipt({ quantity: 3 }))
    await call('POST', '/api/batches', receipt({ quantity: 4, notes: 'Two came later' }))
    assert.deepEqual([noteOf(), (await replaced()).length], ['Two came later', 1], 'a delivery without a new note replaces nothing')
  })
  pass('a second delivery with its own note keeps the first note')

  await world.run(async () => {
    setNote('Box 3 was wet')
    await call('POST', '/api/inventory/sessions', { client_request_id: 'notes-kept-session-0001', mode: 'stock_in', items: [
      { line_id: 'line-0001', kind: 'receive', product_id: 101, branch_id: SHOP, quantity: 2, batch_id: LOT, unit_cost_usd: 5.1, supplier_name: SUPPLIER, received_date: '2026-08-01', notes: 'From the second van' },
      { line_id: 'line-0002', kind: 'receive', product_id: 102, branch_id: SHOP, quantity: 2, unit_cost_usd: 2.05, supplier_name: SUPPLIER, received_date: '2026-12-01', notes: 'A new received date' },
    ] })
    assert.equal(noteOf(), 'From the second van')
    assert.deepEqual(await replaced(), [['Box 3 was wet', 'From the second van', 'admin']])
    assert.equal(world.row("SELECT COUNT(*) AS n FROM audit_logs WHERE entity='product_batch'").n, 1, 'a new received date had no note to replace')
  })
  pass('a stock-in session keeps the first note')

  // ---------------------------------------------------------------- a stock sheet (Add stock from a file)
  const addFromSheet = async (csv) => {
    const { job } = await call('POST', '/api/import-jobs', { type: 'inventory', policy: { inventory_action: 'add' } })
    const form = new FormData()
    form.append('file', new File([csv], 'add.csv', { type: 'text/csv' }))
    ok(await world.send('POST', `/api/import-jobs/${job.id}/csv`, undefined, { as: 'admin', form }), 'upload')
    await call('POST', `/api/import-jobs/${job.id}/start`, {})
    await call('POST', `/api/import-jobs/${job.id}/approve`, {})
    const done = (await call('GET', `/api/import-jobs/${job.id}`)).job
    assert.match(String(done.status), /^completed/, JSON.stringify(done).slice(0, 700))
    assert.equal(Number(done.failed_rows || 0), 0, JSON.stringify(done).slice(0, 700))
  }
  await world.run(async () => {
    setNote('Box 3 was wet')
    const units = () => world.row('SELECT received_quantity AS n FROM product_batches WHERE id=?', LOT).n
    const before = units()
    await addFromSheet('sku,branch,quantity,unit_cost_usd,received_date,reason\nSKU-101,Shop,3,5.1,2026-08-01,\n')
    assert.deepEqual([units() - before, noteOf(), await replaced()], [3, 'Box 3 was wet', []], 'a sheet without a reason leaves the note alone')
    await addFromSheet('sku,branch,quantity,unit_cost_usd,received_date,reason\nSKU-101,Shop,2,5.1,2026-08-01,Found in the store room\n')
    assert.deepEqual([units() - before, noteOf(), await replaced()], [5, 'Found in the store room', [['Box 3 was wet', 'Found in the store room', 'admin']]])
  })
  pass('a stock sheet keeps the first note, and replaces it only with words of its own')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
