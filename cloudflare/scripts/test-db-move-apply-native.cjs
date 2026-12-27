'use strict'
// The follower on local D1, both ends behind the real Worker: what the routes write is applied and equal; with the shop's
// triggers left as they are on a serving side the same changes are refused; two users trade login names while one has a
// session and saved actions; and the cost of an apply, counted by D1 itself.
// The hundred ordinary beats and the opening run from test-db-move-apply-beats-native.cjs: together they outlast a CI step.

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { bootWorld } = require('./read-budget/world.cjs')
const { writeShapes, measureWrite } = require('./read-budget/writes.cjs')
const { loadMove } = require('./harness/move_capture_load.cjs')

const ROUTES = ['w-sale-3-lines', 'w-sale-cancel-3-lines', 'w-return-3-lines', 'w-stock-session-5-lines']
// Local D1 takes long for a big tail; a laptop run stays under ten minutes. The environment asks for more.
const SIZES = (process.env.MOVE_APPLY_SIZES || '10,50,500').split(',').map(Number)
const BEATS = 100
const SEARCH = [['products_fts', 'cream'], ['products_fts_name_trigram', 'cre'], ['customers_fts', 'zebra']]

let core
const worlds = []

const all = async (db, sql) => (await db.prepare(sql).all()).results
const batch = (db, sqls) => db.batch(sqls.map((sql) => db.prepare(sql)))

/** The real D1 driver over a world's database, counting what D1 reports. */
function metered(world) {
  const meter = { calls: 0, rowsRead: 0, rowsWritten: 0 }
  const add = (results) => {
    meter.calls += 1
    for (const one of results) { meter.rowsRead += Number(one.meta?.rows_read) || 0; meter.rowsWritten += Number(one.meta?.rows_written) || 0 }
  }
  const driver = core.createD1Driver({
    prepare: (sql) => world.db.prepare(sql),
    batch: async (statements) => {
      const started = performance.now()
      const results = await world.db.batch(statements)
      add(results)
      const ms = performance.now() - started
      if (process.env.APPLY_TRACE) console.log(`  ${world === worlds[0] ? 'source' : 'follower'} ${statements.length} statements ${ms.toFixed(0)} ms ${results.reduce((n, one) => n + (Number(one.meta?.rows_read) || 0), 0)} read`)
      return results
    },
  })
  return { driver, meter, reset: () => Object.assign(meter, { calls: 0, rowsRead: 0, rowsWritten: 0 }) }
}

async function tablesOf(db) {
  const master = await all(db, 'SELECT type, name, tbl_name, sql FROM sqlite_master')
  return core.planSchema(master).tables.filter((table) => !table.virtual && table.name !== 'quota_usage' && !table.name.startsWith('_')).map((table) => table.name)
}

/** `table:rowid` of every row that is not the same on both sides. */
async function differing(A, B, tables) {
  const out = []
  for (const table of tables) {
    const where = core.NOT_COPIED_ROWS[table] ? ` AND (${core.NOT_COPIED_ROWS[table]})` : ''
    // A page at a time and a digest per row: two whole copies of the tables are more than a busy machine can give.
    const read = async (world) => {
      const rows = new Map()
      for (let after = -Number.MAX_SAFE_INTEGER; ;) {
        const page = await all(world.db, `SELECT rowid AS _rid, * FROM "${table}" WHERE rowid > ${after}${where} ORDER BY rowid LIMIT 2000`)
        for (const row of page) rows.set(row._rid, createHash('sha1').update(JSON.stringify(row)).digest('base64'))
        if (page.length < 2000) return rows
        after = page.at(-1)._rid
      }
    }
    const [a, b] = [await read(A), await read(B)]
    for (const rid of new Set([...a.keys(), ...b.keys()])) if (a.get(rid) !== b.get(rid)) out.push(`${table}:${rid}`)
  }
  return out.sort()
}

const searched = async (world) => {
  const out = []
  for (const [table, word] of SEARCH) out.push(await all(world.db, `SELECT rowid AS r FROM ${table} WHERE ${table} MATCH '"${word}"' ORDER BY rowid LIMIT 200`))
  return out
}

const PERMIT = "INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')"
const UNPERMIT = "DELETE FROM system_flags WHERE key = 'stock_transaction_permit'"

async function main() {
  const beats = process.env.MOVE_APPLY_PART === 'beats'
  core = await loadMove()
  const A = await bootWorld({ tier: 'paid', seedTier: 'free' })
  const B = await bootWorld({ tier: 'paid', seedTier: 'free' })
  worlds.push(A, B)
  try {
    const source = metered(A)
    const target = metered(B)
    await core.installCapture(source.driver, { phase: 'live', gen: 1 })
    await core.installCapture(target.driver, { phase: 'follower', gen: 1 })
    const tables = await tablesOf(A.db)
    // Each world signed in on its own when it started, so a few rows differ before anything is applied.
    const before = new Set(await differing(A, B, tables))
    const logged = async () => new Set((await all(A.db, 'SELECT DISTINCT tbl, rid FROM _move_log')).map((row) => `${row.tbl}:${row.rid}`))

    let started = performance.now()
    await core.setTriggerGates(target.driver, 'gated')
    console.log(`PASS the follower's triggers gated on D1 in ${(performance.now() - started).toFixed(0)} ms`)

    const apply = async (label, options) => {
      const at = performance.now()
      const result = await core.applyChanges(source.driver, target.driver, { untilMs: Date.now() + 300_000, ...options })
      assert.equal(result.stopped, undefined, `${label}: ${JSON.stringify(result.stopped)}`)
      assert.equal(result.whole, true, `${label}: ${JSON.stringify(result)}`)
      if (process.env.APPLY_TRACE) console.log(`  apply ${label}: ${(performance.now() - at).toFixed(0)} ms`)
      return result
    }
    const equal = async (label) => {
      const seen = await logged()
      const wrong = (await differing(A, B, tables)).filter((key) => !before.has(key) || seen.has(key))
      assert.deepEqual(wrong.slice(0, 20), [], `${label}: ${wrong.length} rows differ`)
      assert.deepEqual(await searched(B), await searched(A), `${label}: search`)
    }

    const originals = await all(A.db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name NOT LIKE '\\_move\\_%' ESCAPE '\\'")

    if (!beats) {
      await A.login()
      for (const id of ROUTES) {
        const shape = writeShapes().find((one) => one.id === id && one.variant === 'base')
        const done = await measureWrite(A, shape)
        assert.ok(done.status < 300, `${id}: ${done.status} ${JSON.stringify(done.json).slice(0, 200)}`)
      }

      // Control: the same changes, the follower's triggers as on a serving side.
      await batch(B.db, originals.flatMap((one) => [`DROP TRIGGER "${one.name}"`, one.sql]))
      const refused = await core.applyChanges(source.driver, target.driver, { untilMs: Date.now() + 300_000 })
      assert.ok(refused.stopped, `control: the original triggers accepted the changes: ${JSON.stringify(refused)}`)
      console.log(`PASS control: with the original triggers D1 refuses the apply (${refused.stopped.code})`)

      await core.setTriggerGates(target.driver, 'gated')
      const first = await apply('routes', { first: true })
      await equal('routes')
      console.log(`PASS sale, cancel, return and stock session through the Worker: ${first.rows} rows applied, equal, search equal`)

      // Two users trade login names; one has a session and saved actions that a delete would take along.
      await batch(A.db, [
        "INSERT INTO users(id, username, name, password, permissions, is_active) VALUES (801, 'anna', 'A', 'x', '{}', 1), (802, 'ben', 'B', 'x', '{}', 1)",
        "INSERT INTO user_sessions(user_id, token_hash, expires_at) VALUES (801, 'move-test-hash', datetime('now', '+1 day'))",
        "INSERT INTO action_history(id, scope, label, created_by_id) VALUES (800001, 'global', 'x', 801)",
        "INSERT INTO undo_snapshots(id, kind, payload_json, created_by_id) VALUES (800001, 'k', '{}', 801)",
      ])
      await apply('two users')
      const held = async () => all(B.db, "SELECT (SELECT count(*) FROM user_sessions WHERE user_id = 801) AS sessions, (SELECT count(*) FROM action_history WHERE id = 800001 AND created_by_id = 801) AS actions, (SELECT count(*) FROM undo_snapshots WHERE id = 800001 AND created_by_id = 801) AS undos")
      assert.deepEqual(await held(), [{ sessions: 1, actions: 1, undos: 1 }])
      await batch(A.db, [
        "UPDATE users SET username = 'trading' WHERE id = 801",
        "UPDATE users SET username = 'anna' WHERE id = 802",
        "UPDATE users SET username = 'ben' WHERE id = 801",
      ])
      await apply('traded names')
      await equal('traded names')
      assert.deepEqual(await held(), [{ sessions: 1, actions: 1, undos: 1 }], 'what hangs on the user is still there')
      console.log('PASS two users trade login names on D1: session, action and undo entry stay')

      // What an apply costs, as D1 counts it.
      console.log('| changes | source calls | source rows read | follower calls | follower rows read | follower rows written | ms |')
      for (const size of SIZES) {
        await batch(A.db, [`INSERT INTO categories(name) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${size}) SELECT 'move-${size}-' || i FROM n`])
        source.reset(); target.reset()
        started = performance.now()
        await apply(`${size} changes`)
        console.log(`| ${size} | ${source.meter.calls} | ${source.meter.rowsRead} | ${target.meter.calls} | ${target.meter.rowsRead} | ${target.meter.rowsWritten} | ${(performance.now() - started).toFixed(0)} |`)
      }
    } else {
      await apply('start', { first: true })
      const product = (await all(A.db, 'SELECT id FROM products WHERE is_active = 1 ORDER BY id LIMIT 1'))[0].id
      source.reset(); target.reset()
      let ms = 0
      for (let i = 0; i < BEATS; i += 1) {
        await batch(A.db, [PERMIT, `UPDATE products SET low_stock_threshold = ${i % 7} WHERE id = ${product}`, UNPERMIT])
        started = performance.now()
        await apply(`beat ${i}`)
        ms += performance.now() - started
      }
      const each = (meter, key) => Math.round(meter[key] / BEATS)
      console.log(`${BEATS} ordinary beats, per beat: source ${each(source.meter, 'calls')} calls, ${each(source.meter, 'rowsRead')} rows read; follower ${each(target.meter, 'calls')} calls, ${each(target.meter, 'rowsRead')} rows read, ${each(target.meter, 'rowsWritten')} rows written; ${(ms / BEATS).toFixed(0)} ms`)
      // Each apply reads the schema list (under a thousand rows, one to three times) and the changed rows, no data table.
      assert.ok(each(target.meter, 'rowsRead') < 5000 && each(source.meter, 'rowsRead') < 2500, 'an ordinary beat reads by number only')
      const cheap = await A.db.prepare(core.CAPTURE_COUNT_SQL).all()
      console.log(`PASS ${BEATS} ordinary beats; the cheap capture check reads ${cheap.meta.rows_read} rows in ${cheap.meta.duration} ms`)
      await equal('end')
      source.reset(); target.reset()
      await apply('nothing new')
      console.log(`empty beat: source ${source.meter.calls} call, ${source.meter.rowsRead} rows read; follower ${target.meter.calls} call, ${target.meter.rowsRead} rows read`)
      assert.deepEqual([source.meter.calls, target.meter.calls], [1, 1])
      assert.ok(source.meter.rowsRead + target.meter.rowsRead < 30, 'an empty beat reads a few rows')

      assert.deepEqual(await core.openingProblems(target.driver, originals.length), [], 'the follower may be opened')
      await core.setTriggerGates(target.driver, 'original')
      const back = await all(B.db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name NOT LIKE '\\_move\\_%' ESCAPE '\\'")
      assert.deepEqual(back.map((one) => `${one.name} ${one.sql}`).sort(), originals.map((one) => `${one.name} ${one.sql}`).sort())
      console.log(`PASS ${originals.length} triggers back to their text`)
    }
  } finally {
    await A.dispose()
    await B.dispose()
  }
}

process.on('exit', (code) => console.log(`process exit ${code}`))
main().catch((error) => { console.error(error); process.exitCode = 1 })
