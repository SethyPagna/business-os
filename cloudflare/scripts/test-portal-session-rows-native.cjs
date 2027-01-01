'use strict'
// What one request of a signed-in customer costs the database: the session code of release 45 beside today's, on D1's own engine
// (Miniflare reports the rows D1 bills).
// Run (under the native-tests lock): node scripts/test-portal-session-rows-native.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { Miniflare } = require('miniflare')
const { openDb } = require('./harness/d1compat.cjs')
const { CONSENT_VERSION } = require('./harness/consent_version.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { sessionApp } = require('./harness/portal-session-versions.cjs')

const TOKEN = 'NOT-A-REAL-member-session'
const HASH = createHash('sha256').update(TOKEN).digest('hex')
const MINUTE = 60e3
const DAY = 86400e3
const LIFE = 399 * DAY // lib/portalSession.ts PORTAL_SESSION_MS
const iso = (ms) => new Date(ms).toISOString()

function metered(database) {
  const cost = { calls: 0, rows_read: 0, rows_written: 0 }
  const note = async (answer) => { const result = await answer; cost.calls += 1; cost.rows_read += result.meta.rows_read; cost.rows_written += result.meta.rows_written; return result }
  const wrap = (statement) => ({ bind: (...values) => wrap(statement.bind(...values)), all: () => note(statement.all()), run: () => note(statement.run()) })
  return { cost, prepare: (sql) => wrap(database.prepare(sql)) }
}

async function main() {
  const versions = { before: await sessionApp('before'), now: await sessionApp('now') }
  const mf = new Miniflare({ modules: true, script: '', d1Databases: ['DB'] })
  try {
    const database = await mf.getD1Database('DB')
    const schema = openDb(loadAll()).db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL AND tbl_name IN ('portal_accounts', 'portal_sessions', 'customers') ORDER BY type DESC, rowid").all()
    await database.batch(schema.map(({ sql }) => database.prepare(sql)))
    const at = Date.now()
    const forty = Array.from({ length: 40 }, (_, i) => i + 1)
    await database.batch([
      ...forty.map((id) => database.prepare("INSERT INTO customers (id, name, phone) VALUES (?1, 'Customer', ?2)").bind(id, `0120000${10 + id}`)),
      ...forty.map((id) => database.prepare(`INSERT INTO portal_accounts (id, name, phone, contact_id, status, consent_version, consent_at, age_confirmed_at, last_seen_at)
        VALUES (?1, 'Member', ?2, ?1, 'active', '${CONSENT_VERSION}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ?3)`).bind(id, `0120000${10 + id}`, iso(at - 60 * MINUTE))),
      ...forty.flatMap((id) => [1, 2].map((n) => database.prepare('INSERT INTO portal_sessions (account_id, token_hash, expires_at) VALUES (?1, ?2, ?3)').bind(id, `other-${id}-${n}`, iso(at + 20 * DAY)))),
    ])

    const measure = async (version, { created, seen }) => {
      await database.prepare('DELETE FROM portal_sessions WHERE token_hash = ?1').bind(HASH).run()
      await database.prepare('INSERT INTO portal_sessions (account_id, token_hash, created_at, last_seen_at, expires_at) VALUES (7, ?1, ?2, ?3, ?4)')
        .bind(HASH, iso(at - created), iso(at - seen), iso(at - created + LIFE)).run()
      const db = metered(database)
      const { body, cookie } = await versions[version].ask(db, TOKEN)
      assert.equal(body.account.id, 7)
      return { ...db.cost, cookie: Boolean(cookie) }
    }
    const moments = {
      'most requests (seen 5 minutes ago)': { created: DAY, seen: 5 * MINUTE },
      'the first request of an hour': { created: DAY, seen: 120 * MINUTE },
      'a session past half its life': { created: 300 * DAY, seen: 120 * MINUTE },
    }
    const table = {}
    for (const [name, moment] of Object.entries(moments)) table[name] = { before: await measure('before', moment), now: await measure('now', moment) }
    console.log(JSON.stringify(table, null, 2))

    const [usual, hourly, renewed] = Object.values(table)
    assert.equal(usual.before.calls, 3)
    assert.deepEqual({ calls: usual.now.calls, written: usual.now.rows_written, cookie: usual.now.cookie }, { calls: 1, written: 0, cookie: false })
    assert.ok(usual.now.rows_read < usual.before.rows_read)
    assert.deepEqual({ calls: hourly.now.calls, written: hourly.now.rows_written }, { calls: 2, written: 1 })
    for (const { before, now } of [usual, hourly, renewed]) for (const figure of ['calls', 'rows_read', 'rows_written']) assert.ok(now[figure] <= before[figure], `${figure}: ${now[figure]}, before ${before[figure]}`)
    assert.ok(renewed.now.cookie, 'a renewed session renews its cookie')
    console.log('PASS a request of a signed-in customer: 3 database calls are now 1, nothing is written but one stamp an hour, and no moment costs more than before')
  } finally { await mf.dispose() }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
