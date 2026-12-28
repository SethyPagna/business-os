'use strict'
// Two databases for the tests of the move's follower: D1 is node:sqlite behind a double, Turso the fake wire server.
const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')
const { d1Over } = require('./db_backend_world.cjs')
const { seed, KHMER } = require('./db_copy_world.cjs')
const { createFakeHranaServer } = require('./fake_hrana_server.cjs')
const { loadAll } = require('./load_migrations.cjs')

const master = (db) => db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all().map((row) => ({ ...row }))

const TURSO = { url: 'libsql://fake-database-fake-org.turso.io', authToken: 'NOT-A-REAL-token' }

/** A side: `db` for direct writes and checks, `driver` what the module gets, `loader` when it is a Turso. */
function side(core, kind) {
  if (kind === 'd1') {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    return { kind, db, driver: core.createD1Driver(d1Over(db)) }
  }
  const server = createFakeHranaServer({ token: TURSO.authToken })
  return { kind, db: server.db, server, driver: core.createLibsqlDriver({ ...TURSO, fetch: server.fetch }), loader: core.createFollowerDriver({ ...TURSO, fetch: server.fetch }) }
}

/** The schema of `from`, without rows, then capture as a follower and the shop's triggers gated. */
async function follow(core, from, kind) {
  const to = side(core, kind)
  const plan = core.planSchema(master(from))
  to.db.exec('PRAGMA foreign_keys = OFF')
  for (const object of [...plan.tables, ...plan.indexes, ...plan.views, ...plan.triggers]) to.db.exec(object.sql)
  to.db.exec('CREATE TABLE IF NOT EXISTS system_flags_probe(x); DROP TABLE system_flags_probe')
  to.db.exec(`PRAGMA foreign_keys = ${kind === 'd1' ? 'ON' : 'OFF'}`)
  await core.installCapture(to.driver, { phase: 'follower', gen: 1 })
  await core.setTriggerGates(to.driver, 'gated')
  return to
}

const tablesOf = (core, db) => core.planSchema(master(db)).tables.filter((table) => !table.virtual && table.name !== 'quota_usage').map((table) => table.name)

/** What the mover does before the first filling: every row of the source is named in its log. */
function nameRows(core, db) {
  for (const table of tablesOf(core, db)) db.exec(`INSERT INTO _move_log(tbl, rid) SELECT '${table}', rowid FROM "${table}"`)
}

const newestOf = (db) => Number(db.prepare('SELECT coalesce(max(seq), 0) AS s FROM _move_log').get().s)

const contents = (core, db) => {
  const out = {}
  for (const table of tablesOf(core, db)) {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((column) => `quote("${column.name}")`).join(`||'|'||`)
    const filter = core.NOT_COPIED_ROWS[table] ? ` WHERE ${core.NOT_COPIED_ROWS[table]}` : ''
    out[table] = db.prepare(`SELECT rowid || ':' || ${columns} AS v FROM "${table}"${filter} ORDER BY rowid`).all().map((row) => row.v)
  }
  out.sqlite_sequence = db.prepare('SELECT name || \':\' || seq AS v FROM sqlite_sequence ORDER BY name').all().map((row) => row.v)
  return out
}

const WORDS = ['Cream', KHMER, 'owd', 'Nested', 'Serum', 'Renamed', 'Zebra', '0123', '099']
const found = (core, db) => {
  const out = {}
  for (const { name } of core.planSchema(master(db)).tables.filter((table) => table.virtual)) {
    for (const word of WORDS) {
      try { out[`${name} ${word}`] = db.prepare(`SELECT rowid AS r FROM ${name} WHERE ${name} MATCH ? ORDER BY rowid`).all(`"${word}"`).map((row) => Number(row.r)) } catch (error) { out[`${name} ${word}`] = error.message }
    }
  }
  return out
}

function equalSides(core, a, b, label) {
  const [left, right] = [contents(core, a), contents(core, b)]
  for (const table of Object.keys(left)) assert.deepEqual(right[table], left[table], `${label}: ${table}`)
  assert.deepEqual(found(core, b), found(core, a), `${label}: search`)
}

/** MOVE_APPLY_DEBUG=1 prints what a database refused, which the module never passes on. */
const shown = (driver) => (process.env.MOVE_APPLY_DEBUG && driver ? { ...driver, kind: driver.kind, atomic: async (stmts, options) => { try { return await driver.atomic(stmts, options) } catch (error) { console.error(error.raw, error.stepIndex, stmts.map((one) => one.sql.slice(0, 160)).join('\n')); throw error } } } : driver)
/** No call of the module may need more calls to a database than one Worker run has: a loop that does not end shows here. */
const CALLS_PER_RUN = 1_000
function capped(driver, name, most) {
  let calls = 0
  return driver && { ...driver, kind: driver.kind, atomic: (stmts, options) => { calls += 1; if (process.env.MOVE_APPLY_COUNTS) process.stdout.write(`CALL ${name}\n`); assert.ok(calls <= most, `more than ${most} calls to the ${name}`); return driver.atomic(stmts, options) } }
}
const apply = (core, from, to, options = {}, most = { source: CALLS_PER_RUN, follower: CALLS_PER_RUN }) => core.applyChanges(capped(from.driver, 'source', most.source), capped(shown(to.driver), 'follower', most.follower), { untilMs: Date.now() + 600_000, loader: capped(shown(to.loader), 'follower without foreign keys', most.follower), ...options })

async function applied(core, from, to, label, options, most) {
  const result = await apply(core, from, to, options, most)
  assert.equal(result.stopped, undefined, `${label}: ${JSON.stringify(result.stopped)}`)
  assert.deepEqual([result.whole, result.position], [true, newestOf(from.db)], label)
  return result
}

/** A seeded serving side with capture, and its follower filled by the first filling. */
async function pair(core, fromKind, toKind) {
  const from = side(core, fromKind)
  from.db.exec('PRAGMA foreign_keys = ON')
  for (const sql of loadAll()) from.db.exec(sql)
  from.db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)')
  seed(from.db)
  await core.installCapture(from.driver, { phase: 'live', gen: 1 })
  const to = await follow(core, from.db, toKind)
  nameRows(core, from.db)
  await applied(core, from, to, 'first filling')
  return { from, to }
}

module.exports = { master, side, follow, tablesOf, nameRows, newestOf, contents, equalSides, shown, apply, applied, pair }
