'use strict'
// Change capture of the database move (src/lib/moveCapture.ts) on the migrated schema, node:sqlite behind a D1 double.
// The oracle: after any write, every row that was added, changed or removed in any captured table has a (tbl, rowid)
// entry in _move_log. Checks, and the wrong implementation each rejects (mutants of the module prove 2-6):
//  1. planSchema does not see the move's own tables and triggers.
//  2. Every captured table: insert, update, changed row number, delete.
//  3. Every phase and apply_pass: refusal leaves nothing behind; the runner's writes are not logged.
//  4. Upsert, ignored insert, OR REPLACE (the replaced row's number), cascades, set-null, restrict, the shop's own triggers.
//  5. Install and remove cut off at every group, answer lost or never sent: no trigger without its tables.
//  6. Removing leaves sqlite_master byte-equal.
//  7. Source sweep: OR REPLACE only on the listed tables.
// Run: node scripts/test-db-move-capture-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { d1Over } = require('./harness/db_backend_world.cjs')
const { migrated, seed, permitted } = require('./harness/db_copy_world.cjs')
const { loadMoveCapture: load } = require('./harness/move_capture_load.cjs')

const ROOT = path.resolve(__dirname, '..')
const REPLACE_EXPECTED = ['import_job_image_matches', 'import_job_image_renames', 'import_job_rows', 'import_job_source_rows', 'product_conflict_marks', 'settings', 'system_flags']

const master = (db) => db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all().map((row) => ({ ...row }))
const ordinaryTables = (db) => {
  const rows = master(db).filter((row) => row.type === 'table')
  const virtual = rows.filter((row) => /^\s*CREATE\s+VIRTUAL/i.test(row.sql)).map((row) => row.name)
  return rows.map((row) => row.name).filter((name) => !/^(sqlite_|_move_)/.test(name) && !virtual.includes(name)
    && !virtual.some((owner) => ['_data', '_idx', '_content', '_docsize', '_config'].some((suffix) => name === owner + suffix)))
}
const captured = (db) => ordinaryTables(db).filter((name) => name !== 'quota_usage')
const log = (db) => db.prepare('SELECT tbl, rid FROM _move_log ORDER BY seq').all().map((row) => `${row.tbl}:${row.rid}`)
const logAfter = (db, work) => {
  const from = log(db).length
  work()
  return log(db).slice(from)
}
const snapshot = (db, tables) => {
  const rows = new Map()
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => `quote("${c.name}")`).join(`||'|'||`)
    for (const row of db.prepare(`SELECT rowid AS r, ${columns} AS v FROM "${table}"`).all()) rows.set(`${table}:${row.r}`, row.v)
  }
  return rows
}

/** Runs `work` and asserts the oracle; returns the keys that changed. */
function noEscape(db, work, label) {
  const tables = captured(db)
  const before = snapshot(db, tables)
  const added = new Set(logAfter(db, work))
  const after = snapshot(db, tables)
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key))
  assert.deepEqual(changed.filter((key) => !added.has(key)), [], `${label}: rows changed without a log entry`)
  return changed
}

const setRoute = (db, phase, hold = null, pass = 0) => db.prepare('UPDATE _move_route SET phase = ?, hold_until = ?, apply_pass = ? WHERE id = 1').run(phase, hold, pass)
const now = (db) => db.prepare("SELECT unixepoch('now','subsec') AS t").get().t

/** One row in a table, whatever its columns are: foreign keys and CHECK are off for this sweep, so only capture is tested. */
function rowWriter(db, table) {
  const columns = db.prepare(`PRAGMA table_xinfo("${table}")`).all().filter((c) => c.hidden === 0)
  const value = (column, n) => (/INT/i.test(column.type) ? `${987000 + n}` : /REAL|FLOA|DOUB|NUM|DEC/i.test(column.type) ? `${n}.5` : /BLOB/i.test(column.type) ? `x'0${n}'` : `'{"zzmove":${n}}'`)
  const rowidAlias = columns.filter((c) => c.pk).length === 1 && /^INTEGER$/i.test(columns.find((c) => c.pk).type) ? columns.find((c) => c.pk).name : null
  const target = columns.find((c) => !c.pk) ?? columns[0]
  return {
    insert: () => db.exec(`INSERT INTO "${table}"(${columns.map((c) => `"${c.name}"`).join(',')}) VALUES(${columns.map((c) => value(c, 1)).join(',')})`),
    update: () => db.exec(`UPDATE "${table}" SET "${target.name}" = ${value(target, 2)} WHERE ${rowidAlias ? `"${rowidAlias}"` : 'rowid'} IN (SELECT max(rowid) FROM "${table}")`),
    renumber: () => db.exec(`UPDATE "${table}" SET ${rowidAlias ? `"${rowidAlias}"` : 'rowid'} = rowid + 1000 WHERE rowid IN (SELECT max(rowid) FROM "${table}")`),
    remove: () => db.exec(`DELETE FROM "${table}" WHERE rowid IN (SELECT max(rowid) FROM "${table}")`),
    lastRowid: () => db.prepare(`SELECT max(rowid) AS r FROM "${table}"`).get().r,
  }
}

/** The migrated schema without the shop's triggers, so each write below touches one table only. */
function bare() {
  const db = migrated({ foreignKeys: false })
  db.exec('PRAGMA ignore_check_constraints = ON')
  for (const row of master(db).filter((one) => one.type === 'trigger')) db.exec(`DROP TRIGGER "${row.name}"`)
  return db
}

async function installed(core, db, options = {}) {
  const driver = core.createD1Driver(d1Over(db))
  await core.installCapture(driver, { phase: 'live', gen: 1, ...options })
  return driver
}

async function planIgnoresTheMove(core) {
  const db = migrated()
  const before = core.planSchema(master(db))
  await installed(core, db)
  assert.deepEqual(core.planSchema(master(db)), before, 'planSchema ignores _move_ objects')
  console.log('PASS planSchema does not see the move')
}

async function everyTable(core) {
  const db = bare()
  const tables = captured(db)
  assert.equal(tables.length, 174, 'tables captured (174 with d1_migrations, without quota_usage)')
  const driver = await installed(core, db)
  const triggers = master(db).filter((row) => row.type === 'trigger' && !row.tbl_name.startsWith('_move_'))
  assert.equal(triggers.length, 174 * 3, 'three per table')
  assert.deepEqual(triggers.filter((row) => row.name.startsWith('_move_i_') && row.sql.includes('_move_key')).map((row) => row.tbl_name).sort(), REPLACE_EXPECTED, 'the replaced tables keep their keys')
  assert.ok(triggers.every((row) => !row.sql.includes('\r')), 'trigger text is LF only')
  assert.equal(await complete(core, driver), true)
  assert.equal(master(db).some((row) => row.tbl_name === 'quota_usage' && row.type === 'trigger'), false, 'quota_usage is not captured')
  for (const table of tables) {
    const one = rowWriter(db, table)
    let entries = logAfter(db, one.insert)
    const first = one.lastRowid()
    assert.deepEqual(entries, [`${table}:${first}`], `${table}: insert`)
    entries = logAfter(db, one.update)
    assert.deepEqual(entries, [`${table}:${one.lastRowid()}`], `${table}: update`)
    const old = one.lastRowid()
    entries = logAfter(db, one.renumber)
    assert.deepEqual(entries, [`${table}:${old}`, `${table}:${old + 1000}`], `${table}: changed row number logs both`)
    entries = logAfter(db, one.remove)
    assert.deepEqual(entries, [`${table}:${old + 1000}`], `${table}: delete`)
  }
  console.log(`PASS ${tables.length} tables: insert, update, changed row number, delete (${triggers.length} triggers)`)
}

async function everyPhase(core) {
  const db = bare()
  await installed(core, db)
  const tables = captured(db)
  const writers = tables.map((table) => [table, rowWriter(db, table)])
  setRoute(db, 'live', null, 1)
  for (const [, one] of writers) one.insert()
  const PHASES = [
    ['live', null, true], ['ready', null, true], ['holding', 'future', false], ['holding', 'past', true],
    ['follower', null, false], ['left', null, false], ['returning', null, false],
  ]
  for (const [phase, hold, open] of PHASES) {
    const until = hold === null ? null : now(db) + (hold === 'future' ? 3600 : -1)
    setRoute(db, phase, until)
    for (const [table, one] of writers) {
      const probe = `${table} in ${phase}${hold ? ` (${hold})` : ''}`
      const before = snapshot(db, [table])
      if (!open) {
        const at = log(db).length
        for (const write of [one.update, one.renumber, one.remove]) assert.throws(write, /database_moved/, probe)
        assert.deepEqual(snapshot(db, [table]), before, `${probe}: nothing changed`)
        assert.equal(log(db).length, at, `${probe}: nothing logged`)
      } else {
        assert.equal(logAfter(db, one.update).length, 1, `${probe}: allowed and logged`)
      }
    }
    for (const [table] of writers) {
      const fresh = rowWriter(db, table)
      if (!open) {
        setRoute(db, phase, until, 1); fresh.remove(); setRoute(db, phase, until)
        assert.throws(fresh.insert, /database_moved/, `${table}: insert in ${phase}`)
        setRoute(db, phase, until, 1); fresh.insert(); setRoute(db, phase, until)
      }
    }
    setRoute(db, phase, until, 1)
    const at = log(db).length
    for (const [, one] of writers) { one.update(); one.remove(); one.insert() }
    assert.equal(log(db).length, at, `apply_pass in ${phase}: written, not logged`)
  }
  db.exec('PRAGMA ignore_check_constraints = OFF')
  assert.throws(() => setRoute(db, 'holding', null), /constraint/i, 'holding needs an end')
  assert.throws(() => setRoute(db, 'gone'), /constraint/i, 'unknown phase')
  console.log(`PASS ${PHASES.length} phase cases on ${tables.length} tables; apply_pass writes are not logged`)
}

async function writeShapes(core) {
  const db = seed(migrated())
  await installed(core, db)
  const q = (sql) => db.exec(sql)
  const one = (sql) => db.prepare(sql).get()

  noEscape(db, () => q("INSERT INTO settings(key, value) VALUES ('shape', '1')"), 'insert')
  noEscape(db, () => q("INSERT INTO settings(key, value) VALUES ('shape', '2') ON CONFLICT(key) DO UPDATE SET value = excluded.value"), 'upsert')
  assert.deepEqual(noEscape(db, () => q("INSERT OR IGNORE INTO categories(name) VALUES ('kept')"), 'ignored insert'), [])
  assert.deepEqual(logAfter(db, () => q("INSERT OR IGNORE INTO categories(name) VALUES ('kept')")), [], 'an ignored insert logs nothing')

  // D1 reports trigger-written rows in meta.changes, and the lock and first-writer claims (lib/maintenance.ts,
  // lib/cronRotationStore.ts) read "did it insert" from that: a write that changes nothing must write nothing at all.
  const written = () => Number(one('SELECT total_changes() AS n').n)
  q("INSERT INTO system_flags(key, value) VALUES ('held', '1')")
  for (const sql of [
    "INSERT INTO settings(key, value) VALUES ('shape', 'x') ON CONFLICT(key) DO NOTHING",
    "INSERT OR IGNORE INTO system_flags(key, value) VALUES ('held', 'x')",
    "INSERT INTO system_flags(key, value) VALUES ('held', 'x') ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE 0",
    "INSERT INTO system_flags(key, value) SELECT 'held', 'x' WHERE 1 ON CONFLICT(key) DO NOTHING",
  ]) {
    const at = written()
    q(sql)
    assert.equal(written() - at, 0, `a write that changes nothing wrote rows: ${sql}`)
  }

  const REPLACES = {
    settings: ["(key, value) VALUES ('r', '1')", "(key, value) VALUES ('r', '2')"],
    system_flags: ["(key, value) VALUES ('r', '1')", "(key, value) VALUES ('r', '2')"],
    product_conflict_marks: ["(product_id, mark, confirmed_barcode) VALUES (1, 'no_barcode', 'a')", "(product_id, mark, confirmed_barcode) VALUES (1, 'no_barcode', 'b')"],
    import_job_image_matches: ["(job_id, row_number, image_path) VALUES ('j', 1, 'a')", "(job_id, row_number, image_path) VALUES ('j', 1, 'b')"],
    import_job_image_renames: ["(job_id, file_id, new_name) VALUES ('j', 'f', 'a')", "(job_id, file_id, new_name) VALUES ('j', 'f', 'b')"],
    import_job_rows: ["(job_id, phase, row_number, action, result_json) VALUES ('j', 'apply', 1, 'create', '{}')", "(job_id, phase, row_number, action, result_json) VALUES ('j', 'apply', 1, 'skip', '{}')"],
    import_job_source_rows: ["(job_id, sequence, row_number, data_json) VALUES ('j', 0, 1, '{}')", "(job_id, sequence, row_number, data_json) VALUES ('j', 0, 2, '{}')"],
  }
  assert.deepEqual(Object.keys(REPLACES).sort(), REPLACE_EXPECTED)
  db.exec('PRAGMA foreign_keys = OFF')
  for (const [table, [first, second]] of Object.entries(REPLACES)) {
    noEscape(db, () => q(`INSERT OR REPLACE INTO ${table}${first}`), `${table}: replace, new`)
    // A row after it, so the replacement gets another row number than the row it deletes.
    const old = one(`SELECT max(rowid) AS r FROM ${table}`).r
    const other = table === 'product_conflict_marks' ? first.replace('VALUES (1,', 'VALUES (2,') : first.replace(/VALUES \('(r|j)'/, "VALUES ('other'")
    q(`INSERT INTO ${table}${other}`)
    const changed = noEscape(db, () => q(`INSERT OR REPLACE INTO ${table}${second}`), `${table}: replace, existing`)
    assert.ok(changed.includes(`${table}:${old}`) && changed.length === 2, `${table}: the replaced row left and another arrived (${changed})`)
  }
  db.exec('PRAGMA foreign_keys = ON')

  // The number the key table holds follows the row: rows from before the install, a renamed key, a delete, the runner.
  const rowOf = (key) => one(`SELECT rowid AS r FROM settings WHERE key = '${key}'`).r
  const replaced = (key, label) => {
    q(`INSERT INTO settings(key, value) VALUES ('${label}-after', '1')`)
    const old = rowOf(key)
    const changed = noEscape(db, () => q(`INSERT OR REPLACE INTO settings(key, value) VALUES ('${key}', '${label}')`), label)
    assert.ok(changed.includes(`settings:${old}`) && rowOf(key) !== old, `${label}: the number that left is logged (${old}; ${changed})`)
  }
  replaced('copy_int64', 'a row from before the install')
  replaced('copy_int64', 'the same key again')
  q("UPDATE settings SET key = 'renamed' WHERE key = 'copy_int64'")
  replaced('renamed', 'a renamed key')
  q(`UPDATE settings SET rowid = rowid + 500 WHERE key = 'renamed'`)
  replaced('renamed', 'a renumbered row')
  setRoute(db, 'live', null, 1)
  q("INSERT OR REPLACE INTO settings(key, value) VALUES ('renamed', 'runner')")
  setRoute(db, 'live')
  replaced('renamed', 'after the runner')
  q("DELETE FROM settings WHERE key = 'renamed'")
  assert.deepEqual(logAfter(db, () => q("INSERT INTO settings(key, value) VALUES ('renamed', '2')")), [`settings:${rowOf('renamed')}`], 'a deleted key leaves no old number behind')
  const saved = written()
  q("INSERT INTO settings(key, value) VALUES ('renamed', '3') ON CONFLICT(key) DO UPDATE SET value = excluded.value")
  assert.equal(written() - saved, 2, 'an ordinary save writes the row and one log entry, nothing in the key table')
  const held = () => one("SELECT count(*) AS n FROM _move_key WHERE tbl = 'settings' AND rid NOT IN (SELECT rowid FROM settings)").n
  assert.equal(held(), 0, 'no number of a row that is gone stays')
  assert.equal(one("SELECT count(*) AS n FROM settings").n, one("SELECT count(*) AS n FROM _move_key WHERE tbl = 'settings'").n, 'one entry per row')

  // Cascade, set null and restrict, as the schema declares them.
  q("INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (902, 'cascade', 'Cascade', 'x', '{}', 1)")
  q("INSERT INTO user_notes(user_id, content) VALUES (902, 'a'), (902, 'b')")
  const cascaded = noEscape(db, () => q('DELETE FROM users WHERE id = 902'), 'cascade')
  assert.ok(cascaded.filter((key) => key.startsWith('user_notes:')).length === 2, `cascade removed the notes (${cascaded})`)

  q("INSERT INTO action_history(id, scope, label) VALUES (501, 'global', 'x')")
  q("INSERT INTO product_conflict_merge_runs(id, actor_id, request_id, request_digest, manifest_version, manifest_digest, request_json) VALUES ('run', 901, 'r', 'd', 1, 'm', '{}')")
  q("INSERT INTO product_conflict_merge_run_cases(run_id, ordinal, case_key, keeper_product_id, merged_product_id, expected_state_digest, operation_id, action_history_id) VALUES ('run', 0, 'k', 2, 3, 'd', 'op', 501)")
  const nulled = noEscape(db, () => q('DELETE FROM action_history WHERE id = 501'), 'set null')
  assert.ok(nulled.some((key) => key.startsWith('product_conflict_merge_run_cases:')), `set null changed the child (${nulled})`)
  noEscape(db, () => q("DELETE FROM product_conflict_merge_runs WHERE id = 'run'"), 'cascade from a text key')

  q('PRAGMA foreign_keys = OFF')
  q("INSERT INTO shift_sessions(id, shift_code, user_id, business_date, opened_at) VALUES (601, 'S-601', 901, '2026-12-24', '2026-12-24T01:00:00Z')")
  q("INSERT INTO shift_session_amendments(shift_session_id, actor_user_id, reason, before_json, after_json) VALUES (601, 901, 'x', '{}', '{}')")
  q('PRAGMA foreign_keys = ON')
  const at = log(db).length
  assert.throws(() => q('DELETE FROM shift_sessions WHERE id = 601'), /FOREIGN KEY|constraint|cannot/i, 'restrict refuses')
  assert.equal(log(db).length, at, 'a refused delete logs nothing')

  // The shop's own triggers: search text, catalog cards, cost and history rows written by one statement.
  const stocked = (sql, label) => noEscape(db, () => permitted(db, () => q(sql)), label)
  const nested = stocked("INSERT INTO products(id, name, name_key, name_normalized, barcode, sku, is_active) VALUES (700, 'Nested Cream', 'nested cream', 'nested cream', '885700', 'N-700', 1)", 'nested insert')
  assert.ok(new Set(nested.map((key) => key.split(':')[0])).size > 2, `the insert touched tables behind the shop's triggers (${nested})`)
  stocked("UPDATE products SET name = 'Nested Serum', name_key = 'nested serum', name_normalized = 'nested serum' WHERE id = 700", 'nested update')
  stocked("INSERT INTO product_batches(id, variant_product_id, batch_key) VALUES (800, 700, 'L1')", 'lot insert')
  stocked("INSERT INTO branches(id, name) VALUES (77, 'Capture branch')", 'branch insert')
  stocked('INSERT INTO branch_batch_stock(batch_id, branch_id, quantity) VALUES (800, 77, 3)', 'lot stock')
  stocked('DELETE FROM products WHERE id = 40', 'nested delete')
  noEscape(db, () => q("UPDATE customers SET phone = '099 000 111', phone_normalized = '099000111' WHERE id = 3"), 'customer phone')
  console.log('PASS upsert, ignored insert, OR REPLACE, cascade, set null, restrict, shop triggers: no write escapes')
}

/** Fails the n-th atomic call, before it reaches the database or after it committed (a lost answer). */
function cutting(driver, at, lost) {
  let calls = 0
  return {
    ...driver,
    atomic: async (stmts, options) => {
      calls += 1
      if (calls !== at) return driver.atomic(stmts, options)
      if (lost) await driver.atomic(stmts, options)
      throw new Error('cut off')
    },
  }
}

function noTriggerWithoutTables(db, label) {
  const rows = master(db)
  const moveTriggers = rows.filter((row) => row.type === 'trigger' && row.name.startsWith('_move_'))
  if (moveTriggers.length) {
    assert.ok(['_move_route', '_move_log', '_move_key'].every((name) => rows.some((row) => row.name === name)), `${label}: triggers without their tables`)
    assert.equal(db.prepare('SELECT count(*) AS n FROM _move_route WHERE id = 1').get().n, 1, `${label}: route row`)
  }
  db.exec("INSERT INTO settings(key, value) VALUES ('probe', '1'); DELETE FROM settings WHERE key = 'probe'")
  return moveTriggers.length
}

/** Cuts install and remove at the given calls, or at every call, before it commits and after; returns the number of cuts. */
async function cutRuns(core, db, { tablesPerGroup, installAt, removeAt }) {
  const before = master(db)
  const sequences = () => db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all().map((row) => ({ ...row }))
  const countersBefore = sequences()
  const tables = captured(db).length
  const driver = core.createD1Driver(d1Over(db))
  let gen = 0
  const next = () => ({ phase: 'live', gen: (gen += 1), tablesPerGroup })
  const every = function * () { for (let at = 1; ; at += 1) yield at }
  const cuts = { install: 0, remove: 0 }
  for (const lost of [false, true]) {
    for (const at of installAt ?? every()) {
      const options = next()
      let cut = false
      try { await core.installCapture(cutting(driver, at, lost), options) } catch (error) { assert.match(String(error.raw ?? error.message), /cut off/); cut = true }
      noTriggerWithoutTables(db, `install cut ${at} lost=${lost}`)
      const count = master(db).filter((row) => row.type === 'trigger' && /^_move_[iud]_/.test(row.name)).length
      if (cut) {
        cuts.install += 1
        assert.equal(await complete(core, driver), count === tables * 3, 'complete only when whole')
        // Capture had begun when the route row was committed: every table still without its triggers is a gap.
        const begun = master(db).some((row) => row.name === '_move_route') && db.prepare('SELECT count(*) AS n FROM _move_route').get().n === 1
        const bare = captured(db).filter((table) => !['i', 'u', 'd'].every((letter) => master(db).some((row) => row.name === `_move_${letter}_${table}`)))
        const { gapTables } = await core.installCapture(driver, options)
        assert.deepEqual(gapTables, begun ? [...bare].sort() : [], `gaps after cut ${at}`)
        assert.equal(await complete(core, driver), !gapTables.length, 'a gap is not complete')
        for (const table of gapTables) await core.clearCaptureGap(driver, table)
        assert.equal(await complete(core, driver), true, `install resumes after cut ${at}`)
      }
      await core.removeCapture(driver, options)
      assert.deepEqual(master(db), before, 'schema byte-equal after removing')
      if (!cut) break
    }
    for (const at of removeAt ?? every()) {
      const options = next()
      await core.installCapture(driver, options)
      let cut = false
      try { await core.removeCapture(cutting(driver, at, lost), options) } catch (error) { assert.match(String(error.raw ?? error.message), /cut off/); cut = true }
      noTriggerWithoutTables(db, `remove cut ${at} lost=${lost}`)
      await core.removeCapture(driver, options)
      assert.deepEqual(master(db), before, `remove resumes after cut ${at}`)
      assert.deepEqual(sequences(), countersBefore, 'no counter of the move stays')
      if (!cut) break
      cuts.remove += 1
    }
  }
  assert.equal(await complete(core, driver), false, 'not complete after removal')
  return cuts
}

async function cutOff(core) {
  const small = new DatabaseSync(':memory:')
  small.exec('PRAGMA foreign_keys = ON;' + MADE_UP)
  const tables = captured(small).length
  const all = await cutRuns(core, small, { tablesPerGroup: 1 })
  assert.equal(all.install, 2 * (tables + 3), 'install: the gen mark read, the column read, the tables transaction and every group was cut, both ways')
  assert.equal(all.remove, 2 * tables, 'remove: every group was cut, both ways')
  // The real schema, 174 tables in 58 groups of three: the first, a middle and the last groups.
  const sampled = await cutRuns(core, migrated(), { tablesPerGroup: 3, installAt: [1, 2, 3, 4, 32, 61], removeAt: [1, 30, 58] })
  assert.deepEqual(sampled, { install: 12, remove: 6 })
  console.log(`PASS cut off: every group of ${tables} made-up tables (${all.install} + ${all.remove} cuts) and sampled groups of the real schema (${sampled.install} + ${sampled.remove}); schema byte-equal`)
}

/** One table per group unless asked, never more than three, with the caller's pause between groups. */
async function smallGroups(core) {
  const db = migrated()
  const before = master(db)
  const driver = core.createD1Driver(d1Over(db))
  let sizes = []
  const waits = []
  const seen = {
    ...driver,
    atomic: async (stmts, options) => {
      const tables = new Set(stmts.flatMap((one) => one.sql.match(/^(?:CREATE|DROP) TRIGGER (?:IF EXISTS )?"_move_[iud]_([^"]+)"/)?.[1] ?? []))
      if (tables.size) sizes.push(tables.size)
      return driver.atomic(stmts, options)
    },
  }
  const real = globalThis.setTimeout
  globalThis.setTimeout = (run, ms) => { waits.push(ms); return real(run, 0) }
  try {
    await core.installCapture(seen, { phase: 'live', gen: 1, pauseMs: 7 })
    await core.removeCapture(seen, { pauseMs: 9 })
  } finally { globalThis.setTimeout = real }
  assert.deepEqual([sizes.length, Math.max(...sizes)], [174 * 2, 1], 'one table per group, install and remove')
  assert.deepEqual([waits.filter((ms) => ms === 7).length, waits.filter((ms) => ms === 9).length, waits.length], [173, 173, 346], 'a pause between groups')
  sizes = []
  await core.installCapture(seen, { phase: 'live', gen: 2, tablesPerGroup: 3 })
  await core.removeCapture(seen, { tablesPerGroup: 3 })
  assert.deepEqual([sizes.length, Math.max(...sizes)], [58 * 2, 3])
  for (const bad of [4, 0, 1.5, '2']) {
    await assert.rejects(core.installCapture(seen, { phase: 'live', gen: 3, tablesPerGroup: bad }), /move_group_size/, `install with groups of ${bad}`)
    await assert.rejects(core.removeCapture(seen, { tablesPerGroup: bad }), /move_group_size/, `remove with groups of ${bad}`)
  }
  assert.deepEqual(master(db), before, 'a refused group size writes nothing')
  console.log('PASS one table per group by default, at most three, paused between groups')
}

async function repair(core) {
  const db = migrated()
  const driver = await installed(core, db)
  setRoute(db, 'holding', now(db) + 3600)
  db.exec('DROP TRIGGER _move_u_sales')
  const state = () => [master(db), ...['_move_route', '_move_gap', 'system_flags'].map((table) => db.prepare(`SELECT * FROM ${table}`).all())]
  const untouched = state()
  await assert.rejects(core.installCapture(driver, { phase: 'live', gen: 9 }), /move_gen_differs/, 'another gen than the log has')
  assert.deepEqual(state(), untouched, 'nothing written')
  assert.equal(await complete(core, driver), false, 'a missing trigger is seen')
  db.exec('CREATE TRIGGER _move_u_sales AFTER UPDATE ON sales BEGIN SELECT 1; END')
  assert.equal(await complete(core, driver), false, 'a trigger with other text is seen')
  await core.installCapture(driver, { phase: 'live', gen: 1 })
  assert.deepEqual({ ...db.prepare('SELECT phase, gen FROM _move_route').get() }, { phase: 'holding', gen: 1 }, 'the same gen repairs after the phase moved on, and keeps the route row')
  await core.clearCaptureGap(driver, 'sales')
  assert.equal(await complete(core, driver), true, 'and replaced')
  db.exec('CREATE TABLE added_later(id INTEGER PRIMARY KEY)')
  assert.equal(await complete(core, driver), false, 'a new table is not captured yet')
  db.exec('DROP TABLE added_later')
  assert.throws(() => db.exec('DELETE FROM _move_route'), /move_route_kept/, 'the route row cannot be deleted: a trigger logs nothing without it')
  db.exec('DROP TRIGGER _move_keep_route; DELETE FROM _move_route')
  assert.equal(await complete(core, driver), false, 'no route row')
  console.log('PASS a second install repairs and keeps the route; captureComplete sees missing pieces')
}

/** A table that lost its triggers stays named until the caller has copied it again, however often install runs. */
async function gapStays(core) {
  const db = migrated()
  const driver = await installed(core, db)
  const unfinished = async () => (await core.captureComplete(driver)).problems
  // The reviewer's run: the triggers of one table go, one update is lost, a second install.
  db.exec("INSERT INTO categories(name) VALUES('gap')")
  for (const letter of ['i', 'u', 'd']) db.exec(`DROP TRIGGER _move_${letter}_categories`)
  assert.deepEqual(logAfter(db, () => db.exec("UPDATE categories SET name='lost' WHERE name='gap'")), [], 'the update is in no log')
  const installedAgain = await core.installCapture(driver, { phase: 'live', gen: 1 })
  assert.equal(await complete(core, driver), false, 'a repaired table that lost writes is not complete')
  assert.deepEqual(installedAgain.gapTables, ['categories'])
  assert.deepEqual(await unfinished(), ['gap:categories'])
  assert.deepEqual((await core.installCapture(driver, { phase: 'live', gen: 1 })).gapTables, ['categories'], 'a later install does not forget it')
  await core.clearCaptureGap(driver, 'sales')
  assert.deepEqual(await unfinished(), ['gap:categories'], 'clearing another table changes nothing')
  await core.clearCaptureGap(driver, 'categories')
  assert.deepEqual(await unfinished(), [])

  // A replaced table that lost its triggers: its key map no longer matches either.
  db.exec('DROP TRIGGER _move_i_settings; DROP TRIGGER _move_u_settings; DROP TRIGGER _move_d_settings')
  db.exec("INSERT INTO settings(key, value) VALUES('gap-key', '1')")
  assert.deepEqual((await core.installCapture(driver, { phase: 'live', gen: 1 })).gapTables, ['settings'])
  await core.clearCaptureGap(driver, 'settings')

  // Key rows that do not match their rows, with every trigger in place: missing, one too many, stale key text.
  for (const [label, sql] of [
    ['a key row is missing', "DELETE FROM _move_key WHERE tbl='settings' AND rid=(SELECT rowid FROM settings WHERE key='gap-key')"],
    ['a key row of no row', "INSERT INTO _move_key(tbl,keyno,rid,k) VALUES('settings',0,999999,'''x''')"],
    ['other key text', "UPDATE _move_key SET k='''x''' WHERE tbl='settings' AND rid=(SELECT rowid FROM settings WHERE key='gap-key')"],
    ['the key map emptied', 'DELETE FROM _move_key'],
  ]) {
    db.exec(sql)
    assert.ok((await unfinished()).includes('key_map:settings'), label)
    const { gapTables } = await core.installCapture(driver, { phase: 'live', gen: 1 })
    assert.ok(gapTables.includes('settings'), `${label}: repaired as a gap`)
    for (const table of gapTables) await core.clearCaptureGap(driver, table)
    assert.deepEqual(await unfinished(), [], `${label}: repaired`)
  }

  db.exec('DROP INDEX _move_key_k')
  assert.deepEqual(await unfinished(), ['missing_index:_move_key_k'])
  assert.deepEqual((await core.installCapture(driver, { phase: 'live', gen: 1 })).gapTables, [], 'an index loses no write')
  assert.deepEqual(await unfinished(), [])

  db.exec('DROP TABLE _move_log')
  assert.deepEqual(await unfinished(), ['missing_table:_move_log'])
  const { gapTables } = await core.installCapture(driver, { phase: 'live', gen: 1 })
  assert.equal(gapTables.length, captured(db).length, 'a lost log: every table is a gap')
  assert.equal(await complete(core, driver), false)
  console.log('PASS a gap stays until cleared by name; key map, index and log losses are seen')
}

/** Capture is what keeps a database that has left shut: removing it needs the phase named, and opens all of it at once. */
async function removeShut(core) {
  const db = bare()
  const before = master(db)
  const driver = core.createD1Driver(d1Over(db))
  const writers = ordinaryTables(db).filter((name) => name !== 'quota_usage').map((table) => [table, rowWriter(db, table)])
  for (const [, one] of writers) one.insert()
  const applying = (pass) => { if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = '_move_route'").get()) db.exec(`UPDATE _move_route SET apply_pass = ${pass}`) }
  /** Tries an insert, an update and a delete on every table, each undone; returns how many were not refused. */
  const accepted = () => {
    let count = 0
    for (const [, one] of writers) {
      for (const write of [() => { applying(1); one.remove(); applying(0); one.insert() }, one.renumber, one.remove]) {
        db.exec('SAVEPOINT probe')
        try { write(); count += 1 } catch (error) { assert.match(error.message, /database_moved/) }
        db.exec('ROLLBACK TO probe; RELEASE probe')
      }
    }
    return count
  }
  const all = writers.length * 3
  let gen = 0
  const install = () => core.installCapture(driver, { phase: 'live', gen: (gen += 1) })
  for (const [phase, hold] of [['left', null], ['returning', null], ['follower', null], ['holding', 3600], ['holding', -1], ['ready', null]]) {
    await install()
    setRoute(db, phase, hold === null ? null : now(db) + hold)
    const shut = phase !== 'ready' && !(phase === 'holding' && hold < 0)
    const installedSchema = master(db)
    await assert.rejects(core.removeCapture(driver), /move_remove_needs_confirm/, `${phase}: refused`)
    await assert.rejects(core.removeCapture(driver, { confirmPhase: phase === 'ready' ? 'left' : 'ready' }), /move_remove_needs_confirm/, `${phase}: another phase named`)
    assert.deepEqual(master(db), installedSchema, `${phase}: nothing removed`)
    if (shut) assert.equal(accepted(), 0, `${phase}: shut`)
    const route = () => ({ ...db.prepare('SELECT phase, hold_until FROM _move_route').get() })
    const shutRoute = route()
    await assert.rejects(core.removeCapture(cutting(driver, 1, false), { confirmPhase: phase }), /cut off/)
    assert.deepEqual([master(db), route()], [installedSchema, shutRoute], `${phase}: cut before the first commit, nothing changed`)
    if (shut) assert.equal(accepted(), 0, `${phase}: still shut`)
    await assert.rejects(core.removeCapture(cutting(driver, 1, true), { confirmPhase: phase }), /cut off/)
    assert.deepEqual([master(db), route()], [installedSchema, { phase: 'live', hold_until: null }], `${phase}: the first transaction only opens`)
    assert.equal(accepted(), all, `${phase}: open everywhere with every trigger still there`)
    // Now live: no confirmation, a table at a time, and each table whole or gone at every cut.
    await assert.rejects(core.removeCapture(cutting(driver, 3, false)), /cut off/)
    const counts = new Set(captured(db).map((table) => master(db).filter((row) => row.type === 'trigger' && row.tbl_name === table).length))
    assert.deepEqual([...counts].sort(), [0, 3])
    assert.equal(accepted(), all, `${phase}: open with some triggers gone`)
    await core.removeCapture(driver)
    assert.deepEqual(master(db), before)
    assert.equal(accepted(), all, `${phase}: open after removal`)
  }

  // The phase changes between reading it and the first write, shut and open.
  for (const [phase, changed] of [['left', 'returning'], ['live', 'left']]) {
    await install()
    setRoute(db, phase)
    const installedSchema = master(db)
    const moving = { ...driver, atomic: async (stmts, options) => { setRoute(db, changed); return driver.atomic(stmts, options) } }
    await assert.rejects(core.removeCapture(moving, { confirmPhase: phase }), (error) => /move_phase_changed/.test(String(error.raw ?? error.message)))
    assert.deepEqual(master(db), installedSchema, `${phase}: nothing removed once the phase changed`)
    assert.equal(db.prepare('SELECT phase FROM _move_route').get().phase, changed)
    assert.equal(accepted(), 0)
    await core.removeCapture(driver, { confirmPhase: changed })
  }
  await core.removeCapture(driver)
  assert.deepEqual(master(db), before, 'removing what is not there does nothing')
  console.log(`PASS removal: a phase other than live must be named, then it opens first and goes table by table (${writers.length} tables probed)`)
}

/** A replaced table whose unique key _move_key cannot follow refuses the install before anything is written. */
async function unsupportedKeys(core) {
  for (const [label, sql] of [
    ['a condition', 'CREATE UNIQUE INDEX zz_partial ON settings(value) WHERE value IS NOT NULL'],
    ['another collation', 'CREATE UNIQUE INDEX zz_nocase ON settings(value COLLATE NOCASE)'],
    ['an expression', 'CREATE UNIQUE INDEX zz_expr ON settings(lower(value))'],
  ]) {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON;' + MADE_UP + sql)
    const before = master(db)
    const driver = core.createD1Driver(d1Over(db))
    await assert.rejects(core.installCapture(driver, { phase: 'live', gen: 1 }), /replace_key_unsupported/, `${label} is refused`)
    assert.deepEqual(master(db), before, `${label}: nothing written`)
  }
  console.log('PASS unique keys with a condition, another collation or an expression are refused')
}

/** The caller can leave the key map out for named replaced tables; the choice is kept and nothing else changes. */
async function keyMapLeftOut(core) {
  const db = migrated()
  const driver = core.createD1Driver(d1Over(db))
  const out = ['import_job_source_rows', 'import_job_rows']
  await assert.rejects(core.installCapture(driver, { phase: 'live', gen: 1, withoutKeyMap: ['sales'] }), /move_table_not_replaced/)
  assert.equal(master(db).some((row) => row.name.startsWith('_move_')), false, 'a refused name writes nothing')
  await core.installCapture(driver, { phase: 'live', gen: 1, withoutKeyMap: out })
  const mapped = () => master(db).filter((row) => row.type === 'trigger' && row.name.startsWith('_move_i_') && row.sql.includes('_move_key')).map((row) => row.tbl_name).sort()
  assert.deepEqual(mapped(), REPLACE_EXPECTED.filter((table) => !out.includes(table)))
  assert.equal(await complete(core, driver), true, 'complete with the choice it was given')
  const source = () => db.prepare("SELECT count(*) AS n FROM _move_key WHERE tbl LIKE 'import_job%rows'").get().n
  db.exec('PRAGMA foreign_keys = OFF')
  assert.equal(logAfter(db, () => db.exec("INSERT OR REPLACE INTO import_job_source_rows(job_id, sequence, row_number, data_json) VALUES ('j', 0, 1, '{}')")).length, 1, 'still captured')
  assert.equal(source(), 0, 'and no key row')
  assert.deepEqual((await core.installCapture(driver, { phase: 'live', gen: 1 })).gapTables, [], 'a later run without the option keeps the choice')
  assert.deepEqual(mapped(), REPLACE_EXPECTED.filter((table) => !out.includes(table)))
  for (const other of [[], ['import_job_rows']]) await assert.rejects(core.installCapture(driver, { phase: 'live', gen: 1, withoutKeyMap: other }), /move_key_map_choice_differs/)
  await core.removeCapture(driver)
  await core.installCapture(driver, { phase: 'live', gen: 2 })
  assert.deepEqual(mapped(), REPLACE_EXPECTED, 'the default is all of them')
  console.log('PASS the key map can be left out for named tables; the default is all seven')
}

/** A gen starts one log: after removal the same one is refused, so a follower of the old log cannot skip changes. */
async function genOnce(core) {
  const db = migrated()
  const driver = core.createD1Driver(d1Over(db))
  await core.installCapture(driver, { phase: 'live', gen: 5 })
  await core.installCapture(driver, { phase: 'live', gen: 5 })
  await core.removeCapture(driver)
  const before = master(db)
  await assert.rejects(core.installCapture(driver, { phase: 'live', gen: 5 }), /move_gen_used/)
  assert.deepEqual(master(db), before, 'a refused gen writes nothing')
  for (const phase of ['ready', 'follower', 'left']) await assert.rejects(core.installCapture(driver, { phase, gen: 5 }), /move_gen_used/, `the same gen as ${phase}`)
  await core.installCapture(driver, { phase: 'live', gen: 6 })
  assert.equal(await complete(core, driver), true)
  console.log('PASS the same gen cannot start a second log, in any phase')
}

/** The mark of a gen belongs to its own database: it is not copied, and the shop's writes never take its row number. */
async function markStaysPut(core) {
  const source = migrated()
  const target = migrated()
  const columns = source.prepare('PRAGMA table_info(system_flags)').all().map((column) => column.name)
  const page = (db) => db.prepare(core.pageSql('system_flags', columns, 'rowid', null, 500)).all().map((row) => ({ ...row }))
  const marks = (db) => db.prepare("SELECT rowid AS r, key FROM system_flags WHERE key LIKE 'database_move_gen:%'").all().map((row) => `${row.r}:${row.key}`)
  await installed(core, source)
  target.exec('DELETE FROM system_flags')
  for (const { r, ...values } of page(source)) target.exec(`INSERT INTO system_flags(rowid, ${columns.join(',')}) VALUES(${r}, ${Object.values(values).join(',')})`)
  await installed(core, target, { phase: 'follower' })
  const own = marks(target)
  const sent = log(source).length
  permitted(source, () => {})
  const tail = log(source).slice(sent)
  assert.ok(tail.length && tail.every((entry) => entry.startsWith('system_flags:')), 'the permit row is logged')
  target.exec('UPDATE _move_route SET apply_pass = 1')
  for (const entry of tail) {
    const rid = entry.split(':')[1]
    if (!source.prepare('SELECT 1 FROM system_flags WHERE rowid = ?').get(rid)) target.prepare('DELETE FROM system_flags WHERE rowid = ?').run(rid)
  }
  assert.deepEqual(marks(target), own, "the follower's mark is still there")
  assert.deepEqual(page(target), page(source), 'the rows the copy compares are equal')
  assert.ok(!JSON.stringify(page(source)).includes('database_move_gen'), 'a page holds no mark')
  assert.ok(own.length === 1 && own[0].startsWith('-'), 'one mark, with a negative row number')
  console.log('PASS the mark of a gen stays on its own database')
}

/**
 * A small database, rows there before the install. Its settings table has two unique keys unless `oneKey`, which is the
 * shape of the real replaced tables: with two, a replace through one leaves the other's key row behind.
 */
function madeUp({ oneKey = false } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;' + (oneKey ? MADE_UP.replace('alt TEXT UNIQUE', 'alt TEXT') : MADE_UP))
  db.exec("INSERT INTO settings VALUES('old1','alt1','x'),('old2','alt2','x')")
  return db
}

/** Replaces that remove several rows, a delete of everything, and OR IGNORE, open and refused. */
async function rareShapes(core) {
  const db = madeUp()
  await installed(core, db)
  const q = (sql) => db.exec(sql)
  const written = () => Number(db.prepare('SELECT total_changes() AS n').get().n)
  const count = (table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n

  const gone = db.prepare('SELECT rowid AS r FROM settings').all().map((row) => `settings:${row.r}`)
  q("INSERT INTO settings VALUES('keep','keep','x')")
  const two = noEscape(db, () => q("INSERT OR REPLACE INTO settings VALUES('old1','alt2','new')"), 'replace through two keys')
  assert.ok(gone.every((key) => two.includes(key)) && two.length === 3, `both replaced rows are logged (${two})`)

  q("INSERT INTO system_flags(key,value) VALUES('a','x'),('b','x'),('c','x'),('z','x')")
  const many = noEscape(db, () => q(`INSERT OR REPLACE INTO system_flags(key,value) SELECT value,'m' FROM json_each('["a","b","c"]')`), 'replace of many')
  assert.equal(many.length, 6, `three rows left and three arrived (${many})`)

  const rows = count('system_flags')
  assert.equal(noEscape(db, () => q('DELETE FROM system_flags'), 'delete without WHERE').length, rows)
  assert.equal(db.prepare("SELECT count(*) AS n FROM _move_key WHERE tbl='system_flags'").get().n, 0, 'and its key rows go')

  q("INSERT INTO uniq(id,k,v) VALUES(1,'k1','x'),(2,'k2','x')")
  const at = written()
  q("UPDATE OR IGNORE uniq SET k='k1' WHERE id=2")
  assert.equal(written() - at, 0, 'a blocked update writes nothing')
  assert.deepEqual(logAfter(db, () => q("UPDATE OR IGNORE uniq SET k='k9'")), ['uniq:1'], 'only the row that changed')

  setRoute(db, 'left')
  for (const sql of ["INSERT OR IGNORE INTO uniq(id,k,v) VALUES(3,'k3','x')", "UPDATE OR IGNORE uniq SET v='y' WHERE id=1"]) {
    const before = snapshot(db, ['uniq'])
    assert.throws(() => q(sql), /database_moved/, sql)
    assert.deepEqual(snapshot(db, ['uniq']), before, `${sql}: nothing written`)
  }
  console.log('PASS replace of two rows and of many, delete without WHERE, UPDATE OR IGNORE, OR IGNORE when refused')
}

/** Saves between the transactions of an install: a table that has its triggers by then logs them. */
async function savesDuringInstall(core) {
  const db = madeUp({ oneKey: true })
  const driver = core.createD1Driver(d1Over(db))
  let saves = 0
  let checked = 0
  const busy = {
    ...driver,
    atomic: async (stmts, options) => {
      saves += 1
      const sql = `INSERT OR REPLACE INTO settings(key, value) VALUES ('old${1 + (saves % 2)}', '${saves}')`
      if (master(db).some((row) => row.name === '_move_i_settings')) {
        checked += 1
        noEscape(db, () => db.exec(sql), `save ${saves} during install`)
      } else db.exec(sql)
      return driver.atomic(stmts, options)
    },
  }
  await core.installCapture(busy, { phase: 'live', gen: 1 })
  assert.ok(checked > 2, `saves reached a captured table during the install (${checked})`)
  assert.equal(await complete(core, driver), true, 'and the key map matches')
  console.log(`PASS saves during install: ${checked} of ${saves} hit a captured table, none escaped`)
}

/** Two installs, started together or one in the middle of the other; running install again always ends whole. */
async function twoInstalls(core) {
  const options = { phase: 'live', gen: 1 }
  for (const startSecondAt of [1, 6]) {
    const db = madeUp({ oneKey: true })
    const driver = core.createD1Driver(d1Over(db))
    let calls = 0
    let second
    const first = core.installCapture({
      ...driver,
      atomic: async (stmts, opts) => {
        calls += 1
        if (calls === startSecondAt) second = core.installCapture(driver, options)
        return driver.atomic(stmts, opts)
      },
    }, options)
    const outcomes = await Promise.allSettled([first])
    outcomes.push(...await Promise.allSettled([second]))
    assert.ok(outcomes.some((one) => one.status === 'fulfilled'), `one install succeeds (second at call ${startSecondAt})`)
    noTriggerWithoutTables(db, 'two installs')
    for (const table of (await core.installCapture(driver, options)).gapTables) await core.clearCaptureGap(driver, table)
    assert.equal(await complete(core, driver), true)
    noEscape(db, () => db.exec("INSERT OR REPLACE INTO settings VALUES('old1','alt9','after')"), 'after two installs')
  }
  console.log('PASS two installs at once end in one whole capture')
}

/** captureComplete's answer as a yes or no. */
async function complete(core, driver) {
  const answer = await core.captureComplete(driver)
  return typeof answer === 'boolean' ? answer : answer.complete
}

const REPLACE_USE = /\b(?:(?:INSERT|UPDATE)\s+OR\s+REPLACE(?:\s+INTO)?|REPLACE\s+INTO)\s+(\$\{|["`[]?\w+)/gi
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1')
function replaceUses(files) {
  const uses = []
  for (const [name, text] of files) {
    for (const match of stripComments(text).matchAll(REPLACE_USE)) {
      const table = match[1].replace(/^["`[]/, '')
      // UPDATE OR REPLACE deletes rows too, and no trigger logs them: refused on every table.
      if (!/^INTO$/i.test(table)) uses.push({ name, table, update: /^UPDATE/i.test(match[0]) })
    }
  }
  return uses
}

function sweep(core) {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : entry.name.endsWith('.ts') ? [path.join(dir, entry.name)] : []))
  const files = walk(path.join(ROOT, 'src')).map((file) => [path.relative(ROOT, file), fs.readFileSync(file, 'utf8')])
  const listed = new Set(core.REPLACE_TABLES)
  assert.deepEqual([...listed].sort(), REPLACE_EXPECTED)
  const uses = replaceUses(files)
  assert.ok(uses.some((use) => use.table === 'settings') && uses.length >= 8, 'the sweep reads the sources')
  assert.deepEqual(uses.filter((use) => !listed.has(use.table) || use.update), [], 'OR REPLACE whose replaced row is not logged: add the table to REPLACE_TABLES in src/lib/moveCapture.ts; never UPDATE OR REPLACE')
  const planted = [['planted.ts', 'db.prepare(`INSERT OR REPLACE INTO sales(id) VALUES(1)`); db.prepare("UPDATE OR REPLACE roles SET a=1"); q(`replace into ${table} values(1)`)']]
  assert.deepEqual(replaceUses(planted).map((use) => [use.table, use.update]), [['sales', false], ['roles', true], ['${', false]], 'positive control')
  const schema = master(migrated()).filter((row) => row.sql && /\bOR\s+REPLACE\b|\bREPLACE\s+INTO\b|ON\s+CONFLICT\s+REPLACE/i.test(row.sql))
  assert.deepEqual(schema.map((row) => row.name), [], 'no table or trigger of the schema replaces rows')
  console.log(`PASS OR REPLACE only on listed tables (${uses.length} statements)`)
}

/** The plain key: numbers rise in the order of the writes, the newest entry cannot go, and pruning below it changes nothing. */
async function logNumbers(core) {
  const db = migrated()
  await installed(core, db)
  const seqs = () => db.prepare('SELECT seq FROM _move_log ORDER BY seq').all().map((row) => Number(row.seq))
  const write = (i) => db.exec(`INSERT INTO categories(name) VALUES ('n${i}')`)
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name = '_move_log'").get().sql
  assert.ok(!/AUTOINCREMENT/i.test(sql), 'the log has a plain key')
  for (let i = 0; i < 5; i += 1) write(i)
  const top = seqs().at(-1)
  assert.throws(() => db.exec('DELETE FROM _move_log'), /move_log_newest/, 'emptying the log is refused')
  assert.throws(() => db.exec(`DELETE FROM _move_log WHERE seq = ${top}`), /move_log_newest/, 'so is deleting the newest')
  assert.throws(() => db.exec('DELETE FROM _move_log WHERE seq IN (SELECT seq FROM _move_log ORDER BY seq DESC)'), /move_log_newest/)
  assert.equal(seqs().at(-1), top, 'nothing of the refused deletes stays')
  db.exec(`DELETE FROM _move_log WHERE seq < ${top}`)
  write(5)
  assert.deepEqual(seqs(), [top, top + 1], 'after pruning the next number is still the newest plus one')
  console.log('PASS log numbers: plain key, the newest entry cannot be deleted')
}

/** Each broken module must fail the check named for it. */
async function mutants() {
  const cases = [
    ['replaced row not logged', [["...(event === 'insert' ? [", "...(event === 'never' ? ["]], writeShapes],
    ['key table not filled at install', [['...seed,', '']], writeShapes],
    ['old row number not logged', [['logRow(table, `NEW.${rid}`, `NEW.${rid}<>OLD.${rid}`)', "''"]], everyTable],
    ['no refusal', [["RAISE(ABORT,'database_moved')", '1']], everyPhase],
    ['runner writes logged', [['WHERE id=1 AND apply_pass=0${', 'WHERE id=1 AND apply_pass>=0${']], everyPhase],
    ['newest log entry can go', [["SELECT RAISE(ABORT,'move_log_newest')", 'SELECT 1']], logNumbers],
    ['repair forgets the gap', [['...(begun ? wanted.map(', '...(!begun ? wanted.map(']], gapStays],
    ['a missing key index is not seen', [['problems.push(`missing_index:', 'void (`missing_index:']], gapStays],
    ['the key map is not compared', [['Number(counts.held) !== Number(counts.entries) || Number(counts.stray) !== 0', 'false']], gapStays],
    ['only the first unique key is kept', [['(replaceKeys ?? []).flatMap(', '(replaceKeys ?? []).slice(0, 1).flatMap(']], rareShapes],
    ['a blocked update is logged', [["trigger('u', 'AFTER UPDATE'", "trigger('u', 'BEFORE UPDATE'"]], rareShapes],
    ['ignore is not refused', [["RAISE(ABORT,'database_moved')", '1']], rareShapes],
    ['a group is not one transaction', [['await driver.atomic(group.map((sql) => stmt(sql)))', 'for (const sql of group) await driver.atomic([stmt(sql)])']], savesDuringInstall],
    ['a used gen starts a second log', [["throw new CopyRefusal('move_gen_used')", 'void 0']], genOnce],
    ['another gen is taken', [["throw new CopyRefusal('move_gen_differs')", 'void 0']], repair],
    ['a key with a condition is taken', [['Number(index.partial) !== 0', 'false']], unsupportedKeys],
    ['removal opens a shut database',[["(phase !== 'live' && phase !== options.confirmPhase)", 'false']], removeShut],
    // Without the phase check too, or it fails first on the missing route table.
    ['tables dropped first', [['const last = groups.pop() ?? []', "await driver.atomic(dropTables.map((sql) => stmt(sql)))\n  const last = groups.pop() ?? []"], ['.map((group) => [stillLive, ...group])', '']], cutOff],
  ]
  const quiet = console.log
  for (const [name, mutations, check] of cases) {
    const broken = load(mutations)
    let failed = null
    console.log = () => {}
    try { await check(broken) } catch (error) { failed = error } finally { console.log = quiet }
    assert.ok(failed, `mutant "${name}" passed ${check.name}`)
    console.log(`PASS control: mutant "${name}" fails ${check.name}: ${String(failed.message).split('\n')[0].slice(0, 90)}`)
  }
}

/** Turns the trigger text back into the one before: a refusal of its own, then log lines that read apply_pass. */
const THREE_READS = [
  ["ON ${on} BEGIN`, ...lines,", "ON ${on} BEGIN`, `  SELECT RAISE(ABORT,'database_moved') WHERE EXISTS(SELECT 1 FROM ${MOVE_ROUTE_TABLE}\\n    WHERE id=1 AND apply_pass=0 AND (phase NOT IN ('live','ready','holding') OR (phase='holding' AND hold_until>unixepoch('now','subsec'))));`, ...lines,"],
  ["SELECT '${table}', CASE WHEN ${WRITABLE} THEN ${rid} ELSE RAISE(ABORT,'database_moved') END FROM ${MOVE_ROUTE_TABLE} WHERE id=1 AND apply_pass=0${when ? ` AND ${when}` : ''};", "SELECT '${table}', ${rid} WHERE ${when ? `${when} AND ` : ''}${NOT_APPLYING};"],
]

const MADE_UP = `
CREATE TABLE plain(id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);
CREATE TABLE uniq(id INTEGER PRIMARY KEY, k TEXT UNIQUE, v TEXT);
CREATE TABLE comp(a TEXT, b INTEGER, v TEXT, PRIMARY KEY(a,b));
CREATE TABLE parent(id INTEGER PRIMARY KEY, k TEXT UNIQUE, v TEXT);
CREATE TABLE child(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) ON DELETE CASCADE);
CREATE TABLE childnull(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) ON DELETE SET NULL);
CREATE TABLE childkeep(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) ON DELETE RESTRICT);
CREATE TABLE childup(id INTEGER PRIMARY KEY, pk TEXT REFERENCES parent(k) ON UPDATE CASCADE);
CREATE TABLE side(id INTEGER PRIMARY KEY, n INTEGER);
CREATE TRIGGER shop_a AFTER INSERT ON plain BEGIN INSERT INTO side(n) VALUES(NEW.id); UPDATE side SET n=n+1 WHERE n=NEW.id; END;
CREATE TRIGGER shop_b AFTER UPDATE ON plain BEGIN UPDATE plain SET v=NEW.v||'!' WHERE id=NEW.id AND v NOT LIKE '%!'; END;
CREATE TABLE settings(key TEXT UNIQUE, alt TEXT UNIQUE, value TEXT);
CREATE TABLE system_flags(id INTEGER PRIMARY KEY, key TEXT UNIQUE, value TEXT);
`

/** Every statement kind of the review's table, then each write in each phase; [label, sql] or a route change. */
function statementKinds() {
  const kinds = [
    ['insert', "INSERT INTO plain(v) VALUES('a')"],
    ['update', "UPDATE plain SET v='b' WHERE id=1"],
    ['insert select', "INSERT INTO uniq(id,k,v) SELECT value, 'k'||value, 'x' FROM json_each('[1,2,3,4,5]')"],
    ['update of 0 rows', "UPDATE uniq SET v='q' WHERE id=99"],
    ['update to the same value', "UPDATE uniq SET v='x' WHERE id=1"],
    ['delete of 0 rows', 'DELETE FROM uniq WHERE id=99'],
    ['ignored insert', "INSERT OR IGNORE INTO uniq(k,v) VALUES('k1','z')"],
    ['one of two ignored', "INSERT OR IGNORE INTO uniq(k,v) VALUES('k1','z'),('k6','z')"],
    ['do nothing', "INSERT INTO uniq(k,v) VALUES('k1','z') ON CONFLICT(k) DO NOTHING"],
    ['upsert', "INSERT INTO uniq(k,v) VALUES('k1','up') ON CONFLICT(k) DO UPDATE SET v=excluded.v"],
    ['upsert where false', "INSERT INTO uniq(k,v) VALUES('k1','up') ON CONFLICT(k) DO UPDATE SET v=excluded.v WHERE 0"],
    ['changed primary key', 'UPDATE uniq SET id=50 WHERE id=5'],
    ['update or ignore blocked', "UPDATE OR IGNORE uniq SET k='k1' WHERE id=2"],
    ['delete', 'DELETE FROM uniq WHERE id=2'],
    ['delete without where', 'DELETE FROM uniq'],
    ['combined key insert', "INSERT INTO comp VALUES('a',1,'x'),('a',2,'x')"],
    ['combined key change', 'UPDATE comp SET b=9 WHERE b=1'],
    ['parents', "INSERT INTO parent VALUES(1,'p1','x'),(2,'p2','x'),(3,'p3','x')"],
    ['children', 'INSERT INTO child VALUES(1,1),(2,1),(3,2); INSERT INTO childnull VALUES(1,1); INSERT INTO childup VALUES(1,\'p2\'); INSERT INTO childkeep VALUES(1,3)'],
    ['cascade and set null', 'DELETE FROM parent WHERE id=1'],
    ['on update cascade', "UPDATE parent SET k='p2b' WHERE id=2"],
    ['restrict', 'DELETE FROM parent WHERE id=3'],
    ['settings rows', "INSERT INTO settings VALUES('old1','alt1','x'),('old2','alt2','x'),('old3',NULL,'x')"],
    ['replace that removes two rows', "INSERT OR REPLACE INTO settings VALUES('old1','alt2','new')"],
    ['replace with a NULL key part', "REPLACE INTO settings VALUES('old3',NULL,'new')"],
    ['flags', "INSERT INTO system_flags VALUES(10,'a','x'),(11,'b','x'),(12,'c','x')"],
    ['replace by row number and key', "INSERT OR REPLACE INTO system_flags VALUES(10,'b','n')"],
    ['replace of many', "INSERT OR REPLACE INTO system_flags(key,value) SELECT value,'m' FROM json_each('[\"b\",\"c\",\"c\",\"d\"]')"],
    ['ignored on a replaced table', "INSERT OR IGNORE INTO system_flags(key,value) VALUES('b','z')"],
    ['replace of an unlisted table', "INSERT OR REPLACE INTO plain(id,v) VALUES(1,'r')"],
    ['rolled back', "BEGIN; INSERT OR REPLACE INTO settings VALUES('old1','alt9','r'); ROLLBACK"],
  ]
  const phases = [['live', 0], ['ready', 0], ['holding', 3600], ['holding', -1], ['follower', 0], ['left', 0], ['returning', 0]]
  for (const [phase, offset] of phases) {
    for (const pass of [0, 1]) {
      kinds.push([`route ${phase} ${offset} pass ${pass}`, `UPDATE _move_route SET phase='${phase}', hold_until=${offset ? `unixepoch('now','subsec')+(${offset})` : 'NULL'}, apply_pass=${pass}`])
      const n = kinds.length
      for (const [name, sql] of [
        ['insert', `INSERT INTO uniq(id,k,v) VALUES(${1000 + n},'p${n}','x')`],
        ['update', "UPDATE parent SET v=v||'.' WHERE id=2"],
        ['renumber', 'UPDATE comp SET rowid=rowid+100'],
        ['delete', 'DELETE FROM side WHERE id=(SELECT max(id) FROM side)'],
        ['replace', `INSERT OR REPLACE INTO settings VALUES('old1','alt${n}','z')`],
        ['ignored', "INSERT OR IGNORE INTO settings VALUES('old1','q','z')"],
        ['update or ignore', "UPDATE OR IGNORE comp SET v='z'"],
        ['nothing to update', "UPDATE uniq SET v='q' WHERE id=99999"],
      ]) kinds.push([`${name} in ${phase} ${offset} pass ${pass}`, sql])
    }
  }
  return kinds
}

async function statementResults(core) {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON;' + MADE_UP)
  await installed(core, db)
  const tables = captured(db)
  const results = []
  for (const [label, sql] of statementKinds()) {
    const before = db.prepare('SELECT total_changes() AS n').get().n
    let error = null
    try { db.exec(sql) } catch (failure) { error = failure.message; if (db.isTransaction) db.exec('ROLLBACK') }
    const counts = db.prepare('SELECT changes() AS changes, total_changes() AS total, last_insert_rowid() AS last').get()
    results.push({
      label, error, changes: Number(counts.changes), total: Number(counts.total - before), last: Number(counts.last),
      log: log(db), rows: [...snapshot(db, tables)].sort(), keys: db.prepare('SELECT * FROM _move_key ORDER BY tbl, keyno, rid').all().map((row) => Object.values(row).join(':')),
    })
  }
  return results
}

/** One read of the route row per log line gives the same results as the separate refusal did, statement by statement. */
async function sameAsThreeReads(core) {
  const after = await statementResults(core)
  const before = await statementResults(load(THREE_READS))
  assert.equal(after.length, before.length)
  for (const [i, result] of after.entries()) assert.deepEqual(result, before[i], result.label)
  const refused = after.filter((one) => /database_moved/.test(one.error ?? '')).length
  assert.ok(refused > 10 && after.filter((one) => /FOREIGN KEY/.test(one.error ?? '')).length === 1, `the kinds reach the refusals (${refused})`)
  console.log(`PASS ${after.length} statements: same rows, log, key map, counts and errors as with the separate refusal (${refused} refused)`)
}

const CHECKS = [planIgnoresTheMove, everyTable, everyPhase, writeShapes, cutOff, smallGroups, repair, gapStays, removeShut, unsupportedKeys, keyMapLeftOut, genOnce, markStaysPut, logNumbers, rareShapes, savesDuringInstall, twoInstalls, sameAsThreeReads, sweep]

async function main() {
  const core = load()
  // MOVE_PURE_ONLY=<pattern> runs only the checks whose name matches, without the broken-module controls.
  const only = process.env.MOVE_PURE_ONLY
  for (const check of CHECKS.filter((one) => !only || new RegExp(only).test(one.name))) await check(core)
  if (!only) await mutants()
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
