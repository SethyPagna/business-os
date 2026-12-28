'use strict'
// The follower of the database move (src/lib/moveApply.ts) and the shop's triggers on it (src/lib/moveTriggers.ts), on the
// migrated schema: node:sqlite behind a D1 double, and the fake Turso. Broken copies of the modules prove the checks.
// Run: node scripts/test-db-move-apply-pure.cjs   (MOVE_APPLY_ONLY=<pattern> runs the matching checks, without the controls)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const os = require('node:os')
const { d1Over } = require('./harness/db_backend_world.cjs')
const { migrated, seed, permitted, KHMER } = require('./harness/db_copy_world.cjs')
const { makeKernelWorld } = require('./harness/kernel_sqlite_world.cjs')
const { loadMove } = require('./harness/move_capture_load.cjs')
const { master, side, follow, tablesOf, nameRows, newestOf, contents, equalSides, shown, apply, applied, pair } = require('./harness/move_apply_world.cjs')

const shopTriggerText = (db) => Object.fromEntries(master(db).filter((row) => row.type === 'trigger' && !row.name.startsWith('_move_')).map((row) => [row.name, row.sql]))
const setRoute = (db, phase) => db.prepare('UPDATE _move_route SET phase = ? WHERE id = 1').run(phase)

async function captured(core, db, phase, options = {}) {
  const driver = core.createD1Driver(d1Over(db))
  await core.installCapture(driver, { phase, gen: 1, ...options })
  return driver
}

/** Fails the n-th atomic call before it reaches the database. */
function cutting(driver, at) {
  let calls = 0
  return { ...driver, atomic: async (stmts, options) => { calls += 1; if (calls === at) throw new Error('cut off'); return driver.atomic(stmts, options) } }
}

async function triggerClasses(core) {
  const db = migrated()
  const triggers = await core.shopTriggers(core.createD1Driver(d1Over(db)))
  const virtual = core.planSchema(master(db)).tables.filter((table) => table.virtual).map((table) => table.name)
  // The two rules, said here a second time: a trigger that names a search table, and one that only refuses without the
  // stock permit. Every other trigger is gated. No count of the shop's triggers is held: migrations add some.
  for (const one of triggers) {
    const text = one.sql.replace(/--[^\n]*/g, ' ')
    const search = virtual.some((name) => new RegExp(`\\b${name}\\b`).test(text))
    const permit = /\bBEGIN\s+SELECT\s+RAISE\s*\(\s*ABORT\s*,\s*'stock_transaction_required'\s*\)\s*;?\s*END\s*;?\s*$/i.test(text)
    assert.ok(!(search && permit), `${one.name} fits two classes`)
    assert.equal(one.cls, search ? 'search' : permit ? 'permit' : 'gated', one.name)
    assert.equal(core.ungate(core.gate(one.sql)), one.sql, `${one.name}: gate and back`)
    assert.equal(core.ungate(one.sql), one.sql, `${one.name}: ungate leaves an original alone`)
  }
  const count = (cls) => triggers.filter((one) => one.cls === cls).length
  assert.ok(count('search') && count('permit') && count('gated'), 'each class is there')
  db.exec("CREATE TRIGGER zz_mixed AFTER INSERT ON categories BEGIN INSERT INTO products_fts(products_fts) VALUES('optimize'); UPDATE categories SET name = name; END")
  await assert.rejects(core.shopTriggers(core.createD1Driver(d1Over(db))), /move_search_trigger_writes/, 'a search trigger that also writes another table stops')
  console.log(`PASS ${triggers.length} triggers: ${count('search')} search, ${count('permit')} permit, ${count('gated')} gated; gate and back is exact`)
}

async function gatesThereAndBack(core) {
  const db = seed(migrated())
  const driver = core.createD1Driver(d1Over(db))
  await assert.rejects(core.setTriggerGates(driver, 'gated'), /move_route_missing/)
  await captured(core, db, 'live')
  const before = shopTriggerText(db)
  await assert.rejects(core.setTriggerGates(driver, 'gated'), /move_side_takes_saves/, 'the rules of a side that takes saves are not silenced')
  assert.deepEqual(shopTriggerText(db), before)
  setRoute(db, 'follower')
  const gated = () => db.prepare("SELECT value FROM _move_state WHERE key = 'gated'").get().value
  // Cut in the middle: some tables gated, the flag says no, and a side opened like this still saves.
  await assert.rejects(core.setTriggerGates(cutting(driver, 22), 'gated'), /cut off/)
  const half = Object.values(shopTriggerText(db)).filter((sql) => sql.includes(core.NOT_APPLYING)).length
  const gatedOnes = (await core.shopTriggers(driver)).filter((one) => one.cls === 'gated').length
  assert.ok(half > 0 && half < gatedOnes, `cut after ${half} of ${gatedOnes} triggers`)
  assert.equal(gated(), '0')
  setRoute(db, 'live')
  permitted(db, () => db.exec("INSERT INTO products(id, name, name_key, name_normalized, is_active) VALUES (970001, 'Half Gated', 'half gated', 'half gated', 1)"))
  setRoute(db, 'follower')
  const { changed } = await core.setTriggerGates(driver, 'gated')
  assert.equal(changed, gatedOnes - half, 'the second call finishes')
  assert.equal(gated(), '1')
  assert.deepEqual(await core.setTriggerGates(driver, 'gated'), { changed: 0 })
  assert.equal((await core.captureComplete(driver)).complete, true, 'gates do not disturb capture')
  for (const one of await core.shopTriggers(driver)) assert.equal(one.sql, core.textOnFollower(one), one.name)
  await assert.rejects(core.removeCapture(driver, { confirmPhase: 'follower' }), /move_gates_left/)
  setRoute(db, 'live')
  await assert.rejects(core.setTriggerGates(cutting(driver, 9), 'original'), /cut off/)
  permitted(db, () => db.exec("UPDATE products SET name = 'Half Back' WHERE id = 970001"))
  await core.setTriggerGates(driver, 'original')
  assert.deepEqual(shopTriggerText(db), before, 'back to the text of before, byte for byte')
  assert.equal(gated(), '0')
  await core.removeCapture(driver)
  console.log('PASS gates: refused on a saving side, finished after a cut, back byte for byte')
}

async function removalWithOneGate(core) {
  const db = seed(migrated())
  const driver = await captured(core, db, 'follower')
  await core.setTriggerGates(driver, 'gated')
  const one = (await core.shopTriggers(driver)).find((trigger) => trigger.cls === 'gated' && trigger.table === 'products' && /AFTER INSERT/i.test(trigger.sql))
  setRoute(db, 'live')
  await core.setTriggerGates(driver, 'original')
  db.exec(`DROP TRIGGER "${one.name}"`)
  db.exec(core.gate(one.sql))
  const sale = () => permitted(db, () => db.exec("INSERT INTO products(id, name, name_key, name_normalized, is_active) VALUES (970002, 'After', 'after', 'after', 1)"))
  await assert.rejects(core.removeCapture(driver), /move_gates_left/)
  sale()
  db.exec('DELETE FROM system_flags WHERE key = \'stock_transaction_permit\'')
  console.log('PASS removal with one gate left is refused')
  return { db, driver }
}

async function removalControl() {
  const broken = await loadMove([['moveCapture.ts', "if (gated) throw new CopyRefusal('move_gates_left', gated.tbl_name)", 'void gated']])
  const db = seed(migrated())
  const driver = await captured(broken, db, 'follower')
  await broken.setTriggerGates(driver, 'gated')
  setRoute(db, 'live')
  await broken.removeCapture(driver)
  assert.throws(() => permitted(db, () => db.exec("INSERT INTO products(id, name, name_key, name_normalized, is_active) VALUES (970003, 'Fails', 'fails', 'fails', 1)")), /_move_route/)
  console.log('PASS control: without the refusal the next save fails on the missing route table')
}

/** Every shape of write the capture test knows, as the shop makes them. */
function writeShapes(db, run = 1) {
  const q = (sql) => db.exec(sql)
  const id = 700 + run * 10
  q('PRAGMA foreign_keys = ON')
  permitted(db, () => {
    q("INSERT INTO settings(key, value) VALUES ('shape', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value || 'x'")
    q(`INSERT OR REPLACE INTO settings(key, value) VALUES ('replaced', '${run}')`)
    q(`INSERT OR IGNORE INTO categories(name) VALUES ('kept${run}')`)
    q(`INSERT INTO products(id, name, name_key, name_normalized, barcode, sku, is_active) VALUES (${id}, 'Nested Cream ${run}', 'nested cream ${run}', 'nested cream ${run}', '8857${id}', 'N-${id}', 1)`)
    q(`UPDATE products SET name = 'Nested Serum ${run}', name_key = 'nested serum ${run}', name_normalized = 'nested serum ${run}' WHERE id = ${id}`)
    q(`INSERT INTO product_batches(id, variant_product_id, batch_key) VALUES (${id}, ${id}, 'L1')`)
    q(`INSERT INTO branches(id, name) VALUES (${id}, 'Capture branch ${run}')`)
    q(`INSERT INTO branch_batch_stock(batch_id, branch_id, quantity) VALUES (${id}, ${id}, 3)`)
    q(`DELETE FROM products WHERE id = ${40 + run}`)
    q(`UPDATE customers SET phone = '099 000 11${run}', phone_normalized = '09900011${run}' WHERE id = 3`)
    q(`INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (${id}, 'cascade${run}', 'Cascade', 'x', '{}', 1)`)
    q(`INSERT INTO user_notes(user_id, content) VALUES (${id}, 'a'), (${id}, 'b')`)
    q(`INSERT INTO action_history(id, scope, label) VALUES (${id}, 'global', 'x')`)
    q(`INSERT INTO product_conflict_merge_runs(id, actor_id, request_id, request_digest, manifest_version, manifest_digest, request_json) VALUES ('run${run}', 901, 'r${run}', 'd', 1, 'm', '{}')`)
    q(`INSERT INTO product_conflict_merge_run_cases(run_id, ordinal, case_key, keeper_product_id, merged_product_id, expected_state_digest, operation_id, action_history_id) VALUES ('run${run}', 0, 'k', 2, 3, 'd', 'op${run}', ${id})`)
    if (run > 1) {
      q(`DELETE FROM users WHERE id = ${id - 10}`)
      q(`DELETE FROM action_history WHERE id = ${id - 10}`)
      q(`DELETE FROM product_conflict_merge_runs WHERE id = 'run${run - 1}'`)
      // A row number that changes. Not a product: the shop's own search triggers do not follow a changed product number.
      q(`UPDATE categories SET id = id + 1000 WHERE name = 'kept1'`)
    }
  })
}

async function bothDirections(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    const { from, to } = await pair(core, fromKind, toKind)
    equalSides(core, from.db, to.db, `${fromKind} to ${toKind}, filled`)
    for (const run of [1, 2]) {
      writeShapes(from.db, run)
      await applied(core, from, to, `${fromKind} to ${toKind}, run ${run}`)
      equalSides(core, from.db, to.db, `${fromKind} to ${toKind}, run ${run}`)
    }
    assert.deepEqual(await apply(core, from, to), { position: newestOf(from.db), newest: newestOf(from.db), rows: 0, whole: true }, 'a second call writes nothing')
    console.log(`PASS ${fromKind} to ${toKind}: first filling and every write shape, all tables, counters and search equal`)
  }
}

// ---- tails in parts, links, held values ----

/** One part per call: the follower's stored size, and a time limit that has passed. */
async function onePart(core, from, to, rows, options) {
  to.db.prepare("INSERT INTO _move_state(key,value) VALUES('part',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(rows))
  const result = await apply(core, from, to, { untilMs: 0, ...options })
  assert.equal(result.stopped, undefined, JSON.stringify(result.stopped))
  return result
}

const tailOf = (db, after) => db.prepare('SELECT DISTINCT tbl, CAST(rid AS TEXT) AS rid FROM _move_log WHERE seq > ? ORDER BY tbl, rid').all(after).map((row) => ({ tbl: row.tbl, rid: row.rid }))
const positionOf = (db) => Number(db.prepare('SELECT position FROM _move_route').get().position)

/** Applies in parts of one row and looks at the follower after each. */
async function inPartsOfOne(core, from, to, label, each) {
  const start = positionOf(to.db)
  const listed = tailOf(from.db, start)
  let calls = 0
  for (;;) {
    const result = await onePart(core, from, to, 1)
    calls += 1
    if (result.whole) break
    const unfinished = await core.unfinishedRows(to.driver)
    assert.equal(unfinished.whole, false, `${label}: not whole between parts`)
    assert.deepEqual(unfinished.rows, listed, `${label}: exactly the rows of the tail are listed`)
    assert.ok((await core.openingProblems(to.driver, await core.shopTriggers(from.driver))).includes('not_whole'), `${label}: may not be opened`)
    each?.(calls)
    assert.ok(calls < 60, `${label}: ends`)
  }
  assert.ok(calls > 1, `${label}: went in parts (${calls})`)
  assert.deepEqual((await core.unfinishedRows(to.driver)).rows, [])
  equalSides(core, from.db, to.db, label)
  return calls
}

async function partsLinksAndHeldValues(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    const { from, to } = await pair(core, fromKind, toKind)
    const q = (sql) => from.db.exec(sql)
    const label = `${fromKind} to ${toKind}`
    from.db.exec('PRAGMA foreign_keys = ON')
    q(`INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (801,'anna','A','x','{}',1), (802,'ben','B','x','{}',1), (803,'cara','C','x','{}',1)`)
    q("INSERT INTO user_aliases(user_id, alias) VALUES (801, 'Red'), (802, 'Blue')")
    q("INSERT INTO user_notes(id, user_id, content) VALUES (9001, 801, 'note'), (9002, 803, 'stays')")
    q("INSERT INTO user_sessions(user_id, token_hash, device_name, device_tz, expires_at, last_seen_at) VALUES (801, 'h-anna', 'd', 'Asia/Phnom_Penh', '2099-01-01', '2026-01-01')")
    q("INSERT INTO categories(id, name) VALUES (601, 'Soap'), (602, 'Cream'), (603, 'Gel')")
    q("INSERT INTO undo_snapshots(id, kind, payload_json) VALUES (501, 'x', '{}')")
    q("INSERT INTO action_history(id, scope, label) VALUES (511, 'global', 'x')")
    await applied(core, from, to, `${label}: base`)

    // Two users trade login names and aliases, two categories trade names; the old holder of each comes later in the log.
    q("UPDATE categories SET name = 'trade' WHERE id = 601")
    q("UPDATE categories SET name = 'Soap' WHERE id = 602")
    q("UPDATE categories SET name = 'Cream' WHERE id = 601")
    q("UPDATE user_aliases SET alias = 'tmp' WHERE user_id = 801")
    q("UPDATE user_aliases SET alias = 'Red' WHERE user_id = 802")
    q("UPDATE user_aliases SET alias = 'Blue' WHERE user_id = 801")
    q("UPDATE users SET username = CASE id WHEN 801 THEN 'ben' ELSE 'anna' END WHERE id IN (801, 802)")
    await inPartsOfOne(core, from, to, `${label}: traded names`)

    // A child read before its new parent's entry, and a parent that goes while a child moved away from it.
    q("UPDATE user_notes SET content = 'first' WHERE id = 9001")
    q(`INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (804,'dan','D','x','{}',1)`)
    q('UPDATE user_notes SET user_id = 804 WHERE id = 9001')
    q("UPDATE users SET name = 'going' WHERE id = 803")
    q('UPDATE user_notes SET user_id = 804 WHERE id = 9002')
    q('DELETE FROM users WHERE id = 803')
    const notes = () => to.db.prepare('SELECT count(*) AS n FROM user_notes WHERE id IN (9001, 9002)').get().n
    await inPartsOfOne(core, from, to, `${label}: parents and children`, () => assert.equal(notes(), 2, `${label}: no child the source still has is removed`))

    // A held value whose old holder is gone, and one that moves to a new row.
    q("DELETE FROM categories WHERE id = 603")
    q("INSERT INTO categories(id, name) VALUES (604, 'Gel')")
    q("UPDATE categories SET name = 'Balm' WHERE id = 601")
    q("INSERT INTO categories(id, name) VALUES (605, 'Cream')")
    await inPartsOfOne(core, from, to, `${label}: values that moved`)

    // A holder of a two-column key that changes the other column: the parked one must be written back.
    permitted(from.db, () => q("INSERT INTO product_batches(id, variant_product_id, batch_key) VALUES (9100, 1, 'K1')"))
    await applied(core, from, to, `${label}: a batch`)
    permitted(from.db, () => {
      q("UPDATE product_batches SET batch_key = 'K2' WHERE id = 9100")
      q("INSERT INTO product_batches(id, variant_product_id, batch_key) VALUES (9101, 1, 'K1')")
    })
    await applied(core, from, to, `${label}: a batch key that moved`)
    equalSides(core, from.db, to.db, `${label}: a batch key that moved`)

    // The source takes a write between the first read of the log and the one atomic read.
    q("UPDATE categories SET name = 'Balm 2' WHERE id = 601")
    let reads = 0
    const busy = { ...from, driver: { ...from.driver, atomic: async (stmts, options) => { if (++reads === 2) q("UPDATE categories SET name = 'between' WHERE id = 602"); return from.driver.atomic(stmts, options) } } }
    const before = newestOf(from.db)
    await onePart(core, busy, to, 500)
    assert.ok(reads >= 2)
    assert.ok(positionOf(to.db) <= before || contents(core, to.db).categories.join().includes('between'), `${label}: never a position without its row`)
    await applied(core, from, to, `${label}: after the write between`)

    // A new parent goes again, its child with it, after the moment was read and before it is looked up: not a broken link.
    // The child's entry comes first, so a part of one row reads it without its parent.
    q("UPDATE user_notes SET content = 'late' WHERE id = 9001")
    q(`INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (806,'fay','F','x','{}',1)`)
    q('UPDATE user_notes SET user_id = 806 WHERE id = 9001')
    let gone = false
    const vanishing = { ...from, driver: { ...from.driver, atomic: async (stmts, options) => {
      if (!gone && stmts.some((one) => one.sql.includes('FROM "users" WHERE ("id") ='))) { gone = true; q('DELETE FROM users WHERE id = 806') }
      return from.driver.atomic(stmts, options)
    } } }
    await onePart(core, vanishing, to, 1)
    // Only a follower that checks links itself looks the parent up.
    if (label === 'turso to d1') assert.ok(gone, `${label}: the parent went between the moment and its lookup`)
    await applied(core, from, to, `${label}: after a parent that went`)
    equalSides(core, from.db, to.db, `${label}: end`)
    console.log(`PASS ${label}: parts, list of the unfinished rows, parents, children, traded and moved unique values`)
  }
}

async function brokenLink(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  from.db.exec("INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (811,'eve','E','x','{}',1)")
  await applied(core, from, to, 'base')
  from.db.exec("INSERT INTO user_notes(id, user_id, content) VALUES (9101, 811, 'a'), (9102, 811, 'b')")
  await onePart(core, from, to, 1)
  to.db.exec('PRAGMA foreign_keys = OFF; UPDATE _move_route SET apply_pass = 1; DELETE FROM users WHERE id = 811; UPDATE _move_route SET apply_pass = 0')
  const result = await apply(core, from, to)
  assert.deepEqual([result.stopped, result.whole], [{ code: 'link_broken', table: 'user_notes' }, false])
  assert.equal((await core.unfinishedRows(to.driver)).whole, false, 'a follower with a broken link is never called whole')
  console.log('PASS a broken link after a tail in parts stops by name and the follower stays not whole')
}

async function ordinaryBeats(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  const bodies = () => to.server.stats.bodies.length
  let linkChecks = 0
  let listStatements = 0
  const at = bodies()
  for (let beat = 0; beat < 100; beat += 1) {
    from.db.exec(`INSERT INTO categories(name) VALUES ('beat ${beat}')`)
    await applied(core, from, to, `beat ${beat}`)
  }
  for (const body of to.server.stats.bodies.slice(at)) {
    const text = JSON.stringify(body)
    if (text.includes('pragma_foreign_key_check')) linkChecks += 1
    if (text.includes('INSERT OR IGNORE INTO _move_tail')) listStatements += 1
  }
  assert.deepEqual([linkChecks, listStatements], [0, 0], 'no whole link check and no list in an ordinary beat')
  console.log(`PASS 100 ordinary beats: no foreign_key_check, no list, ${(bodies() - at) / 100} requests to the follower each`)
}

/** A call with nothing to do asks each side once, a few rows, and reads no schema. */
async function emptyBeat(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  const calls = []
  const counted = (end, name) => ({ ...end, driver: { ...end.driver, kind: end.driver.kind, atomic: (stmts, options) => { calls.push({ name, sql: stmts.map((one) => one.sql).join('; ') }); return end.driver.atomic(stmts, options) } } })
  const beat = async (options) => {
    calls.length = 0
    return apply(core, counted(from, 'source'), counted(to, 'follower'), options)
  }
  const at = positionOf(to.db)
  assert.deepEqual(await beat(), { position: at, newest: at, rows: 0, whole: true })
  assert.deepEqual(calls.map((call) => call.name), ['follower', 'source'], 'an empty beat asks each side once')
  assert.ok(!calls.some((call) => /sqlite_master|sqlite_sequence|pragma/i.test(call.sql)), 'no schema is read')
  from.db.exec('DROP TRIGGER _move_u_sales')
  assert.equal((await beat()).stopped, undefined, 'an empty beat does not count the triggers')
  assert.deepEqual((await beat({ check: 'count' })).stopped, { code: 'capture_incomplete', table: null })
  assert.equal(calls.length, 2, 'counted in the same question')
  from.db.exec('UPDATE _move_route SET gen = 2')
  assert.equal((await beat()).stopped.code, 'gen_differs')
  from.db.exec('UPDATE _move_route SET gen = 1')
  to.db.exec('DROP TABLE _move_tail')
  assert.equal((await beat()).stopped.code, 'target_not_prepared', 'a missing table is named, not made')
  assert.equal(to.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = '_move_tail'").get().n, 0)
  console.log('PASS an empty beat: one question to each side, no schema; the triggers are counted when asked')
}

// ---- stops ----

async function stops(core) {
  const { from, to } = await pair(core, 'turso', 'd1')
  from.db.exec("INSERT INTO categories(name) VALUES ('s1')")
  await applied(core, from, to, 'base')
  from.db.exec("INSERT INTO categories(name) VALUES ('s2')")
  const before = () => [contents(core, to.db), positionOf(to.db)]
  const route = () => ({ ...to.db.prepare('SELECT * FROM _move_route').get() })
  const undo = async (make, unmake, code, table = null) => {
    const state = before()
    make()
    const result = await apply(core, from, to)
    assert.deepEqual(result.stopped, { code, table }, code)
    assert.equal(result.whole, false)
    unmake()
    assert.deepEqual(before(), state, `${code}: nothing written`)
  }
  const exec = (db, sql) => () => db.exec(sql)
  const position = positionOf(to.db)
  await undo(exec(from.db, "INSERT INTO _move_gap VALUES('sales')"), exec(from.db, 'DELETE FROM _move_gap'), 'capture_gap', 'sales')
  const trigger = from.db.prepare("SELECT sql FROM sqlite_master WHERE name = '_move_u_sales'").get().sql
  await undo(exec(from.db, 'DROP TRIGGER _move_u_sales'), exec(from.db, trigger), 'capture_incomplete')
  await undo(exec(from.db, 'UPDATE _move_route SET apply_pass = 1'), exec(from.db, 'UPDATE _move_route SET apply_pass = 0'), 'source_apply_pass')
  await undo(exec(from.db, 'UPDATE _move_route SET gen = 2'), exec(from.db, 'UPDATE _move_route SET gen = 1'), 'gen_differs')
  await undo(exec(to.db, `UPDATE _move_route SET position = ${position + 50}`), exec(to.db, `UPDATE _move_route SET position = ${position}`), 'source_went_back')
  await undo(exec(from.db, `UPDATE _move_route SET pruned_upto = ${position + 1}`), exec(from.db, 'UPDATE _move_route SET pruned_upto = 0'), 'source_pruned')
  // A log that was started again, or set back, and has grown past the old position: the entry at the position is another.
  const entry = from.db.prepare('SELECT tbl FROM _move_log WHERE seq = ?').get(position).tbl
  await undo(exec(from.db, `UPDATE _move_log SET tbl = 'settings' WHERE seq = ${position}`), exec(from.db, `UPDATE _move_log SET tbl = '${entry}' WHERE seq = ${position}`), 'source_log_changed')
  // The same row under the same number, but logged at another time: a source set back and grown past the position again.
  await undo(exec(from.db, `UPDATE _move_log SET at = at + 1 WHERE seq = ${position}`), exec(from.db, `UPDATE _move_log SET at = at - 1 WHERE seq = ${position}`), 'source_log_changed')
  const phase = route().phase
  await undo(exec(to.db, "UPDATE _move_route SET phase = 'live'"), exec(to.db, `UPDATE _move_route SET phase = '${phase}'`), 'target_takes_saves')
  await undo(exec(to.db, "UPDATE _move_state SET value = '0' WHERE key = 'gated'"), exec(to.db, "UPDATE _move_state SET value = '1' WHERE key = 'gated'"), 'target_not_gated')
  await undo(exec(from.db, "CREATE TABLE zz_new(x); INSERT INTO _move_log(tbl,rid) VALUES('zz_new',1)"), exec(from.db, 'DROP TABLE zz_new; UPDATE _move_log SET tbl = \'categories\', rid = 1 WHERE tbl = \'zz_new\''), 'table_missing', 'zz_new')
  // A link that names no column means the parent's primary key, which is not always its row number.
  for (const db of [from.db, to.db]) db.exec('CREATE TABLE zz_link(x INTEGER REFERENCES categories)')
  await undo(exec(from.db, "INSERT INTO _move_log(tbl,rid) VALUES('zz_link',1)"), exec(from.db, "UPDATE _move_log SET tbl = 'categories', rid = 1 WHERE tbl = 'zz_link'"), 'link_unnamed', 'zz_link')
  for (const db of [from.db, to.db]) db.exec('DROP TABLE zz_link')
  // The whole check, asked for when a mover starts, sees a trigger whose text changed; the cheap one does not.
  from.db.exec('DROP TRIGGER _move_u_sales')
  from.db.exec('CREATE TRIGGER "_move_u_sales" AFTER UPDATE ON "sales" BEGIN SELECT 1; END')
  assert.equal((await core.captureComplete(from.driver)).complete, false, 'the whole check, which the mover asks for when it starts, sees it')
  assert.equal((await apply(core, from, to)).stopped, undefined, 'the cheap check counts triggers only')
  from.db.exec('DROP TRIGGER _move_u_sales')
  from.db.exec(trigger)

  // A follower set back in time (an older copy of itself) catches up, the log being whole.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'move-apply-'))
  const file = path.join(directory, 'restored.sqlite')
  to.db.exec(`VACUUM INTO '${file.replace(/\\/g, '/')}'`)
  from.db.exec("INSERT INTO categories(name) VALUES ('s3'), ('s4')")
  await applied(core, from, to, 'ahead')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = ON')
  await applied(core, from, { kind: 'd1', db, driver: core.createD1Driver(d1Over(db)) }, 'restored follower')
  equalSides(core, from.db, db, 'restored follower')
  db.close()
  fs.rmSync(directory, { recursive: true })
  console.log('PASS every stop of rule 6 writes nothing; a restored follower catches up')
}

// ---- lost answers and two runners ----

/** Executes the n-th call of one end and loses its answer. */
function losing(core, end, at, counter) {
  const wrap = (driver) => driver && ({
    kind: driver.kind,
    atomic: async (stmts, options) => {
      const out = await driver.atomic(stmts, options)
      if (++counter.calls === at) throw new core.SqlError({ code: 'outcome_unknown', retryable: false, raw: 'lost' })
      return out
    },
    independent: async (stmts, options) => {
      const out = await driver.independent(stmts, options)
      if (++counter.calls === at) return out.map(() => new core.SqlError({ code: 'outcome_unknown', retryable: false, raw: 'lost' }))
      return out
    },
  })
  return { ...end, driver: wrap(end.driver), loader: wrap(end.loader) }
}

async function lostAnswers(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    const { from, to } = await pair(core, fromKind, toKind)
    for (const which of ['source', 'follower']) {
      let at = 1
      for (; at < 200; at += 1) {
        from.db.exec(`INSERT INTO categories(name) VALUES ('lost ${which} ${at}'); UPDATE categories SET name = name || '!' WHERE name LIKE 'lost ${which} %' AND name NOT LIKE '%!'; INSERT INTO categories(name) VALUES ('more ${which} ${at}')`)
        const counter = { calls: 0 }
        // Parts of one row, so that a tail in parts meets the loss too.
        to.db.prepare("INSERT INTO _move_state(key,value) VALUES('part',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run('2')
        const first = which === 'source'
          ? await apply(core, losing(core, from, at, counter), to)
          : await apply(core, from, losing(core, to, at, counter))
        if (first.stopped) assert.equal(first.stopped.code, 'answer_lost', `${which} call ${at}: ${JSON.stringify(first.stopped)}`)
        await applied(core, from, to, `${fromKind} to ${toKind}, ${which} call ${at}`)
        equalSides(core, from.db, to.db, `${which} call ${at}`)
        if (counter.calls < at) break
      }
      assert.ok(at > (which === 'source' ? 3 : 4) && at < 200, `${which}: every call was lost once (${at - 1})`)
      console.log(`PASS ${fromKind} to ${toKind}: the answer of each of ${at - 1} ${which} calls lost once; equal again, nothing twice`)
    }
  }
}

async function twoRunners(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  for (let round = 0; round < 5; round += 1) {
    for (let i = 0; i < 12; i += 1) from.db.exec(`INSERT INTO categories(name) VALUES ('two ${round} ${i}')`)
    to.db.prepare("INSERT INTO _move_state(key,value) VALUES('part',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run('3')
    const results = await Promise.all([apply(core, from, to), apply(core, from, to)])
    for (const result of results) assert.ok(!result.stopped || result.stopped.code === 'follower_changed', JSON.stringify(result.stopped))
    assert.equal(results[0].rows + results[1].rows, 12, `round ${round}: each row written once`)
    await applied(core, from, to, 'two runners')
    equalSides(core, from.db, to.db, `two runners ${round}`)
  }
  console.log('PASS two runners at once: every part applied once')
}

// ---- random changes, with the shop writing between any two statements ----

/** A fixed seed gives the same run again. */
function randomFrom(seedNumber) {
  let state = seedNumber >>> 0
  return (n) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor((state / 4294967296) * n) }
}

/** One change the schema may refuse (a taken name, a held parent): a refused statement changes nothing and logs nothing. */
function randomWrite(db, random, state) {
  const pick = (table) => db.prepare(`SELECT rowid AS r FROM ${table} ORDER BY rowid LIMIT 1 OFFSET ${random(Math.max(1, Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n)))}`).get()?.r
  const n = (state.next += 1)
  const name = () => `n${random(40)}`
  const q = (sql) => { try { db.exec(sql); return true } catch { return false } }
  switch (random(16)) {
    case 0: return q(`INSERT INTO categories(name) VALUES ('${name()}')`)
    case 1: { const r = pick('categories'); return r && q(`UPDATE categories SET name = '${name()}' WHERE id = ${r}`) }
    case 2: { // two rows trade a unique value
      const [a, b] = [pick('categories'), pick('categories')]
      if (!a || !b || a === b) return false
      const [x, y] = [a, b].map((r) => db.prepare(`SELECT name FROM categories WHERE id = ${r}`).get().name)
      return q(`UPDATE categories SET name = 'swap${n}' WHERE id = ${a}`) && q(`UPDATE categories SET name = '${x}' WHERE id = ${b}`) && q(`UPDATE categories SET name = '${y}' WHERE id = ${a}`)
    }
    case 3: { const r = pick('categories'); return r && q(`DELETE FROM categories WHERE id = ${r}`) }
    case 4: { const r = pick('categories'); return r && q(`UPDATE categories SET id = ${10000 + n} WHERE id = ${r}`) }
    case 5: return q(`INSERT OR REPLACE INTO settings(key, value) VALUES ('${name()}', '${n}')`)
    case 6: return q(`INSERT INTO settings(key, value) VALUES ('${name()}', '${n}') ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    case 7: return q(`INSERT INTO users(username, name, password, permissions, is_active) VALUES ('${name()}', 'R ${n}', 'x', '{}', 1)`)
    case 8: { const r = pick('users'); return r && r !== 901 && q(`DELETE FROM users WHERE id = ${r}`) }
    case 9: { const u = pick('users'); return u && q(`INSERT INTO user_notes(user_id, content) VALUES (${u}, 'note ${n}')`) }
    case 10: { const [r, u] = [pick('user_notes'), pick('users')]; return r && u && q(`UPDATE user_notes SET user_id = ${u} WHERE id = ${r}`) }
    case 11: { const u = pick('users'); return u && q(`INSERT INTO user_aliases(user_id, alias) VALUES (${u}, '${name()}')`) }
    case 12: { const r = pick('user_aliases'); return r && q(`UPDATE user_aliases SET alias = '${name()}' WHERE rowid = ${r}`) }
    case 13: return q(`INSERT INTO customers(name, phone, phone_normalized) VALUES ('Cream ${n}', '099${String(n).padStart(6, '0')}', '099${String(n).padStart(6, '0')}')`)
    case 14: { const r = pick('customers'); return r && q(`UPDATE customers SET name = 'Zebra ${n}' WHERE id = ${r}`) }
    default: { const r = pick('customers'); return r && q(`DELETE FROM customers WHERE id = ${r}`) }
  }
}

/** Before each call of either end, the shop may write. */
function withShop(end, db, random, state, chance) {
  const wrap = (driver) => driver && ({
    kind: driver.kind,
    atomic: async (stmts, options) => { while (state.open && random(100) < chance) state.done += randomWrite(db, random, state) ? 1 : 0; return driver.atomic(stmts, options) },
    independent: (stmts, options) => driver.independent(stmts, options),
  })
  return { ...end, driver: wrap(end.driver), loader: wrap(end.loader) }
}

async function randomChanges(core) {
  const total = Number(process.env.MOVE_APPLY_CHANGES) || 10_000
  for (const [fromKind, toKind, seedNumber] of [['d1', 'turso', 20261227], ['turso', 'd1', 71]]) {
    const { from, to } = await pair(core, fromKind, toKind)
    from.db.exec('PRAGMA foreign_keys = ON')
    const random = randomFrom(seedNumber)
    const state = { next: 0, done: 0, open: false }
    const busyFrom = withShop(from, from.db, random, state, 30)
    const busyTo = withShop(to, from.db, random, state, 30)
    let checks = 0
    let calls = 0
    while (state.done < total / 2) {
      const batch = 20 + random(400)
      for (let i = 0; i < batch; i += 1) state.done += randomWrite(from.db, random, state) ? 1 : 0
      // Some rounds in small parts, some at once; the shop writes on while the follower reads and writes.
      if (random(3) === 0) to.db.prepare("INSERT INTO _move_state(key,value) VALUES('part',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(1 + random(40)))
      state.open = true
      for (let i = 0; i < 1 + random(3); i += 1) {
        const result = await apply(core, busyFrom, busyTo, { untilMs: 0 })
        assert.equal(result.stopped, undefined, JSON.stringify(result.stopped))
        calls += 1
      }
      state.open = false
      await applied(core, from, to, `random ${state.done}`)
      checks += 1
      equalSides(core, from.db, to.db, `random, seed ${seedNumber}, after ${state.done}`)
    }
    console.log(`PASS ${fromKind} to ${toKind}: ${state.done} random changes (seed ${seedNumber}), ${calls} calls with the shop writing between statements, equal at ${checks} stored positions`)
  }
}

/** The first filling from an empty follower, the shop writing between any two statements of it. */
async function fillingUnderWrites(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    const { from } = await pair(core, fromKind, toKind)
    from.db.exec('PRAGMA foreign_keys = ON')
    const to = await follow(core, from.db, toKind)
    nameRows(core, from.db)
    const random = randomFrom(5)
    const state = { next: 1_000_000, done: 0, open: true }
    let result
    let calls = 0
    do {
      to.db.prepare("INSERT OR IGNORE INTO _move_state(key,value) VALUES('part','25')").run()
      result = await apply(core, withShop(from, from.db, random, state, 40), withShop(to, from.db, random, state, 40), { untilMs: 0 })
      assert.equal(result.stopped, undefined, JSON.stringify(result.stopped))
      calls += 1
      if (!result.whole) assert.equal((await core.unfinishedRows(to.driver)).whole, false)
      if (calls > 30) state.open = false
      assert.ok(calls < 300, 'the filling ends')
    } while (!result.whole)
    state.open = false
    await applied(core, from, to, 'filling under writes')
    equalSides(core, from.db, to.db, `${fromKind} to ${toKind}, filled under writes`)
    console.log(`PASS ${fromKind} to ${toKind}: first filling in ${calls} calls with ${state.done} shop writes between its statements`)
  }
}

// ---- the stored daily sales totals ----

const DAY = '2026-02-02'
const storedDays = (db) => ['sales_daily_totals', 'sales_day_row', 'sale_write_revisions'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row })))

/** The report's own reading of one day, by the real sales kernel, from a copy of the tables it reads. */
async function reportOf(db) {
  const world = makeKernelWorld()
  for (const table of ['customers', 'products', 'system_flags', 'fees', 'sales', 'sale_items', 'returns', 'return_items']) {
    const columns = world.sqlite.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name)
    const insert = world.sqlite.prepare(`INSERT INTO ${table}(${columns}) VALUES(${columns.map(() => '?')})`)
    for (const row of db.prepare(`SELECT ${columns} FROM ${table}`).all()) insert.run(...columns.map((column) => row[column]))
  }
  const out = await world.analytics.readSalesReportTotals(world.env, { startDate: DAY, endDate: DAY })
  return { totals: out.totals, sales: out.sale_count, cancelled: out.cancelled_count }
}

/** A day with sales, stored as the cron stores it: clean, with its rows. */
async function storedDay(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  from.db.exec('PRAGMA foreign_keys = ON')
  permitted(from.db, () => {
    from.db.exec("INSERT INTO branches(id, name) VALUES (990001, 'Day floor')")
    for (const n of [1, 2, 3]) {
      from.db.exec(`INSERT INTO sales(id, receipt_number, branch_id, sale_status, total_usd, subtotal_usd, created_at) VALUES (99000${n}, 'D-${n}', 990001, 'completed', ${10 * n}, ${10 * n}, '${DAY} 0${n}:00:00')`)
      from.db.exec(`INSERT INTO sale_items(id, sale_id, product_id, quantity, total_usd, branch_id) VALUES (99000${n}, 99000${n}, ${n}, 1, ${10 * n}, 990001)`)
    }
  })
  from.db.exec(`UPDATE sales_daily_totals SET state = 0, payload = '{"stored":1}', computed_at = '2026-02-03' WHERE business_date = '${DAY}'`)
  from.db.exec(`INSERT INTO sales_day_row(business_date, branch_key, count, revenue_usd) VALUES ('${DAY}', 990001, 3, 60)`)
  await applied(core, from, to, 'the stored day')
  return { from, to }
}

const changeTheDay = (db) => permitted(db, () => {
  db.exec("UPDATE sales SET sale_status = 'cancelled' WHERE id = 990001")
  db.exec('INSERT INTO sale_items(id, sale_id, product_id, quantity, total_usd, branch_id) VALUES (990004, 990002, 4, 1, 5, 990001)')
  db.exec("UPDATE sales SET created_at = '2026-02-09 03:00:00' WHERE id = 990003")
})

async function dailyTotals(core) {
  const { from, to } = await storedDay(core)
  changeTheDay(from.db)
  await applied(core, from, to, 'the day changed')
  assert.deepEqual(storedDays(to.db), storedDays(from.db), 'stored days, their rows and the revision numbers are the source\'s, none added here')
  const report = await reportOf(from.db)
  assert.ok(report.cancelled === 1 && report.sales > 0, JSON.stringify(report))
  assert.deepEqual(await reportOf(to.db), report, 'the report of the day')

  // Control: with this follower's own mark triggers left as they are on a serving side, the same change does not arrive.
  const other = await storedDay(core)
  for (const { name, sql } of other.from.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND (name GLOB 'sale_revision*' OR name GLOB 'sales_daily_mark*')").all()) {
    other.to.db.exec(`DROP TRIGGER "${name}"`)
    other.to.db.exec(sql)
  }
  changeTheDay(other.from.db)
  const result = await apply(core, other.from, other.to)
  assert.ok(result.stopped || JSON.stringify(storedDays(other.to.db)) !== JSON.stringify(storedDays(other.from.db)), 'the follower added revisions of its own')
  console.log(`PASS control: ungated mark triggers on the follower: ${result.stopped ? result.stopped.code : 'revision numbers differ'}`)
  console.log('PASS daily totals: stored day, day rows, revision numbers and the day\'s report equal; the follower\'s mark triggers added nothing')
}

/** The stored day's row and a changed sale of that day in different parts. */
async function dailyTotalsInParts(core) {
  const { from, to } = await storedDay(core)
  from.db.exec(`UPDATE sales_daily_totals SET payload = '{"stored":2}' WHERE business_date = '${DAY}'`)
  permitted(from.db, () => from.db.exec('UPDATE sales SET total_usd = 77 WHERE id = 990002'))
  const first = await onePart(core, from, to, 1)
  assert.deepEqual([first.whole, to.db.prepare(`SELECT payload FROM sales_daily_totals WHERE business_date = '${DAY}'`).get().payload, to.db.prepare('SELECT total_usd FROM sales WHERE id = 990002').get().total_usd], [false, '{"stored":2}', 20], 'the day is here, its sale not yet: not whole')
  assert.ok((await core.openingProblems(to.driver, await core.shopTriggers(from.driver))).includes('not_whole'))
  await applied(core, from, to, 'all parts')
  assert.deepEqual(storedDays(to.db), storedDays(from.db))
  console.log('PASS daily totals: the stored day and its sale in different parts, not whole in between')
}

// ---- bytes, a holding source, many rows ----

async function limitsAndSizes(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  // 150,000 bytes each and 50,000 letters each: two fit 256 KB only when letters are counted.
  for (const letter of ['ក', 'ខ']) from.db.prepare('INSERT INTO categories(name) VALUES (?)').run(letter.repeat(50_000))
  const first = await apply(core, from, to, { untilMs: 0 })
  assert.deepEqual([first.stopped, first.rows, first.whole], [undefined, 1, false], 'a part is cut by bytes')
  from.db.exec("UPDATE _move_route SET phase = 'holding', hold_until = unixepoch('now','subsec') + 3600 WHERE id = 1")
  await applied(core, from, to, 'from a holding source')
  from.db.exec("UPDATE _move_route SET phase = 'live', hold_until = NULL WHERE id = 1")
  // A changed trigger text passes the cheap check; after more than 10,000 rows the whole check runs and sees it.
  from.db.exec('DROP TRIGGER _move_u_sales')
  from.db.exec('CREATE TRIGGER "_move_u_sales" AFTER UPDATE ON "sales" BEGIN SELECT 1; END')
  const many = (n, tag) => from.db.exec(`INSERT INTO categories(name) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n}) SELECT '${tag}' || i FROM n`)
  many(9_000, 'a')
  assert.equal((await apply(core, from, to)).stopped, undefined, '9,000 rows: the cheap check only')
  many(10_500, 'b')
  const big = await apply(core, from, to)
  assert.deepEqual(big.stopped, { code: 'capture_incomplete', table: 'sales' }, 'more than 10,000 rows: the whole check')
  assert.ok(big.rows > 10_000)
  console.log('PASS 256 KB counted in bytes, a holding source, the whole check after 10,000 rows')
}

// ---- the product list's stamp ----

/** The stamp the database raises when the list's order can have changed arrives as a row; the follower raises none of its own. */
async function listStamp(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    const { from, to } = await pair(core, fromKind, toKind)
    const stamp = (db) => db.prepare("SELECT value FROM system_flags WHERE key = 'product_list_stamp'").get().value
    const rename = (n) => permitted(from.db, () => from.db.exec(`UPDATE products SET name = 'Stamped ${n}', name_key = 'stamped ${n}' WHERE id = (SELECT min(id) FROM products)`))
    for (const n of [1, 2]) {
      const before = stamp(from.db)
      rename(n)
      assert.notEqual(stamp(from.db), before, 'the source raised it')
      await applied(core, from, to, `stamp ${n}`)
      assert.equal(stamp(to.db), stamp(from.db), `${fromKind} to ${toKind}: the source's stamp, not one raised here`)
    }
    console.log(`PASS ${fromKind} to ${toKind}: the product list stamp is the source's after renames`)
  }
}

// ---- the size of a part follows its time ----

/** One part a call, under a clock of the test's own: `cost(rows)` is what the writing transaction of a part takes. */
async function sizesUnder(core, size, costs) {
  const { from, to } = await pair(core, 'd1', 'turso')
  for (let i = 0; i < 3_000; i += 1) from.db.exec(`INSERT INTO categories(name) VALUES ('sized ${i}')`)
  to.db.prepare("INSERT INTO _move_state(key,value) VALUES('part',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(size))
  const real = Date.now
  let clock = real()
  let cost = null
  Date.now = () => clock
  const timed = (driver) => ({ ...driver, kind: driver.kind, atomic: (stmts, options) => { if (stmts.some((one) => one.sql.includes('apply_pass=1'))) clock += cost(stmts.filter((one) => one.sql.startsWith('INSERT INTO "categories"')).length); return driver.atomic(stmts, options) } })
  const slowly = { ...to, driver: timed(to.driver), loader: timed(to.loader) }
  const rows = []
  try {
    for (const next of costs) {
      cost = next
      const result = await apply(core, from, slowly, { untilMs: 0 })
      assert.equal(result.stopped, undefined, JSON.stringify(result.stopped))
      rows.push(result.rows)
    }
  } finally { Date.now = real }
  return rows
}

async function partSizes(core) {
  const perRow = (ms) => (rows) => ms * rows
  const times = (n, cost) => Array(n).fill(cost)
  const slow = await sizesUnder(core, 400, [...times(4, perRow(20)), ...times(3, perRow(1))])
  assert.deepEqual(slow, [400, 200, 125, 125, 125, 250, 500], 'a time that comes from the rows settles under the aim, and quick ones grow the part')
  const fixed = await sizesUnder(core, 1, times(6, () => 1600))
  assert.deepEqual(fixed, [1, 2, 4, 7, 11, 18], 'a fixed time under the aim never drives the size down')
  const above = await sizesUnder(core, 400, times(6, () => 6000))
  assert.deepEqual(above, [400, 200, 100, 50, 50, 50], 'time alone never brings the size below 50')
  console.log(`PASS parts by time: cost per row ${slow.join(' ')}; fixed 1.6 s ${fixed.join(' ')}; fixed 6 s ${above.join(' ')}`)
}

// ---- a list written again, one row short ----

/**
 * A table without a number of its own reuses its row numbers: written again without its first row, every number holds the
 * next row's unique value, and each row's old holder is the row after it.
 */
async function writtenAgain(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    for (const [rows, most] of [[1_100, { source: 40, follower: 50 }], [5_000, { source: 130, follower: 170 }]]) {
      const { from, to } = await pair(core, fromKind, toKind)
      const put = from.db.prepare("INSERT INTO import_job_row_signatures (job_id, signature, row_number) VALUES ('job', ?, ?)")
      const analyse = (first) => { from.db.exec("BEGIN; DELETE FROM import_job_row_signatures WHERE job_id = 'job'"); for (let i = first; i <= rows; i += 1) put.run(`cream ${i}`, i); from.db.exec('COMMIT') }
      analyse(1)
      await applied(core, from, to, 'first analysis')
      analyse(2)
      const calls = { source: 0, follower: 0 }
      const counted = (end, name) => {
        const count = (driver) => driver && { ...driver, kind: driver.kind, atomic: (stmts, options) => { calls[name] += 1; return driver.atomic(stmts, options) } }
        return { ...end, driver: count(end.driver), loader: count(end.loader) }
      }
      await applied(core, counted(from, 'source'), counted(to, 'follower'), `${toKind}, ${rows} rows written again`, {}, most)
      equalSides(core, from.db, to.db, 'written again')
      console.log(`PASS ${fromKind} to ${toKind}: ${rows} rows written again without the first: ${calls.source} calls to the source, ${calls.follower} to the follower`)
    }
  }
}

/** An insert that is ignored raises the source's automatic number and logs nothing. */
async function ignoredInsert(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    const { from, to } = await pair(core, fromKind, toKind)
    from.db.exec("INSERT INTO categories(name) VALUES ('once')")
    await applied(core, from, to, 'base')
    from.db.exec("INSERT INTO categories(name) VALUES ('once') ON CONFLICT DO NOTHING")
    const numbers = () => [from, to].map((end) => Number(end.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'categories'").get().seq))
    const [theirs, mine] = numbers()
    assert.ok(theirs > mine, 'the fixture raises the number')
    assert.equal((await apply(core, from, to)).whole, true)
    assert.deepEqual(numbers(), [theirs, mine], 'an ordinary empty beat does not ask')
    assert.equal((await apply(core, from, to, { check: 'count' })).whole, true)
    equalSides(core, from.db, to.db, 'ignored insert')
  }
  console.log('PASS an ignored insert: the counting beat writes the number that differs')
}

// ---- rules that hold the follower honest, each with the case that needs it ----

/** The shop's rules off the source, for writes the shop does not make today. */
const noRules = async (core, from) => { for (const trigger of await core.shopTriggers(from.driver)) if (trigger.cls !== 'search') from.db.exec(`DROP TRIGGER "${trigger.name}"`) }
/** The columns a row of the table cannot do without. */
const needed = (db, table) => db.prepare(`PRAGMA table_info("${table}")`).all().filter((column) => column.notnull && column.dflt_value === null && !column.pk)

/** One row a part, and as many calls as it takes; a chain that does not end is a failure. */
async function inOnes(core, from, to, label) {
  for (let call = 0; call < 30; call += 1) {
    const result = await onePart(core, from, to, 1)
    if (result.whole) return equalSides(core, from.db, to.db, label)
  }
  assert.fail(`${label}: not whole after 30 calls`)
}

/** The first filling says whole only when every link holds. */
async function brokenFirstFilling(core) {
  const { from } = await pair(core, 'd1', 'turso')
  from.db.exec("PRAGMA foreign_keys = OFF; INSERT INTO user_notes(user_id, content) VALUES (123456, 'x'); PRAGMA foreign_keys = ON")
  const to = await follow(core, from.db, 'turso')
  nameRows(core, from.db)
  const result = await apply(core, from, to)
  assert.deepEqual([result.stopped, result.whole], [{ code: 'link_broken', table: 'user_notes' }, false], 'a broken link in the first filling')
  console.log('PASS a first filling with a broken link stops by name and is not whole')
}

async function otherColumns(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  from.db.exec("ALTER TABLE categories ADD COLUMN zz_new TEXT; INSERT INTO categories(name, zz_new) VALUES ('with a new column', 'value')")
  const result = await apply(core, from, to)
  assert.deepEqual([result.stopped, result.whole], [{ code: 'schema_differs', table: 'categories' }, false], 'a column more on the source')
  console.log('PASS columns that differ between the sides stop by name')
}

/** A device is taken off the list and an older entry of it put back: only the condition's column changes. */
async function onlyTheCondition(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  const columns = needed(from.db, 'shop_devices').filter((column) => column.name !== 'device_id')
  const put = (id, unmarked) => from.db.exec(`INSERT INTO shop_devices(id, device_id, unmarked_at${columns.map((column) => `, ${column.name}`).join('')}) VALUES (${id}, 'till', ${unmarked}${columns.map((column) => (/INT/i.test(column.type) ? ', 1' : ", 'x'")).join('')})`)
  put(1, "'2026-01-01'")
  put(2, 'NULL')
  await applied(core, from, to, 'base')
  const text = from.db.prepare('PRAGMA table_info(shop_devices)').all().find((column) => /TEXT/i.test(column.type) && !['device_id', 'unmarked_at'].includes(column.name)).name
  from.db.exec(`UPDATE shop_devices SET ${text} = 'touched' WHERE id = 1; UPDATE shop_devices SET unmarked_at = '2026-01-02' WHERE id = 2; UPDATE shop_devices SET unmarked_at = NULL WHERE id = 1`)
  await inOnes(core, from, to, 'the row that enters the partial key')
  console.log('PASS a row that enters a partial key by the column of its condition alone')
}

/** Two day shifts of one branch trade days beside a shift that has no branch. */
async function keyWithCoalesce(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  await noRules(core, from)
  const put = (id, branch, day) => from.db.exec(`INSERT INTO shift_sessions(id, shift_code, user_id, branch_id, business_date, opened_at, scope_mode) VALUES (${id}, 'C-${id}', 1, ${branch}, '${day}', 'x', 'shop_wide')`)
  put(1, 'NULL', '2031-03-01')
  put(2, 7, '2031-03-01')
  put(3, 7, '2031-03-02')
  await applied(core, from, to, 'base')
  from.db.exec("UPDATE shift_sessions SET business_date = 'tmp' WHERE id = 2; UPDATE shift_sessions SET business_date = '2031-03-01' WHERE id = 3; UPDATE shift_sessions SET business_date = '2031-03-02' WHERE id = 2")
  await inOnes(core, from, to, 'shifts that trade days')
  console.log('PASS rows pass a key with coalesce in it without parking by NULL')
}

/** A parent with a text key gets another one, its child goes along; the part ends between the two. */
async function textKeyedParent(core) {
  const { from, to } = await pair(core, 'turso', 'd1')
  await noRules(core, from)
  from.db.exec('PRAGMA foreign_keys = ON')
  from.db.exec(`INSERT INTO product_conflict_merge_runs(id, actor_id, request_id, request_digest, manifest_version, manifest_digest, request_json) VALUES ('old', 901, 'r', 'd', 1, 'm', '{}')`)
  from.db.exec(`INSERT INTO product_conflict_merge_run_cases(run_id, ordinal, case_key, keeper_product_id, merged_product_id, expected_state_digest, operation_id) VALUES ('old', 0, 'k', 2, 3, 'd', 'op')`)
  await applied(core, from, to, 'base')
  from.db.exec("BEGIN; PRAGMA defer_foreign_keys = ON; UPDATE product_conflict_merge_runs SET id = 'new'; UPDATE product_conflict_merge_run_cases SET run_id = 'new'; COMMIT")
  await inOnes(core, from, to, 'a parent with another text key')
  console.log('PASS the children of a parent whose text key changes come along')
}

/** More log lines than a part lists with itself: every unfinished row is named all the same. */
async function longTailListed(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  many(from.db, 2_500, 'long')
  await onePart(core, from, to, 5)
  assert.equal((await core.unfinishedRows(to.driver)).rows.length, 2_500 - 5 + 5, 'every row of a tail over 2,000 lines is listed')
  await applied(core, from, to, 'long tail')
  equalSides(core, from.db, to.db, 'long tail')
  console.log('PASS a tail of 2,500 lines is listed whole before its first part')
}

async function ownFlagInTheWay(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  const next = Number(from.db.prepare('SELECT max(rowid) + 1 AS n FROM system_flags').get().n)
  to.db.exec(`UPDATE _move_route SET apply_pass = 1; INSERT INTO system_flags(rowid, key, value) VALUES (${next}, 'core_invariants_build', 'mine'); UPDATE _move_route SET apply_pass = 0`)
  from.db.exec(`INSERT INTO system_flags(rowid, key, value) VALUES (${next}, 'flag_a', 1)`)
  await applied(core, from, to, "the follower's own flag makes room")
  equalSides(core, from.db, to.db, 'own flag')
  console.log("PASS a flag of the follower's own on a wanted number makes room")
}

/** A row that gets a number past the counter raises the follower's counter, which the source's did not move. */
async function renumberedRow(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  from.db.exec("UPDATE categories SET id = id + 5000 WHERE name = 'kept'")
  await applied(core, from, to, 'a changed row number')
  equalSides(core, from.db, to.db, 'changed row number')
  console.log('PASS a changed row number leaves the automatic numbers equal')
}

/**
 * The same list, and a follower that refuses a transaction of more than 1,500 statements: the chain has to get through
 * in parts, not as one, whatever the size of a row.
 */
async function chainRefused(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    for (const [pad, most] of [['', { source: 40, follower: 50 }], ['x'.repeat(4_000), { source: 220, follower: 280 }]]) {
      const { from, to } = await pair(core, fromKind, toKind)
      const put = from.db.prepare("INSERT INTO import_job_row_signatures (job_id, signature, row_number) VALUES ('job', ?, ?)")
      const analyse = (first) => { from.db.exec("BEGIN; DELETE FROM import_job_row_signatures WHERE job_id = 'job'"); for (let i = first; i <= 1_100; i += 1) put.run(`cream ${i} ${pad}`, i); from.db.exec('COMMIT') }
      analyse(1)
      await applied(core, from, to, 'first analysis')
      analyse(2)
      const calls = { source: 0, follower: 0, refused: 0 }
      const counted = (end, name) => through(end, async (driver, stmts, options) => {
        calls[name] += 1
        if (name === 'follower' && writes(stmts) && stmts.length > 1_500) { calls.refused += 1; throw refusal(core, 'unknown') }
        return driver.atomic(stmts, options)
      })
      await applied(core, counted(from, 'source'), counted(to, 'follower'), `${toKind}, a chain that may not be one transaction`, {}, most)
      equalSides(core, from.db, to.db, 'chain refused')
      console.log(`PASS ${fromKind} to ${toKind}: 1,100 rows${pad ? ' of 4 KB' : ''} written again, at most 1,500 statements a transaction: ${calls.source} and ${calls.follower} calls, ${calls.refused} refused`)
    }
  }
}

/**
 * A part grows past the size asked for when one row takes thousands of children with it. Refused, the size still comes
 * down to one row and the call ends by name.
 */
async function grownPartRefused(core) {
  const { from, to } = await pair(core, 'turso', 'd1')
  from.db.exec("INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (8802, 'much', 'Much', 'x', '{}', 1)")
  from.db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) INSERT INTO user_notes(user_id, content) SELECT 8802, 'n' || i FROM n")
  await applied(core, from, to, 'base')
  // The user's own line comes first, so even a part of one row takes every child along.
  from.db.exec("PRAGMA foreign_keys = ON; UPDATE users SET name = 'Going' WHERE id = 8802; DELETE FROM users WHERE id = 8802")
  await onClock(async (pass, now) => {
    let tried = 0
    const refusing = through(to, async (driver, stmts, options) => {
      if (writes(stmts)) { tried += 1; pass(1_000); if (stmts.length > 1_500) throw refusal(core, 'unknown') }
      return driver.atomic(stmts, options)
    })
    const result = await apply(core, from, refusing, { untilMs: now() + 60_000 })
    assert.ok(tried <= 12, `writes tried: ${tried}`)
    assert.equal(result.stopped?.code, 'refused_unknown', JSON.stringify(result))
    assert.equal(storedSize(to), '1', 'the size asked for came down to one row')
    console.log(`PASS a part grown to 3,000 rows and refused: ${tried} writes, then it stops by name`)
  })
}

/** A holder that no later line names, on a follower changed by hand: parked it would keep the mark for good. */
async function holderNotNamedAgain(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  for (let i = 1; i <= 6; i += 1) from.db.exec(`INSERT INTO categories(name) VALUES ('held ${i}')`)
  await applied(core, from, to, 'base')
  // By hand on the follower: row 2 holds the new name of row 1, row 3 the name of row 2, and so on: each is found only
  // after the one before it, and the source's log names none of them.
  to.db.exec('UPDATE _move_route SET apply_pass = 1')
  to.db.exec("UPDATE categories SET name = 'new name' WHERE name = 'held 2'")
  for (let i = 3; i <= 6; i += 1) to.db.exec(`UPDATE categories SET name = 'held ${i - 1}' WHERE name = 'held ${i}'`)
  to.db.exec('UPDATE _move_route SET apply_pass = 0')
  from.db.exec("UPDATE categories SET name = 'new name' WHERE name = 'held 1'")
  await applied(core, from, to, 'healed')
  equalSides(core, from.db, to.db, 'a holder healed')
  console.log('PASS a holder that no later line names is taken along and healed, however late it is found')
}

/** A link whose parent is never found, with the source written each time: the part is given up by name. */
async function neverReady(core) {
  const { from, to } = await pair(core, 'd1', 'd1')
  from.db.exec("INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (8801, 'gone', 'Gone', 'x', '{}', 1)")
  from.db.exec("INSERT INTO user_notes(user_id, content) VALUES (8801, 'a')")
  let later = 0
  const moving = through(from, async (driver, stmts, options) => {
    const answer = await driver.atomic(stmts, options)
    // The question for the parents alone: none is there, and something was written since.
    if (stmts.length > 1 && /max\(seq\)/.test(stmts[0].sql) && stmts.slice(1).every((one) => /^WITH n\(/.test(one.sql))) {
      later += 1
      return [{ ...answer[0], rows: [{ seq: Number(answer[0].rows[0].seq) + later }] }, ...answer.slice(1).map((one) => ({ ...one, rows: [] }))]
    }
    return answer
  })
  const result = await apply(core, moving, to)
  assert.deepEqual(result.stopped, { code: 'part_never_ready', table: 'user_notes' })
  console.log(`PASS a part that is never ready is given up after ${later} rounds, by name`)
}

/** Reading more than 300 rows takes 10 s and ends without an answer: the time since the round began makes the part smaller. */
async function slowRead(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  many(from.db, 1_000, 'read')
  await onClock(async (pass, now) => {
    let lost = 0
    const slow = through(from, async (driver, stmts, options) => {
      const answer = await driver.atomic(stmts, options)
      if (stmts.some((one) => /FROM "categories" WHERE/.test(one.sql) && JSON.parse(one.args[0]).length > 300)) { pass(10_000); lost += 1; throw refusal(core, 'network') }
      return answer
    })
    await applied(core, slow, to, 'reads out of time')
    assert.ok(lost > 0 && lost <= 4, `reads out of time: ${lost}`)
    equalSides(core, from.db, to.db, 'slow reads')
    console.log(`PASS a read out of time makes the part smaller: ${lost} lost, then all 1,000 rows`)
  })
}

// ---- a side opened while a part is prepared; what is never taken along ----

/** The follower is opened, or its gates come off, after it was read and before its transaction. */
async function openedBetween(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    for (const [name, make, unmake] of [
      ['opened', "UPDATE _move_route SET phase = 'live'", "UPDATE _move_route SET phase = 'follower'"],
      ['opened by hand', 'UPDATE _move_route SET gen = 2', 'UPDATE _move_route SET gen = 1'],
      ['gates off', "UPDATE _move_state SET value = '0' WHERE key = 'gated'", "UPDATE _move_state SET value = '1' WHERE key = 'gated'"],
    ]) {
      const { from, to } = await pair(core, fromKind, toKind)
      from.db.exec("INSERT INTO categories(name) VALUES ('between')")
      const state = () => [contents(core, to.db), positionOf(to.db)]
      const before = state()
      let done = false
      const late = (driver) => driver && { ...driver, kind: driver.kind, atomic: (stmts, options) => { if (!done && stmts.some((one) => one.sql.includes('apply_pass=1'))) { done = true; to.db.exec(make) } return driver.atomic(stmts, options) } }
      const result = await apply(core, from, { ...to, driver: late(to.driver), loader: late(to.loader) })
      assert.ok(done)
      assert.equal(result.stopped?.code, 'follower_changed', `${toKind} ${name}: ${JSON.stringify(result)}`)
      to.db.exec(unmake)
      assert.deepEqual(state(), before, `${toKind} ${name}: nothing written`)
    }
  }
  console.log('PASS a follower opened, gen raised or ungated between the read and the write is not written')
}

/** The daily quota counts and a side's own flags stay its own, also when the log names them. */
async function leftOut(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  const own = (db, name) => db.exec(`UPDATE _move_route SET apply_pass = 1; INSERT OR REPLACE INTO system_flags(rowid, key, value) VALUES (777001, 'core_invariants_build', '${name}'); INSERT OR REPLACE INTO quota_usage(rowid, resource, window_key, used) VALUES (777002, 'r', '${name}', 1); UPDATE _move_route SET apply_pass = 0`)
  own(from.db, 'source')
  own(to.db, 'follower')
  from.db.exec("INSERT INTO _move_log(tbl, rid) VALUES ('system_flags', 777001), ('quota_usage', 777002)")
  const mine = () => [to.db.prepare('SELECT value FROM system_flags WHERE rowid = 777001').get().value, to.db.prepare('SELECT window_key FROM quota_usage WHERE rowid = 777002').get().window_key]
  await applied(core, from, to, 'left out')
  assert.deepEqual(mine(), ['follower', 'follower'], 'what is each side\'s own was not taken along')
  console.log('PASS quota counts and a side\'s own flags are left as they are')
}

// ---- opening, slow follower, private values ----

async function opening(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  const live = await core.shopTriggers(from.driver)
  const count = live.length
  const problems = async () => (await core.openingProblems(to.driver, live)).join()
  const guarded = async () => to.driver.atomic([await core.openingGuard(to.driver, count)])
  assert.equal(await problems(), '')
  const guard = await core.openingGuard(to.driver, count)
  await to.driver.atomic([guard])
  const [one] = (await core.shopTriggers(to.driver)).filter((trigger) => trigger.cls === 'gated')
  const emptied = one.sql.replace(/\bBEGIN\b[\s\S]*\bEND\b/i, 'BEGIN SELECT 1; END')
  const put = (sql) => `DROP TRIGGER "${one.name}"; ${sql}`
  const faults = [
    ['a shop trigger missing', `DROP TRIGGER "${one.name}"`, one.sql, `trigger_missing:${one.name}`],
    ['a shop trigger too many', 'CREATE TRIGGER zz_extra AFTER INSERT ON categories BEGIN SELECT 1; END', 'DROP TRIGGER zz_extra', 'trigger_extra:zz_extra'],
    ['the gate off one', put(core.ungate(one.sql)), put(one.sql), `trigger_text:${one.name}`],
    ['an emptied body behind the gate', put(emptied), put(one.sql), `trigger_text:${one.name}`],
    ['apply_pass left at 1', 'UPDATE _move_route SET apply_pass = 1', 'UPDATE _move_route SET apply_pass = 0', 'apply_pass'],
    ['half a tail', "INSERT INTO _move_tail VALUES('sales', 1)", 'DELETE FROM _move_tail', 'not_whole'],
  ]
  for (const [name, make, unmake, expected] of faults) {
    to.db.exec(make)
    assert.ok((await problems()).includes(expected), `${name}: ${await problems()}`)
    // The guard compares the side with itself: an emptied body is the list's business.
    if (name !== 'an emptied body behind the gate') await assert.rejects(to.driver.atomic([guard]), undefined, `${name}: the opening transaction fails`)
    to.db.exec(unmake)
  }
  // A capture trigger is the list's business alone: the transaction that opens does not look for it.
  const capture = to.db.prepare("SELECT sql FROM sqlite_master WHERE name = '_move_u_sales'").get().sql
  to.db.exec('DROP TRIGGER _move_u_sales')
  assert.match(await problems(), /capture:/)
  to.db.exec(capture)
  assert.equal(await problems(), '')
  await guarded()
  equalSides(core, from.db, to.db, 'opening')
  console.log('PASS opening: a missing, extra, ungated or emptied trigger, apply_pass and half a tail are refused')
}

/** The bodies of a table's CHECK( ... ) clauses, texts in quotes blanked. */
function checkClauses(sql) {
  const text = sql.replace(/--[^\n]*/g, ' ').replace(/'(?:[^']|'')*'/g, "''")
  return [...text.matchAll(/\bCHECK\s*\(/gi)].map((match) => {
    const start = match.index + match[0].length
    let depth = 1
    let at = start
    for (; at < text.length && depth; at += 1) {
      if (text[at] === '(') depth += 1
      else if (text[at] === ')') depth -= 1
    }
    return text.slice(start, at - 1)
  })
}

/** Every unique key of the schema: its old holder takes a value its columns allow. The keys that cannot are named. */
async function parkedValues(core) {
  const db = migrated()
  const driver = core.createD1Driver(d1Over(db))
  const rows = master(db)
  const names = core.planSchema(rows).tables.filter((table) => !table.virtual).map((table) => table.name)
  const tables = await core.loadTables(driver, names)
  const never = []
  const refused = []
  let written = 0
  for (const table of tables) {
    const own = rows.filter((row) => row.tbl_name === table.name && row.sql && (row.type === 'table' || (row.type === 'index' && /^\s*CREATE\s+UNIQUE/i.test(row.sql))))
    // A CHECK that ties the parked column to another one shows only with the other at the value it names.
    const fillers = ['a', ...new Set([...own.map((row) => row.sql).join(' ').matchAll(/'((?:[^']|'')+)'/g)].map((match) => match[1]))]
    for (const key of table.keys) {
      if (!key.park) { never.push(`${table.name}(${key.exprs.join(',')})`); continue }
      for (const filler of fillers) {
        const fresh = new DatabaseSync(':memory:')
        fresh.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = 1')
        for (const row of own.sort((a, b) => (a.type === 'table' ? -1 : 1) - (b.type === 'table' ? -1 : 1))) fresh.exec(row.sql)
        const columns = fresh.prepare(`PRAGMA table_info("${table.name}")`).all()
        const primary = columns.filter((column) => column.pk)
        const values = columns.filter((column) => !(primary.length === 1 && column === primary[0] && /^INTEGER$/i.test(column.type)))
        const value = (column) => (/INT/i.test(column.type) ? '5' : /REAL|NUM|DEC|FLOA/i.test(column.type) ? '1.5' : /BLOB/i.test(column.type) ? "x'00'" : `'${filler}'`)
        const put = (nulled) => fresh.exec(`INSERT INTO "${table.name}"(${values.map((column) => `"${column.name}"`)}) VALUES(${values.map((column) => (column.name === nulled ? 'NULL' : value(column)))})`)
        put(null)
        const rid = fresh.prepare(`SELECT ${table.rid} AS r FROM "${table.name}"`).get().r
        // A row that differs only in having no value there, where the table takes one: the parked row must not collide.
        try { put(key.park.column) } catch {}
        fresh.exec('PRAGMA ignore_check_constraints = 0')
        try {
          fresh.exec(`UPDATE "${table.name}" SET "${key.park.column}" = ${key.park.value} WHERE ${table.rid} = ${rid}`)
          written += 1
        } catch (error) {
          refused.push(`${table.name}.${key.park.column} = ${key.park.value}: ${error.message}`)
        }
        fresh.close()
      }
    }
  }
  assert.deepEqual([...new Set(refused)], [], 'every parked value can be written into a row')
  console.log(`PASS unique keys: ${tables.reduce((n, table) => n + table.keys.length, 0)} of the schema, ${written} parked writes; cannot be parked (${never.length}): ${never.join(' ')}`)
}

/**
 * A unique key on a computed value with a condition: the holder is found by the computed value and freed, and a row with
 * the same values outside the condition is left alone.
 */
async function partialAndComputedKeys(core) {
  for (const [fromKind, toKind] of [['d1', 'turso'], ['turso', 'd1']]) {
    const { from, to } = await pair(core, fromKind, toKind)
    const label = `${fromKind} to ${toKind}`
    const session = (id, scope) => from.db.exec(`INSERT INTO shift_sessions(id, shift_code, user_id, business_date, opened_at, closed_at, scope_mode) VALUES (${id}, 'MOVE-${id}', 880001, '2031-01-01', '2031-01-01T01:00:00Z', '2031-01-01T02:00:00Z', '${scope}')`)
    session(9201, 'per_account')
    session(9202, 'shop_wide')
    await applied(core, from, to, `${label}: two sessions`)
    from.db.exec("UPDATE shift_sessions SET business_date = '2031-01-02' WHERE id = 9201")
    session(9203, 'per_account')
    await applied(core, from, to, `${label}: the day passes to another session`)
    equalSides(core, from.db, to.db, `${label}: partial key on a computed value`)
    console.log(`PASS ${label}: a partial unique key on a computed value passes between rows; a row outside its condition stays`)
  }
}

/** What a follower looks up for every written row is answered from an index, not by reading the table. */
async function lookupsUseIndexes(core) {
  const db = migrated()
  const rows = master(db)
  const names = core.planSchema(rows).tables.filter((table) => !table.virtual).map((table) => table.name)
  const tables = await core.loadTables(core.createD1Driver(d1Over(db)), names)
  const read = []
  for (const table of tables) {
    const columns = [table.rid, ...table.columns.map((column) => `"${column}"`)]
    for (const key of table.keys) {
      const condition = key.where ? ` WHERE ${key.where}` : ''
      const sql = `WITH n(${columns}) AS (VALUES(${columns.map(() => 'NULL')})) SELECT 1 FROM "${table.name}" WHERE ${core.matching(key.exprs, key.exprs, condition)}${key.where ? ` AND (${key.where})` : ''}`
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail)
      if (plan.some((detail) => detail.startsWith(`SCAN ${table.name}`))) read.push(`${table.name}(${key.exprs.join(',')})`)
    }
  }
  // The one is the key on a constant, over a table of a few rows.
  assert.deepEqual(read, ['branch_cutovers((1))'])
  console.log('PASS the holder of every unique value but one is found through an index')
}

/** Each statement of the follower takes `perStatement` ms of a false clock; past 5 s the transaction is refused whole. */
/** The test's clock, and a follower driver and loader through `each`. */
async function onClock(run) {
  const real = Date.now
  let clock = real()
  Date.now = () => clock
  try { return await run((ms) => { clock += ms }, () => clock) } finally { Date.now = real }
}
const through = (end, each) => {
  const wrap = (driver) => driver && { ...driver, kind: driver.kind, independent: (stmts) => driver.independent(stmts), atomic: (stmts, options) => each(driver, stmts, options) }
  return { ...end, driver: wrap(end.driver), loader: wrap(end.loader) }
}
const writes = (stmts) => stmts.some((one) => one.sql.includes('apply_pass=1'))
const inserted = (stmts) => stmts.filter((one) => /^INSERT INTO "categories"/.test(one.sql)).length
const many = (db, n, tag) => { db.exec('BEGIN'); for (let i = 0; i < n; i += 1) db.exec(`INSERT INTO categories(name) VALUES ('${tag} ${i}')`); db.exec('COMMIT') }
const storedSize = (to) => to.db.prepare("SELECT value FROM _move_state WHERE key='part'").get()?.value
const refusal = (core, code) => new core.SqlError({ code, retryable: false, raw: `refused: ${code}` })

async function slowFollower(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  many(from.db, 300, 'slow')
  await onClock(async (pass, now) => {
    const sizes = []
    const refused = []
    const slow = (perStatement) => through(to, async (driver, stmts, options) => {
      if (writes(stmts)) {
        pass(stmts.length * perStatement)
        if (stmts.length * perStatement > 5000) { refused.push(inserted(stmts)); throw refusal(core, 'outcome_unknown') }
        sizes.push(inserted(stmts))
      }
      return driver.atomic(stmts, options)
    })
    const result = await apply(core, from, slow(60), { untilMs: now() + 3_600_000 })
    assert.equal(result.stopped, undefined, JSON.stringify(result.stopped))
    assert.equal(result.whole, true)
    assert.ok(sizes.length + refused.length <= 20, `writes tried: ${sizes.length + refused.length}`)
    assert.ok(refused.length > 0 && new Set(refused).size === refused.length, `never twice over the limit at one size (${refused})`)
    assert.equal(sizes.reduce((a, b) => a + b, 0), 300, 'nothing lost or doubled')
    equalSides(core, from.db, to.db, 'slow follower')
    from.db.exec("INSERT INTO categories(name) VALUES ('one too slow')")
    const once = await apply(core, from, slow(2000), { untilMs: now() + 3_600_000 })
    assert.deepEqual(once.stopped, { code: 'answer_lost', table: 'categories' }, 'one row refused once')
    const twice = await apply(core, from, slow(2000), { untilMs: now() + 3_600_000 })
    assert.deepEqual(twice.stopped, { code: 'answer_lost', table: 'categories' }, 'twice within ten minutes is not too slow yet')
    pass(10 * 60_000)
    const late = await apply(core, from, slow(2000), { untilMs: now() + 3_600_000 })
    assert.deepEqual(late.stopped, { code: 'row_too_slow', table: 'categories' }, 'and ten minutes after the first')
    console.log(`PASS slow follower: refused at ${refused.slice(0, -2).join(', ')} rows, then ${sizes.length} parts of at most ${Math.max(...sizes)}; one row refused in two calls stops as too slow only ten minutes later`)
  })
}

/** Writes that hang: the size comes down, the call keeps its time, and it goes up again afterwards. */
async function stalledWrites(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  many(from.db, 2_000, 'stall')
  await onClock(async (pass, now) => {
    let stalled = true
    let tried = 0
    const sizes = []
    const slow = through(to, async (driver, stmts, options) => {
      if (writes(stmts)) {
        tried += 1
        pass(stalled ? 10_000 : 30)
        if (stalled) throw refusal(core, 'outcome_unknown')
        sizes.push(inserted(stmts))
      }
      return driver.atomic(stmts, options)
    })
    const began = now()
    const result = await apply(core, from, slow, { untilMs: began + 60_000 })
    assert.deepEqual(result.stopped, { code: 'answer_lost', table: null })
    assert.ok(now() - began <= 70_000, `the call ends with its time (${now() - began} ms)`)
    const down = Number(storedSize(to))
    assert.ok(down > 1 && down < 20, `a size that came down (${down})`)
    stalled = false
    await applied(core, from, slow, 'after the stall')
    assert.ok(Math.max(...sizes) === 500, `and up again (${sizes.join(' ')})`)
    equalSides(core, from.db, to.db, 'stalled writes')
    assert.ok(tried <= 25, `writes tried: ${tried}`)
    console.log(`PASS writes hang: down to ${down} rows within the call's time, afterwards ${sizes.join(' ')}`)
  })
}

/** Every refusal that size can cause makes the part smaller, whatever its words; a guard or a busy database does not. */
async function refusedSizes(core) {
  for (const [fromKind, toKind, code] of [['d1', 'turso', 'unknown'], ['d1', 'turso', 'too_large'], ['turso', 'd1', 'cpu']]) {
    const { from, to } = await pair(core, fromKind, toKind)
    many(from.db, 300, code)
    const tried = []
    const refusing = through(to, async (driver, stmts, options) => {
      const rows = inserted(stmts)
      if (rows) tried.push(rows)
      if (rows > 100) throw refusal(core, code)
      return driver.atomic(stmts, options)
    })
    await applied(core, from, refusing, `refused with ${code}`)
    equalSides(core, from.db, to.db, code)
    assert.deepEqual(tried.slice(0, 3), [300, 150, 75], tried.join(' '))
    assert.ok(tried.length <= 12, `writes tried: ${tried.join(' ')}`)
  }
  for (const code of ['guard', 'constraint', 'quota_blocked', 'busy']) {
    const { from, to } = await pair(core, 'd1', 'turso')
    many(from.db, 60, code)
    const refusing = through(to, async (driver, stmts, options) => { if (writes(stmts)) throw refusal(core, code); return driver.atomic(stmts, options) })
    const result = await apply(core, from, refusing)
    assert.ok(result.stopped && storedSize(to) === undefined, `${code}: ${JSON.stringify(result.stopped)}, size ${storedSize(to)}`)
  }
  console.log('PASS refusals: unknown, too large and CPU make the part smaller; guard, constraint, quota and busy do not')
}

/** Rows are asked for their sizes first; an answer that is still refused as too large brings the part down. */
async function largeReads(core) {
  const { from, to } = await pair(core, 'turso', 'd1')
  const put = from.db.prepare("INSERT INTO undo_snapshots(id, kind, payload_json) VALUES (?, 'x', ?)")
  const text = `{"a":"${'x'.repeat(40_000)}"}`
  for (let i = 0; i < 120; i += 1) put.run(70_000 + i, text)
  let limit = 10
  let largest = 0
  let refused = 0
  const limited = through(from, async (driver, stmts, options) => {
    const answer = await driver.atomic(stmts, options)
    const size = JSON.stringify(answer.map((one) => one.rows)).length / 1048576
    if (size > limit) { refused += 1; throw refusal(core, 'too_large') }
    largest = Math.max(largest, size)
    return answer
  })
  const first = await apply(core, limited, to, { untilMs: 0 })
  assert.deepEqual([first.stopped, refused], [undefined, 0], 'nothing over 10 MB is asked')
  assert.ok(first.rows > 0 && first.rows <= 6, `${first.rows} rows in the first part: what is written stays under 256 KB`)
  limit = 0.1
  await applied(core, limited, to, 'under a limit of 100 KB')
  assert.ok(refused > 0 && refused <= 100, `${refused} refusals`)
  equalSides(core, from.db, to.db, 'large reads')
  console.log(`PASS large rows: the first part ${first.rows} rows without a refusal; under a smaller limit ${refused} refusals, all rows through`)
}

async function privateValues(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  const planted = ['Sokha-Planted-Name', '918273.45']
  const said = []
  const quiet = { log: console.log, error: console.error, warn: console.warn }
  const results = []
  for (const key of Object.keys(quiet)) console[key] = (...args) => said.push(args.join(' '))
  try {
    from.db.exec(`INSERT INTO categories(name) VALUES ('${planted[0]}'); INSERT INTO settings(key, value) VALUES ('amount', '${planted[1]}')`)
    // The follower holds the name already, on another number, and the log does not say so: the insert is refused.
    to.db.exec(`UPDATE _move_route SET apply_pass = 1; INSERT INTO categories(id, name) VALUES (90000, '${planted[0]}'); UPDATE _move_route SET apply_pass = 0`)
    to.db.exec("UPDATE _move_state SET value = '1' WHERE key = 'gated'")
    const failing = { kind: 'libsql', independent: (s) => to.driver.independent(s), atomic: async (s, o) => { if (s.some((one) => /^INSERT INTO "categories"/.test(one.sql))) throw new core.SqlError({ code: 'constraint', retryable: false, raw: `UNIQUE constraint failed: ${planted.join(' ')}` }); return to.driver.atomic(s, o) } }
    results.push(await apply(core, from, { ...to, driver: failing, loader: failing }))
    results.push(await apply(core, from, { ...to, driver: { ...failing, atomic: async () => { throw new core.SqlError({ code: 'unknown', retryable: false, raw: planted.join(' ') }) } } }))
  } finally { Object.assign(console, quiet) }
  assert.deepEqual(results.map((result) => result.stopped), [{ code: 'refused_constraint', table: null }, { code: 'refused_unknown', table: null }])
  for (const value of planted) assert.ok(!`${JSON.stringify(results)} ${said.join(' ')}`.includes(value), 'no value of a row in an answer or a log line')
  console.log('PASS a planted name and amount appear in no answer and no log line')
}

// ---- controls: a broken copy must fail the check named for it ----

/** `word` is what the check must say when it catches the broken copy: any other error is not a catch. */
async function mustFail(name, changes, check, word) {
  const broken = await loadMove(changes)
  const quiet = console.log
  let failed = null
  console.log = () => {}
  try { await check(broken) } catch (error) { failed = error } finally { console.log = quiet }
  assert.ok(failed, `mutant "${name}" passed ${check.name}`)
  const said = `${failed.message} ${JSON.stringify(failed.actual) ?? ''}`
  assert.ok(said.includes(word), `mutant "${name}" fails ${check.name} for another reason than "${word}": ${said.slice(0, 400)}`)
  console.log(`PASS control: mutant "${name}" fails ${check.name}: ${word}`)
}

/** The shop's own triggers left as they are while the follower applies: it must be refused or differ. */
async function originalTriggers(core) {
  const { from, to } = await pair(core, 'd1', 'turso')
  to.db.exec("UPDATE _move_route SET phase = 'follower'")
  to.db.prepare('SELECT 1').get()
  for (const trigger of await core.shopTriggers(to.driver)) if (trigger.cls === 'gated') to.db.exec(`DROP TRIGGER "${trigger.name}"; ${core.ungate(trigger.sql)}`)
  writeShapes(from.db, 1)
  const result = await apply(core, from, to)
  let same = !result.stopped
  if (same) try { equalSides(core, from.db, to.db, 'original triggers') } catch { same = false }
  assert.ok(!same, 'with the original triggers the follower would be equal, and the gates would be for nothing')
  console.log(`PASS control: with the original triggers the follower is ${result.stopped ? `refused (${result.stopped.code})` : 'different'}`)
}

async function controls() {
  await mustFail('the row is replaced instead of updated', [['moveApply.ts', 'return withRow(table, row, `UPDATE ${quoteIdent(table.name)} SET (${columns}) = (SELECT ${columns} FROM n) WHERE ${table.rid} = ${row.rid}`)',
    "const insert = insertStmt(table.name, table.rid, table.columns, row)\n  return columns ? { ...insert, sql: insert.sql.replace('INSERT INTO', 'INSERT OR REPLACE INTO') } : insert"]], partsLinksAndHeldValues, "traded names")
  await mustFail('nothing is parked', [['moveApply.ts', 'else if (key.park) parks.push(', 'else if (key.park) void (']], partsLinksAndHeldValues, "refused_constraint")
  await mustFail('no parents or children are taken along', [['moveApply.ts', 'enforced ? writes : []) {\n    for (const link', 'false ? writes : []) {\n    for (const link']], partsLinksAndHeldValues, "user_notes")
  await mustFail('the list is never stored', [['moveApply.ts', '(unlisted ? [] : listTail(moment.later, listFrom as number))', '([])']], partsLinksAndHeldValues, "not whole between parts")
  await mustFail('the position is not checked in the transaction', [['moveApply.ts', 'AND gen=${gen} AND position=${position})', 'AND gen=${gen})']], twoRunners, "refused_constraint")
  await mustFail('a new log number counts as read', [['moveApply.ts', 'if (!wanted.get(entry.tbl)?.has(entry.rid)) break', 'if (!wanted.has(entry.tbl)) break']], fillingUnderWrites, "filled under writes")
  await mustFail('a parent that just went counts as a broken link', [['moveApply.ts', 'if (int(parents[0][0].seq) === moment) throw', 'if (moment) throw']], partsLinksAndHeldValues, "link_broken")
  await mustFail('a rewritten log is not noticed', [['moveApply.ts', "throw new Stop('source_log_changed')", 'void 0']], stops, "source_log_changed")
  await mustFail('no link check after parts', [['moveApply.ts', "if (broken) throw new Stop('link_broken', String(broken.name))", 'void broken']], brokenLink, "link_broken")
  await mustFail('the gate is off the revision and daily-total mark triggers', [['moveTriggers.ts', 'export const textOnFollower = (trigger: ShopTrigger): string => (trigger.cls ===', 'export const textOnFollower = (trigger: ShopTrigger): string => (!/^(sales_daily_mark|sale_revision)/.test(trigger.name) && trigger.cls ===']], dailyTotals, "the stored day")
  await mustFail('letters are counted instead of bytes', [['moveApply.ts', 'encoder.encode(value).length', '(encoder && value.length)']], limitsAndSizes, "a part is cut by bytes")
  await mustFail('no whole check after many rows', [['moveApply.ts', 'unchecked > CHECK_ROWS', 'unchecked < 0']], limitsAndSizes, "more than 10,000 rows")
  await mustFail('the parked column is not written back', [['moveApply.ts', 'parked.has(column) || ', '']], partsLinksAndHeldValues, "a batch key that moved")
  await mustFail('the holders are looked up with IN', [['moveApply.ts', "ours.map((own, i) => `(\${own}) = (SELECT \${theirs[i]} FROM n\${condition})`).join(' AND ')", "`(\${ours}) IN (SELECT \${theirs} FROM n\${condition})`"]], lookupsUseIndexes, "catalog_card_groups")
  await mustFail('the condition of a partial key is forgotten', [['moveApply.ts', 'const also = key.where ? ` AND (${key.where})` : \'\'', "const also = ''"]], partialAndComputedKeys, "partial key on a computed value")
  await mustFail('an empty beat reads the schema', [['moveApply.ts', 'if (result.newest === follower.position && !follower.listed', 'if (result.newest < 0 && !follower.listed']], emptyBeat, "an empty beat asks each side once")
  await mustFail('the size does not follow the time', [['moveApply.ts', 'aim / Math.max(1, ms)', 'aim / aim']], partSizes, "settles under the aim")
  await mustFail('the size is halved for any slow part', [['moveApply.ts', 'Math.max(0.5, aim / Math.max(1, ms))', '(ms > 1500 ? 0.5 : 2)']], partSizes, "settles under the aim")
  await mustFail('only a lost answer makes a part smaller', [['moveApply.ts', "return !['outcome_unknown', 'network'].includes(error.code) || ms >= LATE_MS", "return ['outcome_unknown', 'network'].includes(error.code) && ms >= LATE_MS"]], refusedSizes, "refused with unknown")
  await mustFail('a busy database makes the part smaller', [['moveApply.ts', "'quota_blocked', 'busy', 'overloaded'", "'quota_blocked', 'overloaded'"]], refusedSizes, "busy:")
  await mustFail('a call with no time left goes on trying', [['moveApply.ts', 'if (Date.now() >= options.untilMs) throw stop', 'void stop']], stalledWrites, "answer_lost")
  await mustFail('the sizes are not asked first', [['moveApply.ts', 'if (count <= SIZED_ABOVE) return wanted', 'return wanted']], largeReads, "nothing over 10 MB")
  await mustFail('a source set back is told only by table and row', [['moveApply.ts', ' || String(atPosition?.at) !== anchor.at', '']], stops, "source_log_changed")
  await mustFail('the live side\'s triggers are not all asked for', [['moveApply.ts', 'const problems = live.filter((trigger) => found.get(trigger.name) !== textOnFollower(trigger))', 'const problems = live.filter((trigger) => found.has(trigger.name) && found.get(trigger.name) !== textOnFollower(trigger))']], opening, "a shop trigger missing")
  await mustFail('a trigger too many passes', [['moveApply.ts', '.filter((name) => !known.has(name))', '.filter(() => false)']], opening, "a shop trigger too many")
  await mustFail('the live side\'s texts are not compared', [['moveApply.ts', 'found.get(trigger.name) !== textOnFollower(trigger))', '!found.has(trigger.name))']], opening, "the gate off one")
  await mustFail('a value is parked past a CHECK', [['moveSchema.ts', 'mentioned.every((check) => takesNull(check, column))', 'column']], parkedValues, "CHECK constraint failed")
  await mustFail('NULL moves a row under a partial key', [['moveSchema.ts', 'word(column).test(conditions.replace(', '!word(column).test(column.replace(']], parkedValues, "UNIQUE constraint failed")
  await mustFail('the numbers are not compared on a counting beat', [['moveApply.ts', 'if (stmts.length) await target.atomic', 'if (!stmts.length) await target.atomic']], ignoredInsert, "ignored insert: sqlite_sequence")
  await mustFail('saves that are not logged pass unnoticed', [['moveApply.ts', "if (int(route.apply_pass) !== 0) throw new Stop('source_apply_pass')", 'void 0']], stops, "source_apply_pass")
  await mustFail('a link without a named column is taken for the row number', [['moveSchema.ts', "throw new Stop('link_unnamed', name)", 'void 0']], stops, "link_unnamed")
  await mustFail('the first filling checks no link', [['moveApply.ts', 'const checkLinks = last && !enforced && (follower.listed || firstFill)', 'const checkLinks = last && !enforced && follower.listed']], brokenFirstFilling, "a broken link in the first filling")
  await mustFail('different columns are not noticed', [['moveSchema.ts', "throw new Stop('schema_differs', table.name)", 'void 0']], otherColumns, "a column more on the source")
  await mustFail('only the key columns of a partial key are watched', [['moveApply.ts', 'change) => key.where || differs(one.table, key.columns, change)', 'change) => differs(one.table, key.columns, change)']], onlyTheCondition, "shop_devices")
  await mustFail('NULL is parked inside coalesce', [['moveSchema.ts', "test(exprs.join(' '))", "test('')"]], keyWithCoalesce, "shift_sessions")
  await mustFail('the children of a changed key are not looked up', [['moveApply.ts', 'const leaving = [...deletes, ...moved.filter((change) => differs(table, link.to, change)).map(({ old }) => old)]', 'const leaving = [...deletes]']], textKeyedParent, "product_conflict_merge_runs")
  await mustFail('a long tail is listed with its part only', [['moveApply.ts', 'if (!last && moment.later.length > LIST_ROWS) {', 'if (!last && moment.later.length < 0) {']], longTailListed, "every row of a tail over 2,000 lines")
  await mustFail('an own flag stays on the wanted number', [['moveApply.ts', '...(flags ? [stmt(`UPDATE system_flags SET rowid', '...(!flags && flags ? [stmt(`UPDATE system_flags SET rowid']], ownFlagInTheWay, "own flag makes room")
  await mustFail('a counter past the source is left', [['moveApply.ts', 'if (mine.get(name) === seq && !inserted.has(name)) continue', 'if (mine.get(name) === seq) continue']], renumberedRow, "changed row number: sqlite_sequence")
  await mustFail('no holder is parked and left', [['moveApply.ts', 'grown >= TAKEN_ROUNDS ? position : null', 'null']], writtenAgain, 'part_never_ready')
  await mustFail('a holder is parked that no later line names', [['moveApply.ts', 'return new Set(found.flatMap((rows, i) => rows.map((row) => keyOf(names[i], String(row.rid)))))', 'return new Set(holders.map(({ table, rid }) => keyOf(table.name, rid)))']], holderNotNamedAgain, 'a holder healed')
  await mustFail('the rows a part grew to are halved, not those asked for', [['moveApply.ts', 'const asked = Math.min(size, rows)', 'const asked = rows']], grownPartRefused, 'writes tried')
  await mustFail('the rounds of a part have no end', [['moveApply.ts', 'if (++rounds >= MOST_ROUNDS)', 'if (++rounds < 0)']], neverReady, 'calls to the')
  await mustFail('a read gets no time', [['moveApply.ts', 'await smaller(error, Date.now() - began, wanted', 'await smaller(error, 0, wanted']], slowRead, 'answer_lost')
  await mustFail('a slow time alone drives the size to one row', [['moveApply.ts', 'Math.max(Math.min(size, SLOW_FLOOR), ', 'Math.max(1, ']], partSizes, 'never brings the size below 50')
  await mustFail('a row is too slow in the second call', [['moveApply.ts', 'else if (Date.now() - at >= AGAIN_AFTER_MS && ', 'else if (']], slowFollower, 'within ten minutes')
  await mustFail('a read refused as too large stops the call', [['moveApply.ts', 'if (writing) throw error', 'throw error']], largeReads, 'under a limit of 100 KB')
  await mustFail('the transaction does not check gen', [['moveApply.ts', 'AND gen=${gen} AND position', 'AND position']], openedBetween, "opened by hand")
  await mustFail('the transaction does not check the phase', [['moveApply.ts', " AND phase IN ('follower','left')", '']], openedBetween, "turso opened:")
  await mustFail('the transaction does not check the gates', [['moveApply.ts', " AND EXISTS(SELECT 1 FROM ${MOVE_STATE_TABLE} WHERE key='gated' AND value='1')", '']], openedBetween, "gates off")
  await mustFail('opening does not look at apply_pass', [['moveApply.ts', "Number(route.apply_pass) !== 0) problems.push", "Number(route.apply_pass) < 0) problems.push"]], opening, "apply_pass left at 1")
  await mustFail('opening does not ask whether it is whole', [['moveApply.ts', "problems.push('not_whole')", 'void 0']], opening, "half a tail")
  await mustFail('opening does not check the capture', [['moveApply.ts', '(await captureComplete(side)).problems.map', '[].map']], opening, "capture:")
  await mustFail('the guard does not count the triggers', [['moveApply.ts', "substr(name,1,6)<>'_move_')=${int(triggers)}", "substr(name,1,6)<>'_move_')>=0"]], opening, "a shop trigger too many")
  await mustFail('the guard does not compare the trigger texts', [['moveApply.ts', " AND m.sql=json_extract(j.value,'$[1]')", '']], opening, "the gate off one")
  await mustFail('the guard does not look at apply_pass', [['moveApply.ts', '(SELECT apply_pass FROM ${MOVE_ROUTE_TABLE} WHERE id=1)=0 AND NOT EXISTS', 'NOT EXISTS']], opening, "apply_pass left at 1")
  await mustFail('the guard does not look at the tail', [['moveApply.ts', ' AND NOT EXISTS(SELECT 1 FROM ${MOVE_TAIL_TABLE})', '']], opening, "half a tail")
  await mustFail('a side\'s own flags are taken along', [['moveApply.ts', 'NOT_COPIED_ROWS[table.name] ? ` AND', 'false ? ` AND']], leftOut, "each side's own")
  await mustFail('the quota counts are taken along', [['moveApply.ts', '!NOT_CAPTURED.includes(table) && ', '']], leftOut, "each side's own")
  await mustFail('what a database says is passed on', [['moveApply.ts', 'return `refused_${error.code}`', 'return error.message']], privateValues, "Sokha-Planted-Name")
  await mustFail('the follower raises its own list stamp', [['moveTriggers.ts', 'export const textOnFollower = (trigger: ShopTrigger): string => (trigger.cls ===', "export const textOnFollower = (trigger: ShopTrigger): string => (!trigger.name.startsWith('product_list_stamp') && trigger.cls ==="]], listStamp, "the source's stamp")
  await mustFail('the permit triggers are gated too', [['moveTriggers.ts', "return PERMIT_BODY.test(body) ? 'permit' : 'gated'", "return 'gated'"]], triggerClasses, "'permit'")
}

const CHECKS = [triggerClasses, gatesThereAndBack, removalWithOneGate, bothDirections, partsLinksAndHeldValues, brokenLink, ordinaryBeats, emptyBeat, stops, lostAnswers, twoRunners, opening, parkedValues, slowFollower, stalledWrites, refusedSizes, largeReads, privateValues, fillingUnderWrites, originalTriggers, dailyTotals, dailyTotalsInParts, limitsAndSizes, lookupsUseIndexes, partialAndComputedKeys, partSizes, writtenAgain, chainRefused, grownPartRefused, holderNotNamedAgain, neverReady, slowRead, ignoredInsert, brokenFirstFilling, otherColumns, onlyTheCondition, keyWithCoalesce, textKeyedParent, longTailListed, ownFlagInTheWay, renumberedRow, openedBetween, leftOut, listStamp, randomChanges]

async function main() {
  const core = await loadMove()
  const only = process.env.MOVE_APPLY_ONLY
  for (const check of CHECKS.filter((one) => !only || new RegExp(only).test(one.name))) await check(core)
  if (!only) await removalControl()
  if (!only || only === 'controls') await controls()
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
