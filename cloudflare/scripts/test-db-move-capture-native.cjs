'use strict'
// Change capture of the database move on local D1 (workerd), with the real Worker: two worlds from one seed (the
// read-budget catalogue), one without capture and one with it. The whole takes longer than the release tests give one
// file, so it runs as parts: this file is the part `shapes`, and each test-db-move-capture-<part>-native.cjs sets
// MOVE_CAPTURE_PART and requires it. Every part installs capture and compares the schema text on D1.
//  routes-a to routes-f: every measured write route (scripts/read-budget/writes.cjs), split by ROUTE_SETS, answers the
//     same with capture, and no row that changed is missing from _move_log. Only REFUSED_BY_DESIGN may answer with a
//     refusal, so the others really write. These run on the paid plan: the free one refuses the longer returns and
//     stock sessions before they write.
//  cost: the 3-line sale save, many times, alternating: time, rows read, rows written, under 20 ms slower. The 86-line
//     sale cancel.
//  shapes: single write shapes as SQL (same results, row numbers and errors; rows and time of each), the phases,
//     apply_pass and unixepoch('now','subsec') on D1, and removing leaves the schema as it was.
// MOVE_CAPTURE_MUTANT=no-replace|no-refusal breaks the module (this test must then fail).
// CAPTURE_REPORT=<file> writes the measured tables as markdown.
// Run: node scripts/test-db-move-capture-native.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { bootWorld } = require('./read-budget/world.cjs')
const { writeShapes, measureWrite, routeStatements, resetSequence } = require('./read-budget/writes.cjs')
const { loadMoveCapture } = require('./harness/move_capture_load.cjs')

const MUTANTS = {
  'no-replace': [["...(event === 'insert' ? [", "...(event === 'never' ? ["]],
  'no-refusal': [["RAISE(ABORT,'database_moved')", '1']],
}
const core = loadMoveCapture(MUTANTS[process.env.MOVE_CAPTURE_MUTANT] ?? [])
const SALES = Number(process.env.MOVE_CAPTURE_SALES) || 30
const CANCELS = 11
const ROUTE_SETS = {
  'routes-a': /^w-(login|pay)|^w-sale-(delivery|1-|3-|10-|30-|not|cancel-3)/,
  'routes-b': /^w-(sale-86|discount)/,
  'routes-c': /^w-return/,
  'routes-d': /^w-(stock|unsorted)/,
  'routes-e': /^w-(transfer|shift|adjust|batch|fast)/,
  'routes-f': /^w-(inventory|fee|delivery|customer|supplier|product|read|set|logout)/,
}
const PART = process.env.MOVE_CAPTURE_PART || 'shapes'
assert.ok([...Object.keys(ROUTE_SETS), 'cost', 'shapes'].includes(PART), `MOVE_CAPTURE_PART ${PART}`)
const REPS = 30
/** Over the line limit, and a delete the shop must refuse. */
const REFUSED_BY_DESIGN = ['w-stock-session-60-lines', 'w-delivery-contact-delete-refused']

const report = []
const out = (line = '') => { console.log(line); report.push(line) }
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]
const all = async (db, sql, ...values) => (await db.prepare(sql).bind(...values).all()).results
const master = async (db) => (await all(db, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type, name")).map((row) => ({ ...row }))

async function capturedTables(db) {
  return core.planSchema(await master(db)).tables.filter((table) => !table.virtual && table.name !== 'quota_usage').map((table) => table.name)
}

/** Calls `visit` with a key (table:row number:column block) and a digest for every row. */
async function eachRow(db, tables, visit) {
  for (const table of tables) {
    const columns = (await all(db, `PRAGMA table_info("${table}")`)).map((column) => column.name)
    // D1 returns at most 100 columns.
    for (let from = 0; from < columns.length; from += 90) {
      const select = columns.slice(from, from + 90).map((name, i) => `quote("${name}") AS c${i}`).join(', ')
      for (let after = -1e15; ;) {
        const page = await all(db, `SELECT rowid AS r, ${select} FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT 2000`, after)
        // A digest per row: two whole copies of the catalogue are more than a busy machine can give.
        for (const { r, ...values } of page) visit(`${table}:${r}:${from}`, createHash('sha1').update(JSON.stringify(values)).digest('base64'))
        if (page.length < 2000) break
        after = page.at(-1).r
      }
    }
  }
}

async function snapshot(db, tables) {
  const rows = new Map()
  await eachRow(db, tables, (key, digest) => rows.set(key, digest))
  return rows
}

const logged = async (db) => new Set((await all(db, 'SELECT DISTINCT tbl, rid FROM _move_log')).map((row) => `${row.tbl}:${row.rid}`))

/** Empties `before` as it reads, so only one copy of the digests is held. */
async function assertNoEscape(db, tables, before, label) {
  const changed = new Set()
  const note = (key) => changed.add(key.slice(0, key.lastIndexOf(':')))
  await eachRow(db, tables, (key, digest) => {
    if (before.get(key) !== digest) note(key)
    before.delete(key)
  })
  for (const key of before.keys()) note(key)
  const entries = await logged(db)
  const missed = [...changed].filter((key) => !entries.has(key))
  assert.deepEqual(missed.slice(0, 20), [], `${label}: ${missed.length} rows changed without a log entry`)
  return changed.size
}

/** Answers carry clock times, random ids and clock-based numbers; what is left must be equal. */
function steady(value) {
  if (Array.isArray(value)) return value.map(steady)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !/(_at|At)$|token|receipt_?number|return_?number|shift_?code|duration|elapsed|server_time|timestamp|revision|etag|_ms$|now$/i.test(key)).map(([key, one]) => [key, steady(one)]))
  }
  // Receipt and return numbers are the clock, also inside the search text. Ids go first: a random one can end in 12 digits.
  return typeof value === 'string' ? value.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\b[0-9a-f]{32,}\b/gi, 'ID').replace(/\d{8}[- ]\d{6}/g, 'NUMBER').replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?/g, 'TIME').replace(/\b\d{12,}\b/g, 'N') : value
}

function firstDifference(a, b, at = '') {
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return firstDifference(a[key], b[key], `${at}.${key}`)
    }
  }
  return `${at}: ${JSON.stringify(a)?.slice(0, 200)} became ${JSON.stringify(b)?.slice(0, 200)}`
}

async function routePass(world, shapes) {
  resetSequence()
  const results = new Map()
  for (const shape of shapes) {
    try {
      const m = await measureWrite(world, shape)
      // The capture adds rows, so one pass can cross the row counter's line and the other not: what it does after the answer is left out of both.
      const all = (await world.last()).stmts || []
      const after = all.length - routeStatements(all).length
      results.set(shape.id, { status: m.status, code: m.code, calls: m.calls - after, statements: m.statements - after, rowsRead: m.rowsRead, rowsWritten: m.rowsWritten, ms: m.ms, changed: m.changed, answer: steady(m.json), bgError: m.bgError })
    } catch (error) {
      results.set(shape.id, { thrown: String(error.message).replace(/\d+/g, 'N').slice(0, 200) })
    }
    console.log(`  ${shape.id}: ${results.get(shape.id).status ?? results.get(shape.id).thrown}`)
  }
  return results
}

async function routes(plain, captured, tables) {
  const before = await snapshot(captured.db, tables)
  const every = writeShapes().filter((shape) => shape.variant === 'base')
  // Together the parts run every route once.
  for (const shape of every) assert.equal(Object.values(ROUTE_SETS).filter((set) => set.test(shape.id)).length, 1, `${shape.id} is in one route set`)
  for (const part of Object.keys(ROUTE_SETS)) assert.ok(fs.existsSync(`${__dirname}/test-db-move-capture-${part}-native.cjs`), `${part} has its file`)
  // The seed's second branch is retired, which refuses a one-line transfer. A bulk transfer's preparation opens it, and
  // that shape, which runs next, retires it again.
  const openSecondBranch = every.find((shape) => shape.id === 'w-transfer-bulk-5-lines').prepare
  const shapes = every.filter((shape) => ROUTE_SETS[PART].test(shape.id)).map((shape) => (shape.id !== 'w-transfer-1-line' ? shape : {
    ...shape,
    prepare: async (world) => {
      const row = await shape.prepare(world)
      await openSecondBranch(world)
      return row
    },
  }))
  console.log('write routes without capture')
  const left = await routePass(plain, shapes)
  console.log('write routes with capture')
  const right = await routePass(captured, shapes)
  const changed = await assertNoEscape(captured.db, tables, before, 'write routes')
  const different = []
  out('')
  out('## Write routes (the real Worker, one cold request each)')
  out('')
  out('| Route shape | Status | Rows read, without / with | Rows written, without / with | ms, without / with |')
  out('|---|---|---|---|---|')
  for (const shape of shapes) {
    const a = left.get(shape.id)
    const b = right.get(shape.id)
    out(`| ${shape.id} | ${a.status ?? 'fixture failed'}${a.code ? ` ${a.code}` : ''} | ${a.rowsRead ?? '-'} / ${b.rowsRead ?? '-'} | ${a.rowsWritten ?? '-'} / ${b.rowsWritten ?? '-'} | ${a.ms ?? '-'} / ${b.ms ?? '-'} |`)
    for (const key of ['status', 'code', 'calls', 'statements', 'changed', 'answer', 'thrown', 'bgError']) {
      try { assert.deepStrictEqual(b[key], a[key]) } catch { different.push(`${shape.id}.${key}${firstDifference(a[key], b[key])}`) }
    }
  }
  assert.deepEqual(different, [], 'capture changed an answer')
  const refused = shapes.filter((shape) => !(left.get(shape.id).status < 300)).map((shape) => shape.id)
  assert.deepEqual(refused, shapes.filter((shape) => REFUSED_BY_DESIGN.includes(shape.id)).map((shape) => shape.id), 'a route was refused, so its write was not tried')
  console.log(`PASS ${PART}: ${shapes.length} of ${every.length} write routes answer the same (${shapes.length - refused.length} with a success status, ${refused.length} refused by design); ${changed} changed rows, all logged`)
}

async function sales(plain, captured) {
  const shape = writeShapes().find((one) => one.id === 'w-sale-3-lines')
  const samples = { plain: [], captured: [] }
  // The write shapes end with a sign-out.
  await plain.login()
  await captured.login()
  for (let i = 0; i < SALES; i += 1) {
    const pair = [['plain', plain], ['captured', captured]]
    if (i % 2) pair.reverse()
    for (const [name, world] of pair) {
      const body = await shape.prepare(world)
      const saved = await world.send('POST', '/api/sales', body)
      assert.ok(saved.status < 300, `${name} sale ${i}: ${saved.status} ${saved.text.slice(0, 200)}`)
      samples[name].push(saved)
    }
  }
  const of = (name, key) => samples[name].map((one) => one[key])
  out('')
  out(`## 3-line sale save, ${SALES} each, alternating (the saving request only)`)
  out('')
  out('| | without capture | with capture |')
  out('|---|---|---|')
  for (const [label, read] of [['median ms', (n) => median(of(n, 'ms'))], ['95th percentile ms', (n) => percentile(of(n, 'ms'), 0.95)], ['rows read (median)', (n) => median(of(n, 'rr'))], ['rows written (median)', (n) => median(of(n, 'rw'))], ['D1 calls (median)', (n) => median(of(n, 'calls'))], ['statements (median)', (n) => median(of(n, 'statements'))]]) {
    out(`| ${label} | ${read('plain')} | ${read('captured')} |`)
  }
  const slower = median(of('captured', 'ms')) - median(of('plain', 'ms'))
  out('')
  out(`Median difference: ${slower} ms.`)
  return slower
}

async function cancels(plain, captured) {
  const shape = writeShapes().find((one) => one.id === 'w-sale-86-cancel')
  const samples = { plain: [], captured: [] }
  await plain.login()
  await captured.login()
  for (let i = 0; i < CANCELS; i += 1) {
    const pair = [['plain', plain], ['captured', captured]]
    if (i % 2) pair.reverse()
    for (const [name, world] of pair) {
      const id = await shape.prepare(world)
      const done = await shape.run(world, world.send, id)
      assert.ok(done.status < 300, `${name} cancel ${i}: ${done.status} ${done.text.slice(0, 200)}`)
      samples[name].push(done)
    }
  }
  const of = (name, key) => median(samples[name].map((one) => one[key]))
  out('')
  out(`## 86-line sale cancel, ${CANCELS} each, alternating (the cancelling request only)`)
  out('')
  out('| | without capture | with capture |')
  out('|---|---|---|')
  for (const [label, key] of [['median ms', 'ms'], ['rows read (median)', 'rr'], ['rows written (median)', 'rw']]) out(`| ${label} | ${of('plain', key)} | ${of('captured', key)} |`)
  console.log('PASS 86-line cancel measured')
}

const PERMIT = "INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')"
const UNPERMIT = "DELETE FROM system_flags WHERE key = 'stock_transaction_permit'"
const permitted = (...sql) => [PERMIT, ...sql, UNPERMIT]
const product = (id) => `INSERT INTO products(id, name, name_key, name_normalized, barcode, sku, is_active) VALUES (${id}, 'Capture Cream ${id}', 'capture cream ${id}', 'capture cream ${id}', '777${id}', 'CAP-${id}', 1)`

/** [name, setup(i), measured(i)], each a list of statements run as one batch on both databases. */
const SHAPES = [
  ['insert', null, (i) => [`INSERT INTO categories(name) VALUES ('cap-${i}')`]],
  ['update', null, (i) => [`UPDATE categories SET name = 'cap-u-${i}' WHERE name = 'cap-${i}'`]],
  ['delete', null, (i) => [`DELETE FROM categories WHERE name = 'cap-u-${i}'`]],
  ['insert returning', null, (i) => [`INSERT INTO categories(name) VALUES ('ret-${i}') RETURNING id, name`]],
  ['upsert (settings)', null, (i) => [`INSERT INTO settings(key, value) VALUES ('cap-upsert', '${i}') ON CONFLICT(key) DO UPDATE SET value = excluded.value RETURNING key, value`]],
  ['ignored insert', null, () => ["INSERT OR IGNORE INTO categories(name) VALUES ('ret-0')"]],
  // The lock and first-writer claims (lib/maintenance.ts, lib/cronRotationStore.ts) read "did it insert" from meta.changes.
  ['DO NOTHING on an existing row (settings)', null, () => ["INSERT INTO settings(key, value) VALUES ('cap-upsert', 'x') ON CONFLICT(key) DO NOTHING"]],
  ['OR IGNORE on an existing row (system_flags)', (i) => [`INSERT INTO system_flags(key, value) VALUES ('cap-held', '${i}') ON CONFLICT(key) DO UPDATE SET value = excluded.value`], () => ["INSERT OR IGNORE INTO system_flags(key, value) VALUES ('cap-held', 'x')"]],
  ['upsert whose WHERE is false (settings)', null, () => ["INSERT INTO settings(key, value) VALUES ('cap-upsert', 'x') ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE 0"]],
  ['OR REPLACE of a row (settings)', null, (i) => [`INSERT OR REPLACE INTO settings(key, value) VALUES ('cap-upsert', 'r${i}')`]],
  ['OR REPLACE of a row (system_flags)', null, (i) => [`INSERT OR REPLACE INTO system_flags(key, value) VALUES ('cap-flag', '${i}')`]],
  // A row from before the log was emptied: only the replacing write can log the number that leaves.
  ['OR REPLACE of an older row (settings)', null, (i) => [`INSERT OR REPLACE INTO settings(key, value) VALUES ('cap-old-${i}', 'r')`]],
  ['changed row number', null, (i) =>[`UPDATE categories SET id = id + 100000 WHERE name = 'ret-${i}'`]],
  ['update 100 products', null, (i) => [`UPDATE products SET low_stock_threshold = ${i % 5} WHERE id IN (SELECT id FROM products ORDER BY id LIMIT 100)`]],
  ['cascade delete (user, 2 notes)', (i) => [`INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (${970000 + i}, 'cap${i}', 'c', 'x', '{}', 1)`, `INSERT INTO user_notes(user_id, content) VALUES (${970000 + i}, 'a'), (${970000 + i}, 'b')`], (i) => [`DELETE FROM users WHERE id = ${970000 + i}`]],
  ['set-null delete', (i) => [`INSERT INTO action_history(id, scope, label) VALUES (${970000 + i}, 'global', 'x')`,
    `INSERT INTO product_conflict_merge_runs(id, actor_id, request_id, request_digest, manifest_version, manifest_digest, request_json) VALUES ('cap${i}', 901, 'cap${i}', 'd', 1, 'm', '{}')`,
    `INSERT INTO product_conflict_merge_run_cases(run_id, ordinal, case_key, keeper_product_id, merged_product_id, expected_state_digest, operation_id, action_history_id) VALUES ('cap${i}', 0, 'k', 1001, 1002, 'd', 'cap-op-${i}', ${970000 + i})`],
  (i) => [`DELETE FROM action_history WHERE id = ${970000 + i}`]],
  ['restrict refusal', (i) => [`INSERT INTO shift_sessions(id, shift_code, user_id, business_date, opened_at, closed_at) VALUES (${970000 + i}, 'CAP-${i}', ${970000 + i}, '2020-01-01', '2020-01-01T01:00:00Z', '2020-01-01T02:00:00Z')`,
    `INSERT INTO shift_session_amendments(shift_session_id, actor_user_id, reason, before_json, after_json) VALUES (${970000 + i}, 901, 'x', '{}', '{}')`],
  (i) => [`DELETE FROM shift_sessions WHERE id = ${970000 + i}`]],
  ['product insert (shop triggers)', null, (i) => permitted(product(960000 + i))],
  ['product delete (shop triggers)', null, (i) => permitted(`DELETE FROM products WHERE id = ${960000 + i}`)],
]

async function send(db, statements) {
  const started = performance.now()
  try {
    const results = await db.batch(statements.map((sql) => db.prepare(sql)))
    const sum = (key) => results.reduce((total, one) => total + (Number(one.meta[key]) || 0), 0)
    return {
      ms: performance.now() - started, rowsRead: sum('rows_read'), rowsWritten: sum('rows_written'), changes: results.map((one) => one.meta.changes),
      // Callers ask meta.changes "did my row change", so zero must stay zero.
      answer: steady(results.map((one, i) => ({ rows: one.results, changed: one.meta.changes > 0, last: /^\s*INSERT/i.test(statements[i]) && one.meta.changes > 0 ? one.meta.last_row_id : null }))),
    }
  } catch (error) {
    return { ms: performance.now() - started, rowsRead: 0, rowsWritten: 0, changes: [], answer: { error: String(error.message) } }
  }
}

async function shapes(plain, captured, tables) {
  // One more than is replaced, so no replaced row is the last one and gets its own number back.
  const older = Array.from({ length: REPS + 1 }, (_, i) => `INSERT INTO settings(key, value) VALUES ('cap-old-${i}', '1')`)
  for (const world of [plain, captured]) await world.db.batch(older.map((sql) => world.db.prepare(sql)))
  const before = await snapshot(captured.db, tables)
  // All but the newest, which the log keeps.
  await captured.db.prepare('DELETE FROM _move_log WHERE seq < (SELECT max(seq) FROM _move_log)').run()
  out('')
  out(`## Single write shapes as SQL, ${REPS} times each (one batch per shape)`)
  out('')
  out('| Shape | Rows read, without / with | Rows written, without / with | median ms, without / with | meta.changes, without / with |')
  out('|---|---|---|---|---|')
  const different = []
  for (const [name, setup, measured] of SHAPES) {
    const samples = [[], []]
    for (let i = 0; i < REPS; i += 1) {
      const order = i % 2 ? [1, 0] : [0, 1]
      for (const side of order) {
        const db = [plain, captured][side].db
        if (setup) { const made = await send(db, setup(i)); assert.equal(made.answer.error, undefined, `${name} setup: ${made.answer.error}`) }
        samples[side].push(await send(db, measured(i)))
      }
      const [a, b] = [samples[0].at(-1), samples[1].at(-1)]
      try { assert.deepStrictEqual(b.answer, a.answer) } catch { different.push(`${name} #${i}: ${JSON.stringify(a.answer).slice(0, 300)} became ${JSON.stringify(b.answer).slice(0, 300)}`) }
      if (name === 'restrict refusal') assert.match(a.answer.error ?? '', /FOREIGN KEY|constraint/i, 'the restrict link refuses')
      else assert.equal(a.answer.error, undefined, `${name}: ${a.answer.error}`)
    }
    const last = (side, key) => samples[side][1][key]
    const ms = (side) => median(samples[side].map((one) => one.ms)).toFixed(1)
    out(`| ${name} | ${last(0, 'rowsRead')} / ${last(1, 'rowsRead')} | ${last(0, 'rowsWritten')} / ${last(1, 'rowsWritten')} | ${ms(0)} / ${ms(1)} | ${JSON.stringify(last(0, 'changes'))} / ${JSON.stringify(last(1, 'changes'))} |`)
  }
  assert.deepEqual(different.slice(0, 10), [], 'capture changed an answer')
  const changed = await assertNoEscape(captured.db, tables, before, 'write shapes')
  console.log(`PASS ${SHAPES.length} write shapes: same results, row numbers and errors; ${changed} changed rows, all logged`)
}

async function phases(db) {
  const clock = (await all(db, "SELECT unixepoch('now','subsec') AS t, unixepoch('now') AS whole"))[0]
  assert.ok(Math.abs(clock.t - Date.now() / 1000) < 60 && typeof clock.t === 'number', `unixepoch('now','subsec') on D1: ${clock.t}`)
  const fraction = []
  for (let i = 0; i < 5; i += 1) fraction.push((await all(db, "SELECT unixepoch('now','subsec') AS t"))[0].t % 1)
  assert.ok(fraction.some((one) => one !== 0), 'it has a fraction of a second')
  const route = (phase, hold = 'NULL', pass = 0) => db.prepare(`UPDATE _move_route SET phase = '${phase}', hold_until = ${hold}, apply_pass = ${pass} WHERE id = 1`).run()
  const write = (value) => db.prepare(`INSERT INTO settings(key, value) VALUES ('cap-phase', '${value}') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run()
  const size = async () => (await all(db, 'SELECT count(*) AS n FROM _move_log'))[0].n
  await write('start')
  for (const [phase, hold, open] of [['holding', "unixepoch('now','subsec') + 3600", false], ['holding', "unixepoch('now','subsec') - 0.001", true], ['left', 'NULL', false], ['returning', 'NULL', false], ['follower', 'NULL', false], ['ready', 'NULL', true], ['live', 'NULL', true]]) {
    await route(phase, hold)
    const at = await size()
    if (open) {
      await write(phase)
      assert.ok(await size() > at, `${phase}: logged`)
    } else {
      await assert.rejects(write(phase), /database_moved/, `${phase}: refused`)
      await assert.rejects(db.batch([db.prepare("INSERT INTO categories(name) VALUES ('held')")]), /database_moved/, `${phase}: a batch is refused`)
      assert.equal(await size(), at, `${phase}: nothing logged`)
      assert.equal((await all(db, "SELECT count(*) AS n FROM categories WHERE name = 'held'"))[0].n, 0)
      await db.batch([db.prepare('UPDATE _move_route SET apply_pass = 1'), db.prepare(`UPDATE settings SET value = 'runner' WHERE key = 'cap-phase'`), db.prepare('UPDATE _move_route SET apply_pass = 0')])
      assert.equal(await size(), at, `${phase}: the runner's write is not logged`)
    }
  }
  console.log("PASS unixepoch('now','subsec'), every phase and apply_pass on D1")
}

async function install(world) {
  // A restart of the world replaces world.db.
  const driver = core.createD1Driver({ prepare: (sql) => world.db.prepare(sql), batch: (statements) => world.db.batch(statements) })
  const groups = []
  const timed = { ...driver, atomic: async (stmts, options) => {
    const started = performance.now()
    const results = await driver.atomic(stmts, options)
    if (stmts.some((one) => /^(CREATE|DROP) TRIGGER/.test(one.sql))) groups.push(performance.now() - started)
    return results
  } }
  return { driver, timed, groups }
}

async function removal({ driver, timed, groups, db, before }) {
  groups.length = 0
  let started = performance.now()
  await core.removeCapture(timed)
  out('')
  out(`Remove: ${(performance.now() - started).toFixed(0)} ms, ${groups.length} groups, longest ${Math.max(...groups).toFixed(0)} ms.`)
  assert.deepEqual(await master(db), before, 'removing leaves the schema byte-equal on D1')
  console.log('PASS removed: schema byte-equal')
  // A database that has left: the removal is refused, then opens it and goes in the same groups.
  const liveGroups = groups.length
  await core.installCapture(driver, { phase: 'left', gen: 2 })
  await assert.rejects(core.removeCapture(driver), /move_remove_needs_confirm/)
  groups.length = 0
  started = performance.now()
  await core.removeCapture(timed, { confirmPhase: 'left' })
  out(`Remove in phase left: ${(performance.now() - started).toFixed(0)} ms, ${groups.length} groups, longest ${Math.max(...groups).toFixed(0)} ms.`)
  assert.equal(groups.length, liveGroups)
  assert.deepEqual(await master(db), before)
  console.log('PASS removed in phase left, a table at a time')
}

async function main() {
  const tier = PART in ROUTE_SETS ? 'paid' : 'free'
  const plain = await bootWorld({ tier, seedTier: 'free' })
  const captured = await bootWorld({ tier, seedTier: 'free' })
  try {
    const before = await master(captured.db)
    const tables = await capturedTables(captured.db)
    const { driver, timed, groups } = await install(captured)
    let started = performance.now()
    await core.installCapture(timed, { phase: 'live', gen: 1 })
    const installMs = performance.now() - started
    const installed = await master(captured.db)
    assert.deepEqual(await core.captureComplete(driver), { complete: true, problems: [] }, 'installed on D1 with the text it compares')
    const triggers = (await master(captured.db)).filter((row) => row.type === 'trigger' && /^_move_[iud]_/.test(row.name)).length
    assert.equal(triggers, tables.length * 3)
    out(`# Capture cost on local D1`)
    out('')
    out(`${tables.length} tables, ${triggers} triggers. Install: ${installMs.toFixed(0)} ms, ${groups.length} groups, longest ${Math.max(...groups).toFixed(0)} ms.`)
    if (PART in ROUTE_SETS) {
      await routes(plain, captured, tables)
      assert.deepEqual(await core.captureComplete(driver), { complete: true, problems: [] }, 'the routes left capture complete')
      assert.deepEqual(await master(captured.db), installed, 'the routes left the schema as the install did')
    }
    if (PART === 'cost') {
      const slower = await sales(plain, captured)
      await cancels(plain, captured)
      assert.ok(slower < 20, `the 3-line sale is ${slower} ms slower with capture`)
      console.log('PASS 3-line sale under 20 ms slower on local D1')
    }
    if (PART === 'shapes') {
      await shapes(plain, captured, tables)
      await phases(captured.db)
      await removal({ driver, timed, groups, db: captured.db, before })
    }
    if (process.env.CAPTURE_REPORT) fs.writeFileSync(process.env.CAPTURE_REPORT, report.join('\n') + '\n')
  } finally {
    await plain.dispose()
    await captured.dispose()
  }
}

// A run that ends without this line was ended from outside or crashed natively.
process.on('exit', (code) => console.log(`process exit ${code}, ${Math.round(process.memoryUsage().rss / 1e6)} MB resident`))
main().catch((error) => { console.error(error); process.exitCode = 1 })
