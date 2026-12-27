'use strict'
// Cancelling a return, its Undo, Redo and restore do not depend on how many returns the sale has had, nor on whether the database hands a list built in a subquery on
// as JSON (up to SQLite 3.53) or as plain text (from 3.54). Whole Worker, full schema (harness/exact-world.cjs).
// Run: node scripts/test-return-cancel-long-history-pure.cjs
const { DatabaseSync } = require('node:sqlite')
const prepare = DatabaseSync.prototype.prepare
let asText = false
DatabaseSync.prototype.prepare = function (sql, ...rest) {
  return prepare.call(this, asText ? String(sql).replace(/\(\s*SELECT\s+(?=json_group_array\(|json_group_object\(|json_object\(|json_array\(|json\()/gi, "(SELECT ''||") : sql, ...rest)
}
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  let shop = await createDamagedLineShop()
  let { world } = shop
  const status = (id) => world.row('SELECT status FROM returns WHERE id=?', id).status
  const tag = (sale) => world.row('SELECT return_state FROM sales WHERE id=?', sale).return_state
  const sellAndReturn = async (sold = 6, back = [2, 1]) => {
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: sold }], payment: [{ method: 'Cash', amount_usd: 12.5 * sold }] }), 'sell').id
    const line = shop.saleItems(sale)[0].id
    const returns = []
    for (const quantity of back) returns.push(shop.ok(await shop.returnItems(sale, [{ item: line, quantity }]), `return ${quantity}`).id)
    return { sale, returns }
  }
  /** `count` more returns of the sale, made and cancelled again long ago. */
  const addCancelled = (of, count) => {
    const copy = (table, change) => {
      const columns = world.rows(`SELECT name FROM pragma_table_info('${table}')`).map((row) => row.name).filter((name) => name !== 'id')
      return [columns.join(','), columns.map((name) => change[name] ?? `t.${name}`).join(',')]
    }
    const first = Number(world.row('SELECT MAX(id) AS id FROM returns').id)
    const [heads, headValues] = copy('returns', { status: "'cancelled'", return_number: "'OLD-'||n.value", client_request_id: 'NULL' })
    world.exec(`INSERT INTO returns(id,${heads}) SELECT ${first}+n.value,${headValues} FROM returns t,json_each('${JSON.stringify(Array.from({ length: count }, (_, i) => i + 1))}') n WHERE t.id=${of}`)
    const [lines, lineValues] = copy('return_items', { return_id: 'r.id' })
    world.exec(`INSERT INTO return_items(${lines}) SELECT ${lineValues} FROM return_items t JOIN returns r ON r.id>${first} WHERE t.return_id=${of}`)
  }
  const everyStep = async (id, at) => {
    const returned = shop.shelf()
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), `${at}: cancel`)
    assert.equal(status(id), 'cancelled', at)
    const without = shop.shelf()
    assert.notDeepEqual(without, returned, `${at}: the units left the shelf again`)
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), `${at}: undo`); assert.deepEqual([status(id), shop.shelf()], ['completed', returned], `${at}: undone`)
    shop.ok(await shop.step(action, 'redo'), `${at}: redo`); assert.deepEqual([status(id), shop.shelf()], ['cancelled', without], `${at}: redone`)
    shop.ok(await shop.returnStatus(id, 'cancelled', 'completed'), `${at}: restore`); assert.deepEqual([status(id), shop.shelf()], ['completed', returned], `${at}: restored`)
    shop.checkFigures(at)
  }

  for (const text of [false, true]) {
    const at = text ? 'lists as text' : 'lists as JSON'
    // A shop of its own: a prepared statement is kept, so a change of mode would not reach the ones already used.
    if (text) { asText = true; world.dispose(); shop = await createDamagedLineShop(); world = shop.world }
    assert.equal(typeof JSON.parse(world.row("SELECT json_object('list',(SELECT json_group_array(id) FROM branches)) AS j").j).list, text ? 'string' : 'object', `${at}: the mode is on`)
    await world.run(async () => {
      const { sale, returns } = await sellAndReturn()
      assert.equal(tag(sale), 'partial')
      await everyStep(returns[0], at)
      shop.ok(await shop.returnStatus(returns, 'completed', 'cancelled'), `${at}: both together`)
      assert.equal(tag(sale), null, `${at}: nothing is returned any more`)
      shop.ok(await shop.step(shop.lastHistory().id, 'undo'), `${at}: undo both`)
      assert.equal(tag(sale), 'partial')
    })
  }
  pass('cancel, Undo, Redo and restore, alone and together, work whether a subquery hands a list on as JSON or as text')

  await world.run(async () => {
    const { sale, returns } = await sellAndReturn()
    addCancelled(returns[0], 1200)
    assert.equal(world.row('SELECT COUNT(*) AS n FROM returns WHERE sale_id=?', sale).n, 1202)
    await everyStep(returns[1], '1200 cancelled returns before it')
    assert.equal(tag(sale), 'partial')
  })
  pass('1200 cancelled returns on the same sale do not stand in the way')

  await world.run(async () => {
    const { returns } = await sellAndReturn()
    world.exec(`UPDATE returns SET total_refund_khr=total_refund_khr+0.00000000001 WHERE id=${returns[0]}`)
    assert.notEqual(world.row('SELECT total_refund_khr AS khr FROM returns WHERE id=?', returns[0]).khr, 102500)
    shop.ok(await shop.returnStatus(returns[0], 'completed', 'cancelled'), 'cancel')
  })
  pass('the last bits of a stored sum are not taken for a changed amount')

  // Another till writes to the same sale after this cancel has read it and before it writes.
  await world.run(async () => {
    const { returns } = await sellAndReturn()
    const { db } = world.live()
    const batch = db.batch
    let before
    db.batch = async function (statements) {
      if (!before && statements.some((statement) => /return_bulk_operations/.test(statement.sql))) {
        world.exec(`UPDATE returns SET notes='seen at the other till' WHERE id=${returns[1]}`)
        before = shop.shelf()
      }
      return batch.call(this, statements)
    }
    const answer = await shop.returnStatus(returns[0], 'completed', 'cancelled')
    db.batch = batch
    assert.ok(before, 'the other write came in between')
    assert.equal(answer.status, 409, JSON.stringify(answer.json))
    assert.deepEqual([status(returns[0]), shop.shelf()], ['completed', before], 'nothing of the cancel was written')
    shop.ok(await shop.returnStatus(returns[0], 'completed', 'cancelled'), 'a second try')
  })
  pass('a write to another return of the sale in between refuses the cancel whole; the next try works')

  await world.run(async () => {
    const { returns } = await sellAndReturn()
    const { db } = world.live()
    const seen = []
    const original = db.prepare
    db.prepare = function (sql) { seen.push(sql); return original.call(this, sql) }
    shop.ok(await shop.returnStatus(returns[0], 'completed', 'cancelled'), 'cancel')
    db.prepare = original
    const reads = seen.filter((sql) => /refund_snapshot_json/.test(sql) && /FROM returns r LEFT JOIN return_items/.test(sql) || /FROM sale_items si WHERE si\.sale_id IN \(SELECT CAST/.test(sql))
    assert.equal(reads.length, 2, 'the two reads of the check')
    for (const sql of reads) {
      const plan = world.rows(`EXPLAIN QUERY PLAN ${sql}`, ...Array(new Set(sql.match(/\?\d+|\?|@\w+/g)).size).fill('[]')).map((row) => row.detail)
      assert.deepEqual(plan.filter((step) => /^SCAN (returns|return_items|sales|sale_items|r|ri|si|s)\b/.test(step)), [], `found by the sale, no whole table: ${plan.join(' | ')}`)
    }
  })
  pass('the check finds the sale\'s returns and lines by index')

  world.dispose()
  console.log(`\n${passed} passed (branch ${SHOP})`)
})().catch((error) => { console.error(error); process.exit(1) })
