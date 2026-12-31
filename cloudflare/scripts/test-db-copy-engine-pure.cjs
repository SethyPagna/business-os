'use strict'
// The database copy tool (src/lib/dbCopy.ts) end to end: an old database behind a D1 double, a fake Turso, and back.
// Checks, and what each rejects:
//  1. A full copy verifies; every table has the same rows with the same types and bytes on both sides; skipped tables are
//     empty; schema objects are the same; no trigger ran while loading (a planted trigger writes nothing).
//  2. Each source row is read exactly twice.
//  3. Interrupted: small budgets, lost and dropped requests, and two runners at once leave no duplicate and no gap.
//  4. The verifier reports: a changed value, a missing row, an extra row, a dropped index, a dropped trigger, a lower next
//     id, a search index that differs, and a source written during the copy.
//  5. A planted name in a failing row is in no answer, job row, log line or thrown error.
//  6. Refusals: missing or malformed Turso settings, an already switched source, a used target, IMPORT_DB, no lock.
//  7. The copy back into a fresh database that enforces foreign keys equals the original.
// Run: node scripts/test-db-copy-engine-pure.cjs
const assert = require('node:assert/strict')
const util = require('node:util')
const { DatabaseSync } = require('./harness/db_copy_rewind.cjs')
const { world, migrated, lock, permitted, drive, dump, objects, TOKEN, TURSO_URL, SEARCH_TERMS } = require('./harness/db_copy_world.cjs')
const { d1Over } = require('./harness/db_backend_world.cjs')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')

const logged = []
for (const name of ['log', 'warn', 'error', 'info', 'debug']) {
  const real = console[name].bind(console)
  console[name] = (...args) => { logged.push(util.format(...args)); if (name === 'log') real(...args) }
}

const refusal = (code) => (error) => error.code === code

const FEE_ROWS = 300

// The chain seeds no expenses, so the row floors below need the test's own.
function withFees(w) {
  const add = w.data.prepare("INSERT INTO fees(fee_type, label, amount_usd, amount_khr, fee_date, notes) VALUES (?, ?, ?, ?, '2026-01-15', ?)")
  const notes = [null, 'ការចំណាយសាកល្បង', 'long '.repeat(400)]
  for (let i = 1; i <= FEE_ROWS; i += 1) add.run(i % 3 ? 'expense' : 'delivery', `Made-up fee ${i}`, i % 5 ? i / 4 : -i / 4, i * 100, notes[i % 3])
  assert.deepEqual({ ...w.data.prepare("SELECT sum(notes IS NULL) > 0 AS none, sum(amount_usd < 0) > 0 AS negative, sum(instr(notes, 'ការ') > 0) > 0 AS khmer, sum(length(notes) = 2000) > 0 AS long FROM fees WHERE label LIKE 'Made-up fee %'").get() }, { none: 1, negative: 1, khmer: 1, long: 1 }, 'the made-up rows hold the values they are for')
  return w
}

async function started(w, input = {}) {
  await w.core.createCopyJob(w.ends(), { jobId: w.jobId, searchTerms: SEARCH_TERMS, ...input })
  return w
}

const jobOf = async (w) => (await w.core.readCopyJob(w.ends().target, w.jobId)).job

async function finished(w, options) {
  const result = await drive(w.core, w.ends, w.jobId, options)
  const job = await jobOf(w)
  return { ...result, job }
}

function sameData(source, target, job) {
  let rows = 0
  for (const name of job.order) {
    const progress = job.tables[name]
    if (progress.cls === 'skip') assert.equal(Number(target.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n), 0, `${name} is skipped`)
    if (progress.cls !== 'copy') continue
    const want = dump(source, name)
    assert.deepEqual(dump(target, name), want, `${name}: rows, types and bytes`)
    assert.equal(progress.rows, want.length, `${name}: counted`)
    rows += want.length
  }
  return rows
}

async function fullCopy() {
  const w = withFees(world())
  // A trigger that would add a row for every loaded product: created last, it must not have run.
  w.data.exec("CREATE TRIGGER copy_test_tg AFTER INSERT ON products BEGIN INSERT INTO categories(name) VALUES ('fired ' || new.id); END")
  await started(w)
  const { outcome, job } = await finished(w)
  assert.equal(outcome, 'verified', JSON.stringify(job.failure))
  const rows = sameData(w.data, w.target, job)
  assert.ok(rows > 400, `${rows} rows compared`)
  assert.deepEqual(objects(w.target), objects(w.data), 'tables, indexes, views and triggers')
  assert.equal(w.target.prepare("SELECT password FROM users WHERE id=901").get().password, 'pbkdf2$stored$hash', 'the password hash arrives')
  assert.equal(w.target.prepare("SELECT hex(value) AS h FROM settings WHERE key='copy_nul'").get().h, '610062')
  assert.equal(w.target.prepare("SELECT CAST(value AS TEXT) AS v FROM settings WHERE key='copy_int64'").get().v, '9223372036854775807')
  assert.ok(w.data.prepare('SELECT count(*) AS n FROM user_sessions').get().n > 0 && job.tables.user_sessions.rows === 0, 'sessions are not copied')
  assert.ok(w.target.prepare("SELECT value FROM system_flags WHERE key='maintenance'").get().value.includes(w.jobId), 'the lock travels with the data')
  assert.equal(job.search.length, SEARCH_TERMS.length * 10)
  assert.ok(job.search.every((check) => check.same))
  for (const term of [0, 1, 2]) assert.ok(job.search.some((check) => check.term === term && check.source > 0), `term ${term} finds something`)
  const hits = (table, term) => job.search.find((check) => check.table === table && check.term === term).source
  assert.ok(hits('products_fts', 0) === 10 && hits('products_fts', 1) === 10 && hits('products_fts_name_trigram', 2) === 10, 'English, Khmer and a three-letter partial')

  // 2. Twice each: once to copy, once to prove the source did not move.
  for (const name of job.order) {
    if (job.tables[name].cls !== 'copy') { assert.equal(w.reads.get(name), undefined, `${name} is never read`); continue }
    assert.equal(w.reads.get(name) ?? 0, 2 * job.tables[name].rows, `${name}: each source row read twice`)
    assert.equal(job.tables[name].rowsRead, 3 * job.tables[name].rows, `${name}: and the job reports it, with the size look before each copied page`)
  }
  assert.equal(w.data.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%copy_job'").get().n, 0, 'the old database holds no job table')
  w.server.close()
  console.log(`PASS a full copy: ${rows} rows equal, ${job.order.length} tables, searches equal, each source row read twice`)
}

/** Khmer texts take three bytes a letter; a page is limited in bytes, so the next look must be reckoned in bytes too. */
async function longKhmerRows() {
  const w = world()
  const add = w.data.prepare("INSERT INTO fees(fee_type, label, amount_usd, amount_khr, fee_date, notes) VALUES ('expense', 'Made-up long note', 1, 0, '2026-01-15', ?)")
  const ROWS = 600
  for (let i = 0; i < ROWS; i += 1) add.run('ក'.repeat(1500))
  const PAGE = 200
  await started(w, { pageRows: PAGE })
  const { outcome, job } = await finished(w)
  assert.equal(outcome, 'verified', JSON.stringify(job.failure))
  const { rows, rowsRead } = job.tables.fees
  assert.equal(rows, ROWS)
  assert.ok(rowsRead <= 3 * rows + PAGE, `${rowsRead} rows read for ${rows} rows`)
  w.server.close()
  console.log(`PASS long Khmer rows: ${rowsRead} rows read for ${rows}, within three each and one page`)
}

/** A search word that finds nothing in an index compares nothing there: the job says which index. */
async function searchFindsNothing() {
  const w = world()
  await started(w, { searchTerms: ['qqqqq', 'Cream'] })
  const { outcome, job } = await finished(w)
  assert.equal(outcome, 'verified', JSON.stringify(job.failure))
  const indexes = [...new Set(job.search.map((check) => check.table))].sort()
  const empty = indexes.filter((table) => job.search.every((check) => check.table !== table || check.source === 0))
  assert.ok(empty.length >= 1 && !empty.includes('products_fts'), `control: ${empty.length} of ${indexes.length} indexes find nothing`)
  assert.deepEqual(job.warnings.filter((code) => code.startsWith('search_found_nothing')), empty.map((table) => `search_found_nothing:${table}`))
  w.server.close()
  console.log(`PASS warned: ${empty.length} of ${indexes.length} search indexes in which no word found anything`)
}

async function interrupted() {
  const w = withFees(world())
  await started(w, { pageRows: 25 })
  let lost = 0
  const result = await finished(w, {
    budget: 4,
    each: (step) => {
      if (step % 7 === 3) { w.server.next({ drop: 'after' }); lost += 1 }
      if (step % 11 === 5) w.server.next({ drop: 'before' })
    },
  })
  assert.equal(result.outcome, 'verified', JSON.stringify(result.job.failure))
  assert.ok(result.steps > 100 && result.thrown > 10 && lost > 10, `${result.steps} steps, ${result.thrown} retried`)
  assert.ok(sameData(w.data, w.target, result.job) > 400)
  w.server.close()
  console.log(`PASS ${result.steps} short steps with ${result.thrown} lost or dropped requests: no duplicate, no gap`)

  const two = world()
  await started(two, { pageRows: 50 })
  let stale = 0
  for (let step = 0; step < 6000; step += 1) {
    const outcomes = await Promise.all([two.core.runCopyStep(two.ends(), two.jobId, 6), two.core.runCopyStep(two.ends(), two.jobId, 6)])
    stale += outcomes.filter((one) => one === 'stale').length
    if (outcomes.includes('verified')) break
  }
  const job = await jobOf(two)
  assert.equal(job.state, 'verified', JSON.stringify(job.failure))
  assert.ok(stale > 5, `${stale} times the second runner stood back`)
  sameData(two.data, two.target, job)
  two.server.close()
  console.log(`PASS two runners at once: ${stale} stale batches refused, no duplicate`)
}

async function verifierControls() {
  const w = world()
  await started(w)
  assert.equal((await finished(w)).outcome, 'verified')
  const reported = async (label, code, table, damage, repair) => {
    damage()
    await w.core.reverifyCopyJob(w.ends(), w.jobId)
    const { outcome, job } = await finished(w)
    assert.equal(outcome, 'failed', `${label} was accepted`)
    assert.deepEqual([job.failure.code, job.failure.table], [code, table], label)
    await assert.rejects(w.core.resumeCopyJob(w.ends(), w.jobId), refusal('job_needs_new_target'))
    repair()
    await w.core.reverifyCopyJob(w.ends(), w.jobId)
    assert.equal((await finished(w)).outcome, 'verified', `${label}: repaired`)
    console.log(`PASS reported: ${label} (${code})`)
  }
  const target = (sql) => () => w.target.exec(sql)
  const source = (sql) => () => w.data.exec(sql)
  // The target's own triggers would follow a change into the search indexes; they are set aside around it.
  const quietly = (sql) => () => {
    const triggers = w.target.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger'").all()
    for (const trigger of triggers) w.target.exec(`DROP TRIGGER "${trigger.name}"`)
    w.target.exec(sql)
    for (const trigger of triggers) w.target.exec(trigger.sql)
  }
  await reported('one changed value', 'target_differs', 'products', quietly("UPDATE products SET sku='changed' WHERE id=7"), quietly("UPDATE products SET sku='SKU-7' WHERE id=7"))
  assert.equal(w.target.prepare("SELECT count(*) AS n FROM sqlite_sequence WHERE name='units'").get().n, 0)
  await reported('one extra row', 'target_differs', 'units', quietly("INSERT INTO units(id, name) VALUES (999, 'extra')"), quietly("DELETE FROM units WHERE id=999; DELETE FROM sqlite_sequence WHERE name='units'"))
  const lot = w.target.prepare('SELECT * FROM categories ORDER BY id LIMIT 1').get()
  await reported('one missing row', 'target_differs', 'categories', quietly(`DELETE FROM categories WHERE id=${lot.id}`), () => {
    const names = Object.keys(lot)
    w.target.prepare(`INSERT INTO categories(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...names.map((n) => lot[n]))
  })
  const index = w.target.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL AND tbl_name='products' LIMIT 1").get()
  await reported('a dropped index', 'schema_differs', 'products', target(`DROP INDEX "${index.name}"`), target(index.sql))
  const trigger = w.target.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='products' LIMIT 1").get()
  await reported('a dropped trigger', 'schema_differs', trigger.name, target(`DROP TRIGGER "${trigger.name}"`), target(trigger.sql))
  const body = w.target.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='products' LIMIT 1").get()
  const changed = body.sql.replace(/\bBEGIN\b[\s\S]*\bEND\b/i, 'BEGIN SELECT 1; END')
  assert.notEqual(changed, body.sql)
  await reported('a changed trigger body', 'schema_differs', body.name, target(`DROP TRIGGER "${body.name}"; ${changed}`), target(`DROP TRIGGER "${body.name}"; ${body.sql}`))
  const next = w.target.prepare("SELECT seq FROM sqlite_sequence WHERE name='categories'").get().seq
  await reported('a lower next id', 'sequence_differs', 'sqlite_sequence', target(`UPDATE sqlite_sequence SET seq=${next - 1} WHERE name='categories'`), target(`UPDATE sqlite_sequence SET seq=${next} WHERE name='categories'`))
  await reported('a search index that differs', 'search_differs', 'products_fts',
    target("INSERT INTO products_fts(products_fts, rowid, name, sku, barcode, brand, category, supplier, description, unit) SELECT 'delete', id, name, sku, barcode, brand, category, supplier, description, unit FROM products WHERE id=4"),
    target("INSERT INTO products_fts(products_fts) VALUES('rebuild')"))
  await reported('a write on the old database during the copy', 'source_changed', 'customers',
    source("UPDATE customers SET name='changed' WHERE id=2"), source("UPDATE customers SET name='Customer 2 Cream' WHERE id=2"))
  w.server.close()
}

/** A row for any table, built from its own columns, so each skipped table can be written without knowing its shape. */
function plantRow(db, table) {
  const columns = db.prepare(`PRAGMA table_xinfo("${table}")`).all()
  const needed = columns.filter((column) => Number(column.hidden) === 0 && !(column.pk && /int/i.test(column.type)) && (column.pk || (column.notnull && column.dflt_value === null)))
  const values = needed.map((column) => (column.name === 'user_id' ? 901 : /int|real|num/i.test(column.type) ? 1 : `${table}-planted`))
  db.exec('PRAGMA ignore_check_constraints=ON')
  db.prepare(`INSERT INTO "${table}"(${needed.map((column) => `"${column.name}"`).join(',')}) VALUES(${needed.map(() => '?').join(',')})`).run(...values)
  db.exec('PRAGMA ignore_check_constraints=OFF')
}

const toVerify = async (w) => {
  for (let step = 0; step < 6000; step += 1) {
    if ((await jobOf(w)).phase === 'verify') return
    assert.equal(await w.core.runCopyStep(w.ends(), w.jobId, 1), 'more')
  }
  throw new Error('never reached verify')
}

/** A child row whose parent is not there. */
function orphan(db) {
  db.exec('PRAGMA foreign_keys=OFF')
  db.prepare('INSERT INTO user_notes(user_id) VALUES (999999)').run()
  return db.prepare('PRAGMA foreign_key_check').all().length > 0
}

/** A copy that has reached the check: made once, and set back to that moment for each case that starts there. */
let kept = null
async function atVerify() {
  if (kept) {
    kept.w.data.rewind(kept.data)
    kept.w.server.db.rewind(kept.turso)
  } else {
    const w = world()
    await started(w)
    await toVerify(w)
    kept = { w, data: await w.data.keep(), turso: await w.server.db.keep() }
  }
  assert.equal((await jobOf(kept.w)).phase, 'verify')
  return kept.w
}

// The fourteen marks of a shop that has been running: the move takes each but the start-up check's note.
async function everyMark() {
  const w = world({ jobId: 'every-mark-job' })
  const names = ['read_switches', 'loyalty_points_reset', 'cost_zero_watermark', 'multilot_revert_watermark', 'stock_schema_epoch', 'stock_schema_receipt_boundary',
    'branch_cutover_control_incarnation', 'sales_daily_coverage', 'product_list_stamp', 'data_epoch', 'core_invariants_build',
    'dashboard_staff_roles_0310_changed', 'dashboard_staff_roles_0310_users_with_own_keys', 'shift_close_forgotten_0323_changed']
  const set = w.data.prepare('INSERT OR REPLACE INTO system_flags(key, value) VALUES (?, ?)')
  for (const name of names) if (name !== 'stock_schema_epoch' && name !== 'data_epoch') set.run(name, `{"made_up":"${name}"}`)
  // The whole lock, as the lift reads it.
  permitted(w.data, () => set.run('maintenance', JSON.stringify({ mode: 'database-move', token: 'lock-token', jobId: w.jobId, direction: 'to-turso', startedBy: 'test', startedAt: '2026-01-01T00:00:00.000Z' })))
  const marks = (db) => Object.fromEntries(db.prepare('SELECT key, value FROM system_flags WHERE key IN (SELECT value FROM json_each(?))').all(JSON.stringify(names)).map((row) => [row.key, row.value]))
  const old = marks(w.data)
  assert.equal(Object.keys(old).length, names.length, 'control: the old database holds all of them')
  delete old.core_invariants_build
  await started(w)
  const { outcome, job } = await finished(w)
  assert.equal(outcome, 'verified', JSON.stringify(job.failure))
  assert.deepEqual(marks(w.target), old, 'each arrives with its value')

  // The lock is lifted by the app's own two steps (the loading tool's Worker file asks for them the same way).
  const built = require('esbuild').buildSync({ entryPoints: [require('node:path').resolve(__dirname, '..', 'src', 'lib', 'backupLoad.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent', alias: { 'cloudflare:workers': require('node:path').resolve(__dirname, 'read-budget/cloudflare-workers-stub.mjs') } })
  const module_ = new (require('node:module'))(require('node:path').resolve(__dirname, '..', 'marks-lift.cjs'))
  module_.filename = module_.id
  module_.paths = require('node:module')._nodeModulePaths(require('node:path').resolve(__dirname, '..'))
  module_._compile(built.outputFiles[0].text, module_.filename)
  const real = globalThis.fetch
  globalThis.fetch = (input, init) => w.server.fetch(String(input?.url ?? input), init)
  try {
    const answer = await module_.exports.default.fetch(new Request('http://x.local/', { method: 'POST', body: JSON.stringify({ action: 'lift', jobId: w.jobId }) }), w.env)
    assert.equal(answer.status, 200, await answer.text())
  } finally {
    globalThis.fetch = real
  }
  const lifted = marks(w.target)
  assert.deepEqual(names.filter((name) => lifted[name] !== old[name]), ['data_epoch'], 'after the lift only the data epoch differs')
  assert.equal(w.target.prepare("SELECT COUNT(*) AS n FROM system_flags WHERE key = 'maintenance'").get().n, 0)
  w.server.close()
  console.log('PASS every mark of a running shop arrives; after the lift only the data epoch is new')
}

async function skippedTables() {
  const w = await atVerify()
  const names = Object.entries((await jobOf(w)).tables).filter(([, progress]) => progress.cls === 'skip').map(([name]) => name)
  assert.equal(names.length, 9, names.join())
  const nextIds = () => w.data.prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name').all().filter((row) => names.includes(row.name)).map((row) => `${row.name}=${row.seq}`).join()
  const before = nextIds()
  for (const name of names) plantRow(w.data, name)
  assert.notEqual(nextIds(), before, 'control: the writes moved the next ids of skipped tables')
  const { outcome, job } = await finished(w)
  assert.equal(outcome, 'verified', JSON.stringify(job.failure))
  console.log(`PASS a write to each of the ${names.length} skipped tables during verify changes nothing`)

  const copied = await atVerify()
  copied.data.exec("UPDATE customers SET name='written during verify' WHERE id=2")
  const late = await finished(copied)
  assert.deepEqual([late.outcome, late.job.failure.code, late.job.failure.table], ['failed', 'source_changed', 'customers'])
  console.log('PASS a write to a copied table during verify still fails the job')

  // The check is sized on the new database, which does not hold a row added to the old one after the copy.
  const appended = await atVerify()
  assert.ok((await jobOf(appended)).tables.customers.rows > 0, 'control: the table has rows')
  appended.data.exec("INSERT INTO customers(name) VALUES ('added after the copy')")
  const added = await finished(appended)
  assert.deepEqual([added.outcome, added.job.failure?.code, added.job.failure?.table], ['failed', 'source_changed', 'customers'])
  console.log('PASS a row added to the old database after the copy fails the job')

  // A new isolate of the old database may record its start-up check during a move: that row is a per-build cache.
  const cache = await atVerify()
  cache.data.exec(`INSERT OR REPLACE INTO system_flags(key, value) VALUES ('core_invariants_build', '{"status":"verified"}')`)
  const cached = await finished(cache)
  assert.equal(cached.outcome, 'verified', JSON.stringify(cached.job.failure))
  assert.equal(cache.target.prepare("SELECT count(*) AS n FROM system_flags WHERE key = 'core_invariants_build'").get().n, 0, 'the cache row is not copied')
  console.log('PASS the start-up check row written during verify changes nothing')

  // The lock lifted while one long run is under way (an abort that could not reach Turso): the run must not end "verified".
  const lifted = await atVerify()
  const answer = lifted.server.fetch.bind(lifted.server)
  lifted.server.fetch = (url, init) => {
    // Lifted only after every table has been compared, so no table comparison can be what stops the job.
    if (String(init.body).includes('foreign_key_check')) lifted.data.exec("DELETE FROM system_flags WHERE key = 'maintenance'")
    return answer(url, init)
  }
  const after = await lifted.core.runCopyStep(lifted.ends(), lifted.jobId, 100000)
  lifted.server.fetch = answer
  assert.deepEqual([after, (await jobOf(lifted)).failure?.code], ['failed', 'lock_missing'])
  console.log('PASS a lock lifted during a run stops the job before "verified"')

  // A broken reference that appears after every table was compared: only the foreign-key check can see it.
  const broken = await atVerify()
  const reply = broken.server.fetch.bind(broken.server)
  let orphaned = null
  broken.server.fetch = (url, init) => {
    if (!orphaned && String(init.body).includes('foreign_key_check')) orphaned = orphan(broken.target)
    return reply(url, init)
  }
  const ended = await broken.core.runCopyStep(broken.ends(), broken.jobId, 100000)
  broken.server.fetch = reply
  assert.deepEqual([Boolean(orphaned), ended, (await jobOf(broken)).failure?.code], [true, 'failed', 'foreign_key_differs'])
  console.log('PASS a broken reference in the new database (foreign_key_differs)')

  // A lock that belongs to another move is no lock for this job.
  const other = world()
  await started(other)
  other.data.exec("INSERT OR REPLACE INTO system_flags(key,value) VALUES('stock_transaction_permit','legacy-separate-pool-v1')")
  other.data.exec(`UPDATE system_flags SET value = json_set(value, '$.jobId', 'another-job-0001') WHERE key = 'maintenance'`)
  other.data.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
  assert.equal(await other.core.runCopyStep(other.ends(), other.jobId, 1), 'failed')
  assert.equal((await jobOf(other)).failure?.code, 'lock_missing')
  other.server.close()
  console.log('PASS the lock of another job stops the run')

  // Large rows: one share of the job stays inside the call budget and no answer carries more than the byte limit.
  for (const kb of [100, 300]) {
    const big = world()
    big.data.exec("INSERT OR REPLACE INTO system_flags(key,value) VALUES('stock_transaction_permit','legacy-separate-pool-v1')")
    const add = big.data.prepare("INSERT INTO undo_snapshots(kind,payload_json) VALUES('large',?)")
    for (let i = 0; i < 200; i += 1) add.run('x'.repeat(kb * 1024))
    big.data.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
    let calls = 0; let most = 0; let bytes = 0
    const counting = (driver) => ({ kind: driver.kind,
      independent: async (stmts, options) => {
        calls += 1
        const answers = await driver.independent(stmts, options)
        // Page answers only: the schema list is one answer whatever the rows.
        for (const answer of answers) if (answer.rows[0]?.r !== undefined) bytes = Math.max(bytes, answer.rows.reduce((sum, row) => sum + Object.values(row).reduce((n, v) => n + (typeof v === 'string' ? v.length : 8), 0), 0))
        return answers
      },
      atomic: (stmts, options) => { calls += 1; return driver.atomic(stmts, options) } })
    const ends = () => { const real = big.ends(); return { ...real, source: counting(real.source), target: counting(real.target) } }
    await big.core.createCopyJob(big.ends(), { jobId: big.jobId })
    let outcome = 'more'
    while (outcome === 'more') { calls = 0; outcome = await big.core.runCopyStep(ends(), big.jobId, 25); most = Math.max(most, calls) }
    assert.equal(outcome, 'verified')
    const limit = Math.max(kb, 256) * 1024 + 8192
    assert.ok(most <= 40 && bytes <= limit, `${kb} KB rows: ${most} calls in one share, ${bytes} bytes in one answer`)
    assert.equal(big.server.db.prepare("SELECT count(*) AS n FROM undo_snapshots WHERE kind='large'").get().n, 200)
    big.server.close()
  }
  console.log('PASS 200 large rows: every share keeps the call budget and every answer the byte limit')

  const counted = await atVerify()
  counted.data.exec("UPDATE sqlite_sequence SET seq=seq+5 WHERE name='categories'")
  const moved = await finished(counted)
  assert.deepEqual([moved.outcome, moved.job.failure.code], ['failed', 'sequence_differs'])
  console.log('PASS a moved next id of a copied table during verify still fails the job')
  kept.w.server.close()
}

async function redaction() {
  const planted = 'PLANTED-Customer-Name-7731'
  const w = world()
  w.data.prepare("UPDATE customers SET name=? WHERE id=3").run(planted)
  await started(w, { pageRows: 2, searchTerms: [planted] })
  const before = logged.length
  let armed = false
  let thrown = []
  let outcome = 'more'
  while (outcome === 'more') {
    const job = await jobOf(w)
    if (!armed && job.order[job.at] === 'customers' && job.tables.customers.rows === 2) {
      // The next request is the customers read's answer; the one after is the write of the planted row, refused by name.
      armed = true
      const fetch = w.server.fetch.bind(w.server)
      w.server.fetch = (url, init) => {
        if (String(init.body).includes(planted) && String(init.body).includes('INSERT INTO \\"customers\\"')) w.server.next({ echo: `SQLite error: CHECK constraint failed: ${planted} ${TOKEN} ${TURSO_URL}`, code: 'SQLITE_CONSTRAINT_CHECK' })
        return fetch(url, init)
      }
    }
    try { outcome = await w.core.runCopyStep(w.ends(), w.jobId, 1) } catch (error) { thrown.push(util.inspect(error)) }
  }
  assert.equal(outcome, 'failed')
  const job = await jobOf(w)
  assert.deepEqual(job.failure, { phase: 'rows', table: 'customers', page: 1, code: 'constraint' })
  const shown = JSON.stringify([w.core.copySummary(job), thrown, logged.slice(before), job.failure])
  for (const secret of [planted, TOKEN, 'fake-database-fake-org']) assert.ok(!shown.includes(secret), `${secret} leaked`)
  assert.ok(JSON.stringify(job).includes(planted), 'control: the term is in the job row, which never leaves the server')
  w.server.close()
  console.log('PASS a failing row leaves only the phase, table, page and code')

  // An unusual amount, followed through every figure the job works out: in one expense, so it is also the table's sum.
  const amount = 7731559.0913
  const money = world()
  money.data.prepare("INSERT INTO fees(fee_type, amount_usd, amount_khr, fee_date) VALUES ('expense', ?, 0, '2026-01-15')").run(amount)
  await started(money)
  const from = logged.length
  const ended = await finished(money, { budget: 3 })
  assert.equal(ended.outcome, 'verified', JSON.stringify(ended.job.failure))
  assert.ok(ended.job.figures.some((one) => one.name === 'expenses_by_type' && one.same), 'control: the figure was worked out')
  const out = JSON.stringify([money.core.copySummary(ended.job), ended.job, logged.slice(from)])
  for (const figure of [String(amount), '7731559', String(Math.round(amount * 10000))]) assert.ok(!out.includes(figure), `${figure} leaked`)
  money.server.close()
  console.log('PASS no amount and no sum is in an answer, the job row or a log line')
}

async function refusals() {
  const w = world()
  const marker = 'MARKER-SECRET-VALUE-991'
  const bad = [
    [{ TURSO_DB_URL: undefined }, 'turso_settings'],
    [{ TURSO_AUTH_TOKEN: undefined }, 'turso_settings'],
    [{ TURSO_DB_URL: `https://${marker}.example.com` }, 'turso_settings'],
    [{ TURSO_AUTH_TOKEN: `${marker} "quoted"` }, 'turso_settings'],
    [{ DB_BACKEND: 'libsql' }, 'source_not_d1'],
  ]
  for (const [patch, code] of bad) {
    assert.throws(() => w.core.copyEnds({ ...w.env, ...patch }, 'to-turso', w.server.fetch), (error) => error.code === code && !util.inspect(error).includes(marker), code)
  }
  assert.throws(() => w.core.copyEnds(w.env, 'to-d1', w.server.fetch), refusal('source_not_turso'))
  const back = { ...w.env, DB_BACKEND: 'libsql' }
  const importDb = d1Over(new DatabaseSync(':memory:'))
  assert.throws(() => w.core.copyEnds(back, 'to-d1', w.server.fetch), refusal('no_target_database'))
  assert.throws(() => w.core.copyEnds({ ...back, IMPORT_DB: importDb, DB_COPY_TARGET: importDb }, 'to-d1', w.server.fetch), refusal('target_not_allowed'))
  assert.throws(() => w.core.copyEnds({ ...back, DB_COPY_TARGET: w.env.DB }, 'to-d1', w.server.fetch), refusal('target_not_allowed'))

  w.target.exec('CREATE TABLE already_here(id INTEGER)')
  await assert.rejects(started(w), refusal('target_not_empty'))
  w.target.exec('DROP TABLE already_here')
  await started(w)
  await started(w)
  await assert.rejects(w.core.createCopyJob(w.ends(), { jobId: 'job-2' }), refusal('target_not_empty'))
  for (const input of [{ pageRows: 0 }, { pageRows: 501 }, { searchTerms: ['x'.repeat(65)] }, { searchTerms: 'x' }]) {
    await assert.rejects(w.core.createCopyJob(w.ends(), { jobId: 'job-3', ...input }), (error) => error.code === 'page_rows' || error.code === 'search_terms')
  }
  w.data.exec("DELETE FROM system_flags WHERE key='maintenance'")
  assert.equal(await w.core.runCopyStep(w.ends(), w.jobId, 100), 'failed')
  assert.equal((await jobOf(w)).failure.code, 'lock_missing')
  lock(w.data, w.jobId)
  await w.core.resumeCopyJob(w.ends(), w.jobId)
  assert.equal((await finished(w)).outcome, 'verified', 'a job stopped for the lock continues')
  w.server.close()
  console.log('PASS refusals: settings, switched source, used target, IMPORT_DB, limits and a missing lock')
}

async function wayBack() {
  const w = world()
  await started(w)
  assert.equal((await finished(w)).outcome, 'verified')
  // The switch: Turso is the live database now, and a fresh database that enforces foreign keys takes its rows.
  w.target.exec("DELETE FROM system_flags WHERE key='maintenance'")
  w.target.exec("INSERT INTO units(name) VALUES ('written after the move')")
  lock(w.target, 'job-back')
  const fresh = new DatabaseSync(':memory:')
  fresh.exec('PRAGMA foreign_keys = ON')
  const env = { DB_BACKEND: 'libsql', TURSO_DB_URL: TURSO_URL, TURSO_AUTH_TOKEN: TOKEN, DB_COPY_TARGET: d1Over(fresh) }
  const ends = () => w.core.copyEnds(env, 'to-d1', w.server.fetch)
  await w.core.createCopyJob(ends(), { jobId: 'job-back', searchTerms: SEARCH_TERMS })
  const { outcome } = await drive(w.core, ends, 'job-back', { budget: 30 })
  const job = (await w.core.readCopyJob(ends().target, 'job-back')).job
  assert.equal(outcome, 'verified', JSON.stringify(job.failure))
  const rows = sameData(w.target, fresh, job)
  assert.ok(job.order.indexOf('users') < job.order.indexOf('user_notes'), 'parents load before children')
  assert.deepEqual(objects(fresh), objects(w.target))
  assert.equal(fresh.prepare("SELECT count(*) AS n FROM units WHERE name='written after the move'").get().n, 1, 'work done on Turso comes back')
  assert.equal(fresh.prepare('PRAGMA foreign_key_check').all().length, 0)
  w.server.close()
  console.log(`PASS the way back: ${rows} rows into a fresh database with foreign keys on`)
}

;(async () => {
  const all = [fullCopy, longKhmerRows, searchFindsNothing, interrupted, verifierControls, everyMark, skippedTables, redaction, refusals, wayBack]
  // Names as arguments run those alone, so that a busy laptop can take the file in parts.
  const named = process.argv.slice(2)
  for (const check of all) if (!named.length || named.includes(check.name)) await check()
  console.log('\nOK')
})().catch((error) => { process.stderr.write(`${util.inspect(error)}\n`); process.exitCode = 1 })
