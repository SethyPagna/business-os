'use strict'
// A customer who is signed in stays signed in through the update, and through a step back: the session code of release 45 and today's
// run on one database, on sessions each of them made, and must give the same answer to the same person.
// Run: node scripts/test-portal-session-update-pure.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { d1 } = require('./harness/inventory-check-whole-worker.cjs')
const { sessionApp } = require('./harness/portal-session-versions.cjs')

const DAY = 86400e3
const LIFE = 399 * DAY // lib/portalSession.ts PORTAL_SESSION_MS
const hashOf = (token) => createHash('sha256').update(token).digest('hex')
const iso = (ms) => new Date(ms).toISOString()
const column = (ms) => iso(ms).slice(0, 19).replace('T', ' ') // what CURRENT_TIMESTAMP writes

function shop() {
  const raw = new DatabaseSync(':memory:')
  raw.exec('PRAGMA foreign_keys = OFF') // the fifth member's customer is missing on purpose
  for (const { sql } of schema) raw.exec(sql)
  raw.exec("INSERT INTO customers (id, name, phone) VALUES (1, 'Customer One', '012000001')")
  const member = raw.prepare(`INSERT INTO portal_accounts (id, membership_id, name, phone, contact_id, status, consent_version, consent_at, age_confirmed_at)
    VALUES (?, ?, 'Member', ?, ?, ?, ?, '2026-11-01 08:00:00', '2026-11-01 08:00:00')`)
  const { CONSENT_VERSION: current } = require('./harness/consent_version.cjs')
  member.run(1, 'LC-00001', '012000001', 1, 'active', current)
  member.run(2, 'LC-00002', '012000002', null, 'active', current)
  member.run(3, 'LC-00003', '012000003', null, 'suspended', current)
  member.run(4, 'LC-00004', '012000004', null, 'active', 'portal-legal-2025-01-01')
  member.run(5, 'LC-00005', '012000005', 999, 'active', current)
  return { raw, DB: d1(raw), row: (token) => ({ ...raw.prepare('SELECT account_id, created_at, last_seen_at, expires_at, revoked_at FROM portal_sessions WHERE token_hash = ?').get(hashOf(token)) }) }
}
const MEMBERS = [[1, 'linked to a customer'], [2, 'not linked'], [3, 'blocked by the shop'], [4, 'has to agree to new terms'], [5, 'linked to a customer that is gone']]

const schema = openDb(loadAll()).db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL AND tbl_name IN ('portal_accounts', 'portal_sessions', 'customers') ORDER BY type DESC, rowid").all()

async function main() {
  const versions = { before: await sessionApp('before'), now: await sessionApp('now') }
  const { before, now } = versions

  // 1. A session of either version, asked by the other and by itself, in turn, as while an update rolls out.
  for (const maker of ['before', 'now']) {
    const { raw, DB, row } = shop()
    for (const [id, who] of MEMBERS) {
      const { token } = await versions[maker].signIn(DB, id)
      const expected = (await versions[maker].ask(DB, token)).body
      for (const version of ['now', 'before', 'now', 'now', 'before', 'before']) {
        const { body, cookie } = await versions[version].ask(DB, token)
        assert.deepEqual(body, expected, `${who}: made ${maker}, asked ${version}`)
        assert.equal(cookie, null, 'a young session keeps its cookie as it is')
      }
      assert.equal(expected.status, { 1: 'authenticated', 2: 'authenticated', 3: 'unauthenticated', 4: 'reconsent_required', 5: 'unauthenticated' }[id], who)
      assert.equal(row(token).revoked_at, null)
    }
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM portal_sessions').get().n, MEMBERS.length, 'no session is added or lost')
  }
  console.log('ok  the same answer for five kinds of member, whichever version made the session and whichever is asked')

  // 2. Sessions as they lie in the table on the day of the update: every age, seen in the old form of time, never seen, ended.
  const at = Date.now()
  const stored = {
    'made today, never seen since': { created: at - 3600e3, seen: null, expires: at - 3600e3 + LIFE },
    'made last year, seen a minute ago': { created: at - 100 * DAY, seen: at - 60e3, expires: at - 100 * DAY + LIFE },
    'half its life gone': { created: at - 200 * DAY, seen: at - 30 * DAY, expires: at - 200 * DAY + LIFE },
    'one hour left': { created: at - LIFE + 3600e3, seen: at - 20 * DAY, expires: at + 3600e3 },
    'renewed before': { created: at - 500 * DAY, seen: at - DAY, expires: at + 150 * DAY },
    'ended a minute ago': { created: at - LIFE - 60e3, seen: at - 30 * DAY, expires: at - 60e3 },
    'signed out': { created: at - 5 * DAY, seen: at - DAY, expires: at + 300 * DAY, revoked: at - DAY },
  }
  for (const [name, { created, seen, expires, revoked }] of Object.entries(stored)) {
    const answers = {}
    for (const version of ['before', 'now']) {
      const { raw, DB, row } = shop()
      raw.prepare('INSERT INTO portal_sessions (account_id, token_hash, created_at, last_seen_at, expires_at, revoked_at) VALUES (1, ?, ?, ?, ?, ?)')
        .run(hashOf('old'), column(created), seen === null ? null : column(seen), iso(expires), revoked ? column(revoked) : null)
      const first = await versions[version].ask(DB, 'old')
      const after = row('old')
      answers[version] = { body: first.body, end: Date.parse(after.expires_at) }
      if (first.body.status !== 'authenticated') { assert.equal(after.expires_at, iso(expires), 'an ended session is not brought back'); continue }
      assert.ok(answers[version].end >= expires, `${name}: never made shorter (${version})`)
      assert.equal((await now.ask(DB, 'old')).body.status, 'authenticated', `${name}: still signed in at the next request`)
      assert.equal((await before.ask(DB, 'old')).body.status, 'authenticated', `${name}: and after a step back to release 45`)
    }
    assert.deepEqual(answers.now.body, answers.before.body, name)
    if (expires - at < LIFE / 2 && answers.now.body.status === 'authenticated') assert.ok(answers.now.end > at + LIFE - 60e3, `${name}: renewed for a full life`)
  }
  console.log(`ok  ${Object.keys(stored).length} sessions as release 45 left them: the same answer, none made shorter, those near their end renewed`)

  // 3. Signing out works across the two versions.
  for (const [maker, other] of [['before', 'now'], ['now', 'before']]) {
    const { DB } = shop()
    const { token } = await versions[maker].signIn(DB, 1)
    const { token: elsewhere } = await versions[maker].signIn(DB, 1)
    await versions[other].signOut(DB, token)
    for (const version of ['before', 'now']) {
      assert.equal((await versions[version].ask(DB, token)).body.status, 'unauthenticated', `made ${maker}, signed out ${other}, asked ${version}`)
      assert.equal((await versions[version].ask(DB, elsewhere)).body.status, 'authenticated', 'the other device stays signed in')
    }
  }
  console.log('ok  a sign-out in one version ends that session in the other, and only that one')

  // 4. A customer who comes every day is never signed out, even when an answer that renews his cookie is lost on the way.
  const realNow = Date.now
  const start = Date.parse('2026-12-28T10:00:00.500Z')
  const visitDaily = async ({ app = now, lost = 0, rowEnds = LIFE }) => {
    const { raw, DB } = shop()
    let calls = 0
    const counted = { prepare: (sql) => { calls += 1; return DB.prepare(sql) }, batch: (statements) => { calls += 1; return DB.batch(statements) } }
    let clock = start
    Date.now = () => clock
    try {
      const { token } = await app.signIn(counted, 1)
      raw.prepare('UPDATE portal_sessions SET expires_at = ?').run(iso(start + rowEnds))
      let cookieEnds = start + LIFE
      let sent = 0
      calls = 0
      for (let day = 1; day <= 1300; day += 1) {
        for (const minute of [0, 5, 10]) {
          clock = start + day * DAY + minute * 60e3
          assert.ok(clock < cookieEnds, `the browser dropped the cookie on day ${day}`)
          const { body, cookie } = await app.ask(counted, token)
          assert.equal(body.status, 'authenticated', `day ${day}`)
          if (!cookie) continue
          sent += 1
          if (sent > lost) cookieEnds = Date.parse(/Expires=([^;]+)/i.exec(cookie)[1])
        }
      }
      return calls
    } finally { Date.now = realNow }
  }
  await assert.rejects(visitDaily({ app: before }), /dropped the cookie on day 399/, 'release 45 set the renewed cookie after the answer had left')
  const plain = await visitDaily({})
  assert.equal(await visitDaily({ lost: 1 }), plain, 'the lost answer costs no database call more')
  for (const rowEnds of [LIFE + 200 * DAY, 3650 * DAY]) await visitDaily({ rowEnds }) // rows that release 45 pushed out without their cookie
  assert.equal(plain, 1300 * 3 + 1300 + 975 + 6, "one read for a visit, one stamp a day, the account's last use 3 days in 4 (never twice in 24 hours), six renewals")
  console.log(`ok  1,300 days of visits, the first renewal lost or the row pushed out alone: always signed in (${plain} database calls)`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
