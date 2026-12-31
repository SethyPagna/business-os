'use strict'
// Old losses whose words say no group (A263): an administrator gives one text one group, once. Only the new column is written; quantity, cost, date and reason stay as they are,
// the change stands in the history with the old value, and Undo and Redo move exactly its rows. A second press answers "done already". Whole Worker, full schema.
// Run (from cloudflare/): node scripts/test-loss-sorting-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const URL = '/api/inventory/unsorted-losses'
let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const rule = { exports: {} }
new Function('exports', ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/lib/removalLosses.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(rule.exports)

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const old = (id, reason, quantity, cost, more = {}) => {
    const row = { id, product_id: SERUM, product_name: 'Rose Serum', branch_id: SHOP, movement_type: 'remove', quantity, unit_cost_usd: cost, total_cost_usd: cost === null ? null : cost * quantity, reason, created_at: `2026-09-0${id % 9 + 1} 03:00:00`, ...more }
    world.raw.prepare(`INSERT INTO inventory_movements(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row))
  }
  const seed = () => {
    old(9001, 'Gone', 2, 5); old(9002, ' gone  ', 1, null, { movement_type: 'write_off' }); old(9003, 'Shelf 3', 4, 1.5); old(9004, null, 1, 2)
    old(9005, 'Gone', 3, 5, { removal_kind: 'broken' })                       // sorted already
    old(9006, 'Gone', 7, 5); old(9007, 'Undo: Gone', 7, 5, { movement_type: 'adjustment', reference_id: 'revert:9006' }) // taken back: no loss
    old(9008, 'Gone', 9, 5, { movement_type: 'sale' }); old(9009, 'Gone', -2, 5)  // never a loss
  }
  const movements = () => world.rows('SELECT * FROM inventory_movements ORDER BY id').map((row) => ({ ...row }))
  const list = async () => shop.ok(await shop.call('GET', URL), 'list').items
  const sort = (text, kind, options) => shop.call('POST', URL, { text, removal_kind: kind }, options)
  const losses = async () => {
    const { totals } = shop.ok(await shop.call('GET', '/api/reports/overview?startDate=2026-09-01&endDate=2026-09-30'), 'report').sales
    return Object.fromEntries(['usd', 'qty', 'broken_qty', 'lost_qty', 'unsorted_qty', 'unsorted_usd'].map((name) => [name, totals[`removal_loss_${name}`]]))
  }
  const untouched = async (send, status, code) => {
    const before = shop.everything(), answer = await send()
    assert.deepEqual([answer.status, answer.json?.code], [status, code], JSON.stringify(answer.json))
    assert.ok(answer.json.error, 'a sentence')
    shop.assertUntouched(before, code)
  }

  await world.run(async () => {
    seed()
    const items = await list()
    assert.deepEqual(items.map((item) => [item.text, item.rows, item.quantity, item.usd, item.unvalued_rows, item.unvalued_quantity]), [['Gone', 2, 3, 10, 1, 1], ['Shelf 3', 1, 4, 6, 0, 0], ['', 1, 1, 2, 0, 0]], 'each text once, the most expensive first')
    const before = await losses()
    assert.deepEqual([before.unsorted_qty, before.unsorted_usd], [8, 18], 'the list and the report name the same units and value')
    for (const [as, code] of [['clerk', 'forbidden'], ['nobody', undefined]]) {
      await untouched(() => shop.call('GET', URL, undefined, { as }), 403, code)
      await untouched(() => sort('Gone', 'lost', { as }), 403, code)
    }
    assert.equal((await world.send('GET', URL, undefined, { as: null })).status, 401)
    for (const kind of [undefined, null, '', 'Lost', 'used', ['lost']]) await untouched(() => sort('Gone', kind), 400, 'stock_kind_required')
    await untouched(() => sort(undefined, 'lost'), 400, 'loss_sorting_unknown')
    await untouched(() => sort('Never written', 'lost'), 404, 'loss_sorting_unknown')
  })
  pass('the list shows every waiting text once with its units and value, only to an administrator, and a refused sorting writes nothing')

  await world.run(async () => {
    seed()
    const start = movements(), before = await losses(), everything = shop.everything()
    const answer = shop.ok(await sort('GONE', 'lost'), 'sort')
    assert.deepEqual({ ...answer, action_history_id: 0 }, { success: true, done_already: false, text: 'Gone', removal_kind: 'lost', rows: 2, action_history_id: 0 })
    const sorted = start.map((row) => ([9001, 9002].includes(row.id) ? { ...row, removal_kind: 'lost' } : row))
    assert.deepEqual(movements(), sorted, 'only the new column of these two rows is written')
    const after = shop.everything()
    assert.deepEqual(Object.keys(after).filter((name) => after[name] !== everything[name]).filter((name) => !/version|cache|quota|usage|metric|sequence/i.test(name)).sort(),
      ['action_history', 'audit_logs', 'inventory_movements', 'undo_snapshots'], 'no stock and no other record')
    assert.deepEqual(await losses(), { ...before, lost_qty: before.lost_qty + 3, unsorted_qty: 5, unsorted_usd: 8 }, 'the sum stays, the group changes')
    assert.deepEqual((await list()).map((item) => item.text), ['Shelf 3', ''])
    const log = world.row("SELECT old_value,new_value,details FROM audit_logs WHERE action='loss_sort'")
    assert.deepEqual([JSON.parse(log.old_value), JSON.parse(log.new_value), JSON.parse(log.details)], [{ removal_kind: null }, { removal_kind: 'lost' }, { reason: 'Gone', removal_kind: 'lost', rows: 2 }])

    const done = shop.everything()
    for (const kind of ['lost', 'broken']) {
      const again = shop.ok(await sort('Gone', kind), 'second press')
      assert.deepEqual([again.done_already, again.removal_kind, again.rows, again.action_history_id], [true, 'lost', 2, answer.action_history_id])
    }
    shop.assertUntouched(done, 'a second press')

    const entry = (await shop.call('GET', '/api/action-history?scope=inventory')).json.items.find((item) => item.id === answer.action_history_id)
    assert.deepEqual([entry.label, entry.server_replayable], ['Old losses "Gone": Lost (2)', true])
    const press = (direction, options) => shop.call('POST', `/api/action-history/${answer.action_history_id}/${direction}`, { require_applied: true, expected_generation: JSON.parse(shop.history(answer.action_history_id).undo_payload).generation }, options)
    assert.ok([403, 404].includes((await press('undo', { as: 'clerk' })).status), 'only an administrator takes it back')
    assert.deepEqual(movements(), sorted)
    for (const round of [1, 2]) {
      shop.ok(await press('undo'), `undo ${round}`)
      assert.deepEqual([movements(), await losses()], [start, before], `undone ${round}: every row as before`)
      shop.ok(await press('redo'), `redo ${round}`)
      assert.deepEqual(movements(), sorted, `redone ${round}`)
    }
    shop.ok(await press('undo'), 'undo')
    shop.ok(await sort('gone', 'broken'), 'the text waits again and takes another group')
    await untouched(() => press('redo'), 409, 'loss_sorting_changed')
    assert.deepEqual(movements().filter((row) => [9001, 9002].includes(row.id)).map((row) => row.removal_kind), ['broken', 'broken'])
  })
  pass('one text gets one group once: only the new column, a history entry with the old value, exact Undo and Redo, and a second press says done already')

  await world.run(async () => {
    seed()
    const before = await losses()
    shop.ok(await sort('Shelf 3', 'count'), 'count')
    shop.ok(await sort('', 'broken'), 'rows without words are one text')
    assert.deepEqual(await losses(), { ...before, usd: before.usd - 6, qty: before.qty - 4, broken_qty: before.broken_qty + 1, unsorted_qty: 3, unsorted_usd: 10 }, 'a count is no loss')
    const forged = await shop.call('POST', '/api/action-history', { scope: 'inventory', entity: 'loss_sorting', label: 'x', reversible: true, undo_payload: { applier: 'loss.sort', snapshot_id: 1, generation: 0 }, redo_payload: { applier: 'loss.sort', snapshot_id: 1, generation: 0 } }, { as: 'clerk' })
    assert.equal(forged.status, 403, 'only the server records this change')
  })
  pass('a text called a count leaves the losses, and the history entry is written by the server alone')

  const plan = world.rows(`EXPLAIN QUERY PLAN SELECT ${rule.exports.REMOVAL_LOSS_SELECT} ${rule.exports.REMOVAL_LOSS_FROM} WHERE m.removal_kind IS NULL AND ${rule.exports.removalLossMovementWhere('m')}`).map((row) => row.detail)
  assert.ok(plan.some((line) => /SCAN m USING INDEX idx_inventory_movements_unsorted_loss/.test(line)), plan.join('; '))
  pass('the list reads the rows that wait, not the whole ledger')

  world.dispose()
  console.log(`\n${passed} passed`)
})().catch((error) => { console.error(error); process.exit(1) })
