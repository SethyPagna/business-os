'use strict'
// The database copy through the REAL Worker: operator route, write lock, queue, switch and unlock.
// Checks, and what each rejects:
//  1. The route is off without its secret and refuses a missing or wrong token (an open endpoint).
//  2. Missing Turso settings refuse the start and lock nothing.
//  3. begin locks the old database: a staff write gets the plain refusal with its code, in both language packs; operator calls
//     pass; new sign-ins are refused; a cron tick does nothing.
//  4. The queue carries the job to "verified" in bounded shares, on the Free plan's call budget, without touching IMPORT_DB.
//  5. unlock is refused on the old database and abort on the new one; after the switch the lock is lifted on Turso only,
//     writes work there, and the old database stays locked.
//  6. abort before the switch lifts the lock and stops the job.
//  7. No answer or log line carries the address or the token, also when Turso answers with them in an error.
//  8. begin is refused while a shift is open or anybody was seen lately, in both directions.
// Checks that need a finished copy start from one, made once: its world is set back to that moment for each of them.
// Run: node scripts/test-db-copy-operator-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const util = require('node:util')
const { DatabaseSync } = require('./harness/db_copy_rewind.cjs')
const { bootBackendWorld, d1Over, ORIGIN, TURSO, ROOT } = require('./harness/db_backend_world.cjs')

const OPERATOR = 'operator-token-for-the-copy-0123456789abcdef'
const lines = []
for (const name of ['log', 'warn', 'error', 'info', 'debug']) {
  const real = console[name].bind(console)
  console[name] = (...args) => { const line = util.format(...args); lines.push(line); if (line.startsWith('PASS') || line === '\nOK') real(line) }
}
const answers = []

const pack = (language) => JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'frontend', 'src', 'lang', `${language}.json`), 'utf8'))

async function boot(env = {}) {
  const world = await bootBackendWorld({
    seed: false,
    env: { PLAN_TIER: 'free', DATABASE_COPY_OPERATOR_TOKEN: OPERATOR, TURSO_DB_URL: TURSO.url, TURSO_AUTH_TOKEN: TURSO.token, ...env },
  })
  world.data.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
  world.actorId = world.data.prepare("SELECT id FROM users WHERE username = 'admin'").get().id
  // A start is asked for while nobody is working: every session is left idle first, unless a test is about who is not. Two days only: a sign-in that was
  // not used for weeks is ended by itself (lib/sessionIdle.ts).
  world.leaveIdle = () => {
    for (const db of [world.data, world.server.db]) if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'user_sessions'").get()) db.exec("UPDATE user_sessions SET last_seen_at = datetime('now', '-2 days')")
  }
  world.operator = async (action, body, token = OPERATOR) => {
    if (action === 'begin' && !world.staysSignedIn) world.leaveIdle()
    // A start needs a word to search for; a test about that says so.
    if (action === 'begin') body = { searchTerms: ['Cream'], ...body }
    const response = await world.request(new Request(`${ORIGIN}/api/internal/database-copy/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token === null ? {} : { 'x-database-copy-token': token }) }, body: JSON.stringify(body ?? {}),
    }))
    const text = await response.text()
    answers.push(text)
    let json = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: response.status, json }
  }
  world.lockOf = (db) => db.prepare("SELECT value FROM system_flags WHERE key = 'maintenance'").get()?.value
  return world
}

/** Delivers copy messages until none is left; answers how many there were and the most database calls one made. */
async function drain(world) {
  let delivered = 0
  let most = 0
  for (;;) {
    const at = world.queued.findIndex((message) => message.body.kind === 'database-copy')
    if (at < 0) return { delivered, most }
    const [message] = world.queued.splice(at, 1)
    const before = world.log.length + world.fetched.length
    await world.queue(message.queue, [message.body])
    most = Math.max(most, world.log.length + world.fetched.length - before)
    delivered += 1
    assert.ok(delivered < 5000, 'the job never finished')
  }
}

const write = (world, name) => world.send('POST', '/api/units', { name })

/** Past the wait `unlock` demands after the lock, then everything is compared again. */
async function lateVerify(world, jobId) {
  const clock = Date.now
  Date.now = () => clock() + 17 * 60000
  assert.equal((await world.operator('verify', { jobId })).status, 200)
  await drain(world)
}

async function guard() {
  const off = await boot({ DATABASE_COPY_OPERATOR_TOKEN: undefined })
  assert.equal((await off.operator('status', {})).status, 404)
  off.close()
  const short = await boot({ DATABASE_COPY_OPERATOR_TOKEN: 'short' })
  assert.equal((await short.operator('status', {}, 'short')).status, 404)
  short.close()
  const world = await boot()
  assert.equal((await world.operator('begin', {}, null)).status, 401)
  assert.equal((await world.operator('begin', {}, `${OPERATOR}x`)).status, 401)
  assert.equal((await world.operator('drop', {})).status, 404)
  assert.deepEqual((await world.operator('begin', { direction: 'to-turso', actorId: 999999 })).json.refusal, 'actor_not_permitted')
  assert.equal(world.lockOf(world.data), undefined)
  world.close()
  console.log('PASS off without the secret; a missing or wrong token is refused')

  for (const patch of [{ TURSO_DB_URL: undefined }, { TURSO_AUTH_TOKEN: '' }, { TURSO_DB_URL: 'https://elsewhere.example.com' }]) {
    const bare = await boot(patch)
    const answer = await bare.operator('begin', { direction: 'to-turso', actorId: bare.actorId })
    assert.deepEqual([answer.status, answer.json.refusal], [409, 'turso_settings'])
    assert.equal(bare.lockOf(bare.data), undefined, 'nothing was locked')
    assert.equal(bare.fetched.length, 0)
    bare.close()
  }
  console.log('PASS missing or malformed Turso settings refuse the start and lock nothing')
}

async function move() {
  const world = await boot()
  assert.equal((await write(world, 'before')).status < 300, true, 'control: the write works before the lock')
  const begun = await world.operator('begin', { direction: 'to-turso', actorId: world.actorId, searchTerms: ['Cream'] })
  assert.equal(begun.status, 200, JSON.stringify(begun.json))
  const jobId = begun.json.jobId
  assert.ok(world.lockOf(world.data).includes(jobId))

  const refused = await write(world, 'during')
  assert.deepEqual([refused.status, refused.json.code], [503, 'database_move_in_progress'])
  const en = pack('en')
  const km = pack('km')
  assert.equal(refused.json.error, en.database_move_in_progress)
  assert.match(km.database_move_in_progress, /[ក-៿]/)
  assert.equal((await world.operator('status', { jobId })).status, 200, 'operator calls pass the lock')
  const signIn = await world.send('POST', '/api/auth/login', { username: 'admin', password: 'wrong-password-on-purpose' }, { cookie: null })
  assert.deepEqual([signIn.status, signIn.json.code], [503, 'database_move_in_progress'], 'no new sign-in while the database moves')
  const again = await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })
  assert.deepEqual([again.json.refusal, again.json.jobId], ['move_already_started', jobId])
  const queuedBefore = world.queued.length
  await world.cron('*/5 * * * *')
  assert.equal(world.queued.length, queuedBefore)
  console.log('PASS the lock refuses staff writes and sign-in with a plain message in both languages; operator calls pass')

  const importDb = world.env.IMPORT_DB
  world.env.IMPORT_DB = new Proxy({}, { get: (target, prop) => {
    if (typeof prop === 'symbol' || prop === 'then') return undefined
    throw new Error('IMPORT_DB was used')
  } })
  const { delivered, most } = await drain(world)
  world.env.IMPORT_DB = importDb
  const status = await world.operator('status', { jobId })
  assert.equal(status.json.state, 'verified', JSON.stringify(status.json.failure))
  assert.ok(delivered > 10, `${delivered} messages`)
  // Half of Free's 50, plus the unit of work in hand when the share ran out.
  assert.ok(most <= 25 + 8, `one message made ${most} database calls`)
  console.log(`PASS verified over ${delivered} queue messages, at most ${most} database calls each, IMPORT_DB untouched`)

  assert.deepEqual((await world.operator('unlock', { jobId, actorId: world.actorId })).json.refusal, 'not_the_new_database')
  assert.ok(world.lockOf(world.data), 'the old database stays locked')
  assert.ok(world.lockOf(world.server.db).includes(jobId), 'the new one starts locked')

  await lateVerify(world, jobId)
  // The switch release: the same settings plus DB_BACKEND.
  world.env = { ...world.env, DB_BACKEND: 'libsql' }
  await world.restart()
  const locked = await write(world, 'locked-on-turso')
  assert.deepEqual([locked.status, locked.json.code], [503, 'database_move_in_progress'])
  assert.equal((await world.operator('status', { jobId })).json.state, 'verified', 'status reads the job from the database in use')
  assert.deepEqual((await world.operator('abort', { jobId, actorId: world.actorId })).json.refusal, 'not_the_old_database')
  const unlocked = await world.operator('unlock', { jobId, actorId: world.actorId })
  assert.equal(unlocked.status, 200, JSON.stringify(unlocked.json))
  assert.equal(world.lockOf(world.server.db), undefined)
  // Sessions are not copied: everyone signs in again, with the password that travelled.
  assert.equal((await write(world, 'old-session')).status, 401)
  const again2 = await world.send('POST', '/api/auth/login', { username: 'admin', password: world.adminPassword }, { cookie: null })
  assert.equal(again2.status, 200, again2.text)
  world.cookie = again2.setCookie.split(';')[0]
  const written = await write(world, 'after-the-move')
  assert.ok(written.status < 300, `${written.status} ${written.text}`)
  assert.equal(world.server.db.prepare("SELECT count(*) AS n FROM units WHERE name = 'after-the-move'").get().n, 1)
  assert.equal(world.data.prepare("SELECT count(*) AS n FROM units WHERE name = 'after-the-move'").get().n, 0)
  assert.ok(world.lockOf(world.data).includes(jobId), 'the old database stays locked for good')
  assert.equal(world.server.db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action IN ('database_move_begin','database_move_unlock')").get().n, 2)

  // Going back: a fresh D1 bound as DB_COPY_TARGET, never IMPORT_DB, then a release without DB_BACKEND that uses it.
  const actorId = world.actorId
  const onTurso = world.env
  world.env = { ...onTurso, DB_COPY_TARGET: onTurso.IMPORT_DB }
  assert.deepEqual((await world.operator('begin', { direction: 'to-d1', actorId })).json.refusal, 'target_not_allowed')
  assert.equal(world.lockOf(world.server.db), undefined)
  const fresh = new DatabaseSync(':memory:')
  fresh.exec('PRAGMA foreign_keys = ON')
  const freshD1 = d1Over(fresh)
  world.env = { ...onTurso, DB_COPY_TARGET: freshD1 }
  const backBegun = await world.operator('begin', { direction: 'to-d1', actorId })
  assert.equal(backBegun.status, 200, JSON.stringify(backBegun.json))
  const backId = backBegun.json.jobId
  assert.equal((await write(world, 'during-the-way-back')).status, 503)
  await drain(world)
  await lateVerify(world, backId)
  const backStatus = await world.operator('status', { jobId: backId })
  assert.equal(backStatus.json.state, 'verified', JSON.stringify(backStatus.json.failure))
  world.env = { ...onTurso, DB: freshD1, DB_BACKEND: undefined }
  await world.restart()
  const backUnlocked = await world.operator('unlock', { jobId: backId, actorId })
  assert.equal(backUnlocked.status, 200, JSON.stringify(backUnlocked.json))
  assert.equal(world.lockOf(fresh), undefined)
  assert.ok(world.lockOf(world.server.db).includes(backId), 'Turso stays locked')
  assert.equal(fresh.prepare("SELECT count(*) AS n FROM units WHERE name = 'after-the-move'").get().n, 1)
  world.close()
  console.log('PASS unlock only on the new database, abort only on the old one; writes go to Turso and the old database stays locked')
}

/** The short move starts only while the shop is closed and nobody else is signed in, as seen at that moment. */
async function inUse() {
  const world = await boot()
  world.staysSignedIn = true
  world.leaveIdle()
  world.data.exec("INSERT INTO users(username, name, password, is_active, permissions, organization_id, must_change_password) SELECT 'till', 'Till Person', password, 1, '{}', organization_id, 0 FROM users WHERE username = 'admin'")
  const till = world.data.prepare("SELECT id FROM users WHERE username = 'till'").get().id
  // Ages are in seconds. The touch interval is 15 minutes, so a till that is busy can look up to 15 + 10 minutes idle.
  const EDGE = 25 * 60
  const session = (user, seen, { expires = '2099-01-01T00:00:00.000Z', revoked = null } = {}) => {
    world.data.prepare("INSERT INTO user_sessions(user_id, token_hash, expires_at, revoked_at, last_seen_at) VALUES (?, ?, ?, ?, datetime(?, ?))")
      .run(user, `hash-${Math.random()}`, expires, revoked, new Date(Date.now()).toISOString(), `-${seen} seconds`)
  }
  // The two looks, as they reach D1; the audit row's own look at the sessions is not one of them.
  const reads = () => world.log.flatMap((entry) => (entry.kind === 'one' ? [entry.sql] : entry.statements.map((one) => one.sql))).filter((sql) => /^SELECT COUNT\([^)]*\) AS n FROM (?:user_sessions|shift_sessions)\b/.test(sql))
  const attempt = async (direction = 'to-turso') => {
    world.log.length = 0
    const answer = await world.operator('begin', { direction, actorId: world.actorId })
    // Two for the look before the lock, two more for the look under it.
    assert.ok(reads().length >= 1 && reads().length <= 4, `${reads().length} statements`)
    return answer
  }
  const refusedWith = async (code, count, label) => {
    const answer = await attempt()
    assert.deepEqual([answer.status, answer.json], [409, { ok: false, code: 'refused', refusal: code, count }], label)
    assert.equal(world.lockOf(world.data), undefined, `${label}: nothing was locked`)
    assert.equal(world.server.stats.pipelines, 0, `${label}: Turso was not written`)
  }
  const forget = () => world.data.exec(`DELETE FROM user_sessions WHERE user_id = ${till}`)

  for (const [label, seen] of [['a till seen one minute ago', 60], ['a till seen at the edge of the window', EDGE - 30]]) {
    session(till, seen)
    await refusedWith('people_active', 1, label)
    forget()
  }
  session(till, 60)
  session(till, 120)
  await refusedWith('people_active', 1, 'one person on two devices is one')
  forget()
  console.log('PASS a till seen lately stops the start, with the number of people and no name')

  // No exception for the one who is named: the account may be selling on a till.
  session(world.actorId, 1)
  await refusedWith('people_active', 1, 'the acting user')
  session(till, 60)
  await refusedWith('people_active', 2, 'the acting user and a till')
  world.data.exec("DELETE FROM user_sessions WHERE token_hash LIKE 'hash-%'")
  console.log('PASS the acting user signs out like everybody else')

  world.data.prepare("INSERT INTO shift_sessions(shift_code, user_id, business_date, opened_at) VALUES ('S-1', ?, '2026-12-27', '2026-12-27T02:00:00.000Z')").run(till)
  await refusedWith('shift_open', 1, 'an open shift')
  world.data.exec("UPDATE shift_sessions SET closed_at = '2026-12-27T11:00:00.000Z', closing_counted_usd = 0, closing_counted_khr = 0")
  console.log('PASS an open shift stops the start')

  session(till, EDGE + 60)
  session(till, 60, { expires: '2020-01-01T00:00:00.000Z' })
  session(till, 60, { revoked: '2026-12-27 01:00:00' })
  session(world.actorId, 1, { revoked: '2026-12-27 01:00:00' })
  const begun = await attempt()
  assert.equal(begun.status, 200, JSON.stringify(begun.json))
  assert.equal(reads().length, 4, 'control: the two looks, before the lock and under it, are what was counted')
  world.log.length = 0
  await world.operator('status', { jobId: begun.json.jobId })
  await drain(world)
  assert.equal(reads().length, 0, 'asked only at begin')
  console.log('PASS an idle, expired or signed-out session and a closed shift do not stop it')

  // The way back asks the database in use, which is then Turso.
  const onD1 = world.env
  await lateVerify(world, begun.json.jobId)
  await switched(world, onD1)
  assert.equal((await world.operator('unlock', { jobId: begun.json.jobId, actorId: world.actorId })).status, 200)
  world.env = { ...world.env, DB_COPY_TARGET: d1Over(new DatabaseSync(':memory:')) }
  world.server.db.prepare("INSERT INTO user_sessions(user_id, token_hash, expires_at, last_seen_at) VALUES (?, 'turso-till', '2099-01-01', datetime('now'))").run(till)
  const back = await world.operator('begin', { direction: 'to-d1', actorId: world.actorId })
  assert.deepEqual(back.json, { ok: false, code: 'refused', refusal: 'people_active', count: 1 })
  assert.equal(world.lockOf(world.server.db), undefined)
  assert.ok(!JSON.stringify(answers).includes('Till Person'), 'no name in any answer')
  world.close()
  console.log('PASS the way back is refused the same way, from the database in use')
}

/** A shift opened, or a till that comes back, after the first look and before the lock: the lock is given back. */
async function inUseSinceTheFirstLook() {
  const lockStatement = /^\s*INSERT INTO system_flags \(key, value, updated_at\)\s+SELECT \?, \?, CURRENT_TIMESTAMP/
  const cases = [
    ['shift_open', (world, till) => world.data.prepare("INSERT INTO shift_sessions(shift_code, user_id, business_date, opened_at) VALUES ('S-late', ?, '2026-12-27', '2026-12-27T02:00:00.000Z')").run(till)],
    ['people_active', (world, till) => world.data.prepare("INSERT INTO user_sessions(user_id, token_hash, expires_at, last_seen_at) VALUES (?, 'late-till', '2099-01-01T00:00:00.000Z', datetime('now'))").run(till)],
  ]
  /** The D1 binding with `before` run as the lock is about to be written, and `looks` as each shift count is. */
  const watched = (db, before, looks = () => {}) => ({ ...db, prepare: (sql) => {
    if (lockStatement.test(sql)) before()
    if (/^SELECT COUNT\(\*\) AS n FROM shift_sessions/.test(sql)) looks()
    return db.prepare(sql)
  } })
  const tillOf = (world) => {
    world.data.exec("INSERT INTO users(username, name, password, is_active, permissions, organization_id, must_change_password) SELECT 'till', 'Till Person', password, 1, '{}', organization_id, 0 FROM users WHERE username = 'admin'")
    return world.data.prepare("SELECT id FROM users WHERE username = 'till'").get().id
  }
  const nothingLeft = async (world, label) => {
    assert.equal(world.lockOf(world.data), undefined, `${label}: the lock is given back`)
    assert.equal(world.server.stats.pipelines > 0 ? world.server.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = '_copy_job'").get().n : 0, 0, `${label}: no job`)
    assert.equal(world.queued.filter((message) => message.body.kind === 'database-copy').length, 0, `${label}: nothing queued`)
    assert.equal(world.data.prepare("SELECT count(*) AS n FROM audit_logs WHERE action = 'database_move_begin'").get().n, 0, `${label}: nothing begun`)
    assert.ok((await write(world, `after-${label}`)).status < 300, `${label}: the shop writes`)
  }

  for (const [code, happens] of cases) {
    const world = await boot()
    const till = tillOf(world)
    const real = world.env.DB
    let happened = 0
    world.env = { ...world.env, DB: watched(real, () => { if (!happened++) happens(world, till) }) }
    const answer = await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })
    assert.equal(happened, 1, `control: ${code} came between the first look and the lock`)
    assert.deepEqual([answer.status, answer.json], [409, { ok: false, code: 'refused', refusal: code, count: 1 }])
    await nothingLeft(world, code)
    world.close()
  }

  // The second look cannot be read: the lock does not stay behind.
  const world = await boot()
  const real = world.env.DB
  let locked = false
  world.env = { ...world.env, DB: watched(real, () => { locked = true }, () => { if (locked) throw new Error('D1 is gone') }) }
  const answer = await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })
  assert.deepEqual([locked, answer.status], [true, 500])
  world.env = { ...world.env, DB: real }
  await nothingLeft(world, 'unreadable')
  world.close()
  console.log('PASS a shift or a till between the first look and the lock is refused and the lock given back, also when the second look fails')

  // The lock cannot be given back either. The answer names the job that holds it, and so does `status`, whatever it is asked.
  for (const [label, happens] of [['refused', cases[0][1]], ['unreadable', null]]) {
    const stuck = await boot()
    const till = tillOf(stuck)
    const db = stuck.env.DB
    let held = false
    const failing = watched(db, () => { held = true; happens?.(stuck, till) }, () => { if (held && !happens) throw new Error('D1 is gone') })
    stuck.env = { ...stuck.env, DB: { ...failing, prepare: (sql) => {
      if (held && /^DELETE FROM system_flags WHERE key = \? AND value = \?/.test(sql)) throw new Error('D1 is gone')
      return failing.prepare(sql)
    } } }
    const left = await stuck.operator('begin', { direction: 'to-turso', actorId: stuck.actorId })
    const { jobId } = left.json ?? {}
    assert.deepEqual([left.status, left.json], [409, { ok: false, code: 'refused', refusal: 'lock_left', jobId }], label)
    stuck.env = { ...stuck.env, DB: db }
    assert.ok(stuck.lockOf(stuck.data).includes(jobId), `${label}: the lock is there`)
    for (const asked of [{ jobId }, { jobId: 'another-job-0001' }, {}]) {
      assert.deepEqual((await stuck.operator('status', asked)).json, { ok: false, code: 'refused', refusal: 'unknown_job', jobId }, `${label}: status ${JSON.stringify(asked)}`)
    }
    assert.equal((await stuck.operator('abort', { jobId, actorId: stuck.actorId })).status, 200, `${label}: abort lifts it`)
    assert.ok((await write(stuck, `after-${label}`)).status < 300, `${label}: the shop writes`)
    stuck.close()
  }
  console.log('PASS a lock that cannot be given back is answered lock_left, and status and abort find it')
}

/** What a start needs so that everything is compared, and what the answer says was not. */
async function allCompared() {
  const world = await boot()
  const start = { direction: 'to-turso', actorId: world.actorId }
  const none = await world.operator('begin', { ...start, searchTerms: [] })
  assert.deepEqual([none.status, none.json.refusal], [409, 'search_terms_missing'], 'no search words: an emptied index would pass')

  // Names the plan leaves to an engine or to this tool, on tables that neither made.
  world.data.exec('CREATE TABLE _move_orders (id INTEGER PRIMARY KEY); CREATE TABLE _copy_backup (id INTEGER PRIMARY KEY)')
  const missing = await world.operator('begin', start)
  assert.deepEqual([missing.status, missing.json.refusal, missing.json.tables], [409, 'table_not_planned', ['_copy_backup', '_move_orders']])
  assert.equal(world.lockOf(world.data), undefined, 'nothing was locked')
  assert.equal(world.server.stats.pipelines, 0, 'Turso was not written')
  world.data.exec('DROP TABLE _move_orders; DROP TABLE _copy_backup')

  world.data.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('core_invariants_build', '{}')")
  const own = world.data.prepare("SELECT count(*) AS n FROM system_flags WHERE key IN ('core_invariants_build', 'database_move_live') OR key LIKE 'database!_move!_gen:%' ESCAPE '!'").get().n
  assert.ok(own >= 1, 'control: a row is left out by name')
  const { jobId } = (await world.operator('begin', start)).json
  await drain(world)
  const status = (await world.operator('status', { jobId, direction: 'to-turso' })).json
  assert.equal(status.state, 'verified', JSON.stringify(status.failure))
  assert.deepEqual(status.rowsLeftOut, { system_flags: own })
  const others = status.tables.filter((table) => table.class !== 'copy')
  assert.ok(others.length >= 10 && status.tables.some((table) => table.class === 'copy' && table.verified), 'control: tables of each kind')
  assert.deepEqual(others.filter((table) => table.verified).map((table) => table.name), [], 'verified is said of compared tables alone')
  world.close()
  console.log('PASS a start needs search words and no table left out by the plan; the answer says what was not compared')
}

async function aborted() {
  const world = await boot()
  const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
  const [first] = world.queued.splice(world.queued.findIndex((message) => message.body.kind === 'database-copy'), 1)
  await world.queue(first.queue, [first.body])
  const answer = await world.operator('abort', { jobId, actorId: world.actorId })
  assert.deepEqual([answer.status, answer.json.jobStopped], [200, true], JSON.stringify(answer.json))
  assert.equal(world.lockOf(world.data), undefined)
  assert.ok((await write(world, 'after-abort')).status < 300)
  const applied = world.server.stats.bodies.length
  const { delivered } = await drain(world)
  assert.ok(delivered >= 1 && world.server.stats.bodies.length - applied <= 3 * delivered, 'a message already queued finds the job aborted and writes nothing')
  assert.equal((await world.operator('status', { jobId, direction: 'to-turso' })).json.state, 'aborted')
  assert.deepEqual((await world.operator('resume', { jobId, direction: 'to-turso' })).json.refusal, 'job_finished')
  world.close()
  console.log('PASS abort before the switch lifts the lock and stops the job')
}

const unreachable = (world) => {
  const real = world.server.fetch
  world.server.fetch = async () => { throw new Error('connection refused') }
  return () => { world.server.fetch = real }
}
const refusalOf = async (world, action, body) => (await world.operator(action, body)).json.refusal

/** An empty KV cache, as a fresh world has. */
function emptyCache() {
  const store = new Map()
  return {
    async get(key, type) { const value = store.get(key); return value === undefined ? null : type === 'json' || type?.type === 'json' ? JSON.parse(value) : value },
    async put(key, value) { store.set(key, String(value)) },
    async delete(key) { store.delete(key) },
    async list({ prefix = '' } = {}) { return { keys: [...store.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true } },
  }
}

/** The one finished copy: its world, the two databases as they were then, and what else a check may have changed. */
let kept = null

/**
 * A world in which a move to Turso is verified and not yet switched. Made once; each later call sets the same world back:
 * both databases, the environment, the cache, the clock and the Worker's memory. It is closed at the end of the run.
 */
async function verified() {
  if (kept) {
    const { world } = kept
    world.data.rewind(kept.data)
    world.server.db.rewind(kept.turso)
    Date.now = kept.now
    world.env = { ...kept.env, CACHE: emptyCache() }
    for (const list of [world.log, world.fetched, world.queued, world.retries, world.errors]) list.length = 0
    await world.restart()
  } else {
    const world = await boot()
    const now = Date.now
    const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
    await drain(world)
    await lateVerify(world, jobId)
    kept = { world, jobId, env: world.env, now, close: world.close, data: await world.data.keep(), turso: await world.server.db.keep() }
    world.close = () => {}
  }
  const { world, jobId } = kept
  assert.equal((await world.operator('status', { jobId, direction: 'to-turso' })).json.state, 'verified')
  return { world, jobId, onD1: world.env }
}
async function switched(world, onD1) {
  world.env = { ...onD1, DB_BACKEND: 'libsql' }
  await world.restart()
}

/** A lock lifted while sales could be missing from the copy must never be followed by an unlock of that copy. */
async function abortedWhileUnreachable() {
  const { world, jobId, onD1 } = await verified()
  const restore = unreachable(world)
  const answer = await world.operator('abort', { jobId, actorId: world.actorId })
  restore()
  assert.deepEqual([answer.status, answer.json.jobStopped], [200, false], JSON.stringify(answer.json))
  assert.ok((await write(world, 'sold-after-abort')).status < 300)
  await switched(world, onD1)
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: world.actorId }), 'old_database_unlocked')
  assert.ok(world.lockOf(world.server.db).includes(jobId), 'the copy stays locked')
  world.close()
  console.log('PASS an abort while Turso was unreachable leaves a copy that can never be opened')
}

/** Once the shop is live on Turso, nothing opens the old database again. */
async function abortAfterGoLive() {
  const { world, jobId, onD1 } = await verified()
  await switched(world, onD1)
  assert.equal((await world.operator('unlock', { jobId, actorId: world.actorId })).status, 200)
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: world.actorId }), 'not_locked', 'a second unlock')
  world.env = onD1
  await world.restart()
  assert.equal(await refusalOf(world, 'abort', { jobId, actorId: world.actorId }), 'target_is_live')
  const restore = unreachable(world)
  assert.equal(await refusalOf(world, 'abort', { jobId, actorId: world.actorId }), 'target_unreadable', 'also with Turso unreachable')
  restore()
  assert.ok(world.lockOf(world.data).includes(jobId), 'the old database stays locked')
  assert.equal((await write(world, 'after-rollback')).status, 503)
  world.close()
  console.log('PASS after go-live the old database cannot be aborted back open, reachable or not')
}

async function forbiddenMoves() {
  const { world, jobId, onD1 } = await verified()
  assert.equal(await refusalOf(world, 'resume', { jobId, direction: 'to-turso' }), 'job_finished', 'resume a verified job')
  assert.equal(await refusalOf(world, 'abort', { jobId: 'another-job-0001', actorId: world.actorId }), 'not_locked', 'abort another job')
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: world.actorId }), 'not_the_new_database', 'unlock the old database')
  await switched(world, onD1)
  assert.equal(await refusalOf(world, 'abort', { jobId, actorId: world.actorId }), 'not_the_old_database', 'abort the new database')
  const oldBinding = world.env.DB
  world.env = { ...world.env, DB: { prepare() { throw new Error('D1 is gone') }, batch() { throw new Error('D1 is gone') } } }
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: world.actorId }), 'old_database_unreachable', 'the old lock cannot be read')
  assert.ok(world.lockOf(world.server.db).includes(jobId))
  world.env = { ...world.env, DB: oldBinding }
  assert.equal((await world.operator('unlock', { jobId, actorId: world.actorId })).status, 200, 'control: unlocks once the old lock can be read')
  world.close()
  console.log('PASS every forbidden move is refused')
}

/** Turso answers `survive` more requests and then stops. */
function dieAfter(world, survive) {
  const real = world.server.fetch
  let seen = 0
  world.server.fetch = async (...args) => {
    seen += 1
    if (seen > survive) throw new Error('connection refused')
    return real(...args)
  }
  return { died: () => seen > survive, restore: () => { world.server.fetch = real } }
}

/** A job verified by a version that compared no figures is not opened on its word. */
async function unlockWithoutFigures() {
  const { world, jobId, onD1 } = await verified()
  await switched(world, onD1)
  world.server.db.prepare("UPDATE _copy_job SET data = json_remove(data, '$.figures') WHERE id = ?").run(jobId)
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: world.actorId }), 'verify_again')
  assert.ok(world.lockOf(world.server.db).includes(jobId), 'still locked')
  // The comparison reads the old database, so the release goes back to it for that.
  world.env = onD1
  await world.restart()
  await lateVerify(world, jobId)
  await switched(world, onD1)
  assert.equal((await world.operator('unlock', { jobId, actorId: world.actorId })).status, 200, 'control: unlocks once the figures were compared')
  world.close()
  console.log('PASS a job without figures is not unlocked before they are compared')
}

/** `unlock` cut off after each of Turso's answers: the shop can still go back, or the move completed. Never neither, never both. */
async function unlockCutOff() {
  let cut = 0
  for (;; cut += 1) {
    const { world, jobId, onD1 } = await verified()
    const act = { jobId, actorId: world.actorId }
    await switched(world, onD1)
    const turso = dieAfter(world, cut)
    await world.operator('unlock', act)
    if (!turso.died()) { turso.restore(); world.close(); break }
    world.env = onD1
    await world.restart()
    const offline = (await world.operator('abort', act)).json
    if (!offline.ok) assert.ok(['target_unreadable', 'target_is_live'].includes(offline.refusal), `cut ${cut}: ${offline.refusal}`)
    turso.restore()
    const opened = !world.lockOf(world.server.db)
    assert.ok(!(opened && offline.ok), `cut ${cut}: both databases take writes`)
    const answer = offline.ok ? offline : (await world.operator('abort', act)).json
    if (opened) {
      assert.equal(answer.refusal, 'target_is_live', `cut ${cut}`)
      assert.ok(world.lockOf(world.data).includes(jobId), `cut ${cut}`)
    } else {
      assert.equal(answer.ok, true, `cut ${cut}: neither database can be opened (${answer.refusal})`)
      assert.equal(world.lockOf(world.data), undefined, `cut ${cut}`)
      await switched(world, onD1)
      assert.ok(['not_verified', 'old_database_unlocked'].includes(await refusalOf(world, 'unlock', act)), `cut ${cut}: the copy must stay shut`)
      assert.ok(world.lockOf(world.server.db).includes(jobId), `cut ${cut}`)
    }
    world.close()

    const second = await verified()
    const again = { jobId: second.jobId, actorId: second.world.actorId }
    await switched(second.world, second.onD1)
    const outage = dieAfter(second.world, cut)
    await second.world.operator('unlock', again)
    outage.restore()
    const done = !second.world.lockOf(second.world.server.db)
    const retry = (await second.world.operator('unlock', again)).json
    assert.equal(done ? retry.refusal === 'not_locked' : retry.ok, true, `cut ${cut}: unlock cannot finish (${retry.refusal})`)
    assert.equal(second.world.lockOf(second.world.server.db), undefined)
    second.world.close()
  }
  assert.ok(cut >= 5, `control: only ${cut} places to cut`)
  console.log(`PASS unlock cut off at each of ${cut} places leaves a way back or a finished move`)
}

/** An `abort` that lands between the mark and the lift, from a copy of the old release still running. */
async function abortDuringUnlock() {
  const { world, jobId, onD1 } = await verified()
  const act = { jobId, actorId: world.actorId }
  await switched(world, onD1)
  const onTurso = world.env
  const real = world.server.fetch
  let answer = null
  let started = false
  world.server.fetch = async (...args) => {
    if (!started && world.data.prepare("SELECT 1 FROM system_flags WHERE key = 'database_move_live'").get()) {
      started = true
      world.env = onD1
      answer = (await world.operator('abort', act)).json
      world.env = onTurso
    }
    return real(...args)
  }
  const unlocked = (await world.operator('unlock', act)).json
  world.server.fetch = real
  assert.equal(answer?.ok, true, `control: the abort ran in between (${answer?.refusal})`)
  assert.equal(world.lockOf(world.data), undefined)
  assert.equal(unlocked.refusal, 'not_locked', 'the copy of an aborted move was opened')
  assert.ok(world.lockOf(world.server.db).includes(jobId))
  world.close()
  console.log('PASS an abort during unlock never leaves both databases open')
}

/** A cron step that began before `begin` makes its last write after the copy was verified. */
async function cronStepFromBeforeTheLock() {
  const world = await boot()
  const db = world.env.DB
  let release
  let reached
  const gate = new Promise((resolve) => { release = resolve })
  const stepEnded = new Promise((resolve) => { reached = resolve })
  const held = (statement) => ({ ...statement, bind: (...values) => held(statement.bind(...values)), run: async () => { reached(); await gate; return statement.run() } })
  world.env = { ...world.env, DB: { ...db, prepare: (sql) => (/^\s*UPDATE settings SET value/.test(sql) ? held(db.prepare(sql)) : db.prepare(sql)) } }
  const tick = world.cron('*/15 * * * *')
  await stepEnded
  const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
  await drain(world)
  const status = async () => (await world.operator('status', { jobId, direction: 'to-turso' })).json
  assert.equal((await status()).state, 'verified')
  release()
  await tick
  const progress = (database) => database.prepare("SELECT value FROM settings WHERE key = 'cron_rotation_state'").get()?.value
  assert.notEqual(progress(world.data), progress(world.server.db), 'control: the step wrote after "verified"')

  const onD1 = world.env
  await switched(world, onD1)
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: world.actorId }), 'verify_again', 'a copy checked while such a step could still be running was opened')
  world.env = onD1
  await world.restart()
  await lateVerify(world, jobId)
  const after = await status()
  assert.deepEqual([after.state, after.failure?.code], ['failed', 'source_changed'], 'the late write is found')
  assert.equal((await world.operator('abort', { jobId, actorId: world.actorId })).status, 200)
  world.close()
  console.log('PASS a write by a step from before the lock is found, and the copy checked too soon stays shut')
}

/** A Turso outage longer than every retry: the message is dropped, the job says so, and `resume` finishes it. */
async function outage() {
  const world = await boot()
  const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
  const [message] = world.queued.splice(world.queued.findIndex((one) => one.body.kind === 'database-copy'), 1)
  const restore = unreachable(world)
  world.retries.length = 0
  for (let attempt = 1; attempt <= 4; attempt += 1) await world.queue(message.queue, [message.body], attempt)
  restore()
  assert.deepEqual(world.retries.map((retry) => retry.delaySeconds), [30, 120, 600, 600], 'the waits reach past a short outage')
  const status = async () => (await world.operator('status', { jobId, direction: 'to-turso' })).json
  assert.equal((await status()).state, 'running', 'control: still waiting for its retries')
  const clock = Date.now
  Date.now = () => clock() + 21 * 60000
  try { assert.equal((await status()).state, 'stalled') } finally { Date.now = clock }
  assert.ok((await status()).progressAt, 'and when it last moved')
  assert.ok(world.lockOf(world.data).includes(jobId), 'nothing is unlocked by itself')
  assert.equal((await world.operator('resume', { jobId, direction: 'to-turso' })).status, 200)
  await drain(world)
  assert.equal((await status()).state, 'verified')
  world.close()
  console.log('PASS an outage past every retry shows as stalled and resume finishes the job')
}

/** The switch release published by mistake while rows are still being copied: the half copy takes no write. */
async function switchTooSoon() {
  const world = await boot()
  const onD1 = world.env
  const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
  const at = world.queued.findIndex((message) => message.body.kind === 'database-copy')
  const [message] = world.queued.splice(at, 1)
  await world.queue(message.queue, [message.body])
  assert.equal((await world.operator('status', { jobId })).json.phase, 'rows', 'control: the copy is half way')
  await switched(world, onD1)
  const refused = await write(world, 'on-half-a-copy')
  assert.deepEqual([refused.status, refused.json.code], [503, 'database_move_in_progress'])
  await drain(world)
  world.env = onD1
  await world.restart()
  assert.equal((await world.operator('resume', { jobId })).status, 200)
  await drain(world)
  assert.equal((await world.operator('status', { jobId })).json.state, 'verified')
  world.close()
  console.log('PASS a switch release published in the middle of the copy takes no write, and the copy still ends verified')
}

/** The one rule of `unlock` and `status` on when a comparison counts. */
async function lateRule() {
  const { build } = require('esbuild')
  const out = await build({ entryPoints: [path.join(ROOT, 'src', 'routes', 'dbCopyOperator.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'error', alias: { 'cloudflare:workers': path.join(ROOT, 'scripts/read-budget/cloudflare-workers-stub.mjs') } })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require)
  const { comparisonLateEnough } = mod.exports
  const held = { startedAt: '2027-01-04T15:00:00.000Z' }
  const locked = Date.parse(held.startedAt)
  const job = (seconds) => ({ figures: [{ name: 'sales', same: true }], verifyStartedAt: locked + seconds * 1000 })
  assert.equal(comparisonLateEnough(job(15 * 60 + 59), held), false, '15 min 59 s')
  assert.equal(comparisonLateEnough(job(16 * 60), held), true, '16 min 0 s')
  assert.equal(comparisonLateEnough({ ...job(3600), figures: [] }, held), false, 'no figures')
  assert.equal(comparisonLateEnough({ ...job(3600), figures: undefined }, held), false, 'no figures at all')
  assert.equal(comparisonLateEnough({ figures: job(3600).figures }, held), false, 'no start of the comparison')
  assert.equal(comparisonLateEnough(job(3600), { startedAt: 'unreadable' }), false, 'an unreadable lock time')
  console.log('PASS a comparison counts from minute 16 after the lock, with figures and two readable times')
}

/** What `status` adds for the person watching: read only, and true only for this job's own lock. */
async function progressAnswers() {
  const world = await boot()
  const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
  const status = async () => (await world.operator('status', { jobId, direction: 'to-turso' })).json
  const seen = []
  for (;;) {
    const at = world.queued.findIndex((message) => message.body.kind === 'database-copy')
    if (at < 0) break
    const [message] = world.queued.splice(at, 1)
    await world.queue(message.queue, [message.body])
    const queued = world.queued.length
    const writes = () => [world.data, world.server.db].map((db) => db.prepare('SELECT total_changes() AS n').get().n)
    const before = writes()
    const answer = await status()
    assert.deepEqual([writes(), world.queued.length], [before, queued], 'status writes nothing and queues nothing')
    seen.push(answer)
  }
  const rows = seen.filter((answer) => answer.phase === 'rows')
  assert.ok(rows.length > 2, 'control: the rows phase was seen')
  for (const answer of rows) {
    // An empty table has no page and no row to show for itself: it counts once the job's order has passed it.
    assert.equal(answer.tablesTotal, answer.tables.length)
    assert.ok(answer.tables.slice(answer.tablesDone + 1).every((table) => table.pages === 0), 'nothing past the order is counted')
  }
  assert.ok(rows.some((answer) => answer.tables.slice(0, answer.tablesDone).some((table) => table.class === 'copy' && table.rows === 0)), 'control: an empty table was passed and counted')
  assert.ok(seen.slice(0, -1).every((answer) => answer.comparisonLateEnough === false), 'false until verified')
  const soon = seen.at(-1)
  assert.deepEqual([soon.state, soon.comparisonLateEnough, soon.lockMinutes, soon.tablesDone], ['verified', false, 0, soon.tablesTotal])
  await lateVerify(world, jobId)
  const clock = Date.now
  Date.now = () => clock() + 18 * 60000
  try {
    const late = await status()
    assert.deepEqual([late.comparisonLateEnough, late.lockMinutes >= 18], [true, true])
  } finally { Date.now = clock }
  const lock = world.lockOf(world.data)
  const setLock = (db, value) => {
    db.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
    db.prepare("UPDATE system_flags SET value = ? WHERE key = 'maintenance'").run(value)
    db.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
  }
  setLock(world.data, lock.replace(jobId, 'another-job-0001'))
  assert.deepEqual(await status(), { ok: false, code: 'refused', refusal: 'unknown_job', jobId: 'another-job-0001' })
  setLock(world.data, lock)
  // On the database in use the job is found whatever the lock says.
  const onD1 = world.env
  await switched(world, onD1)
  const copied = world.lockOf(world.server.db)
  setLock(world.server.db, copied.replace(jobId, 'another-job-0001'))
  const others = await status()
  assert.deepEqual([others.state, others.comparisonLateEnough, 'lockMinutes' in others], ['verified', false, false], 'the lock of another job says nothing')
  setLock(world.server.db, copied)
  assert.equal((await status()).comparisonLateEnough, true, 'control')
  world.env = onD1
  await world.restart()
  assert.equal((await world.operator('abort', { jobId, actorId: world.actorId })).status, 200)
  const after = await status()
  assert.deepEqual([after.comparisonLateEnough, 'lockMinutes' in after], [false, false], 'no lock')
  world.close()
  console.log('PASS status adds tables passed, minutes of this lock and whether the comparison is late enough, and only reads')
}

/** Rehearsal of 29 Dec 2026: an index took 21 seconds, the answer was given up, and the second try met the first one's saved work. */
async function slowIndex() {
  const world = await boot()
  const limits = []
  const timeout = AbortSignal.timeout
  AbortSignal.timeout = (ms) => { limits.push(ms); return timeout.call(AbortSignal, ms) }
  const real = world.server.fetch
  const clock = Date.now
  try {
    const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
    const status = async () => (await world.operator('status', { jobId, direction: 'to-turso' })).json
    limits.length = 0
    assert.equal((await status()).state, 'running')
    assert.ok(limits.length && Math.max(...limits) <= 10_000, 'a person waits ten seconds at most')

    const next = () => world.queued.splice(world.queued.findIndex((one) => one.body.kind === 'database-copy'), 1)[0]
    let late
    let delivered = false
    world.server.fetch = async (url, init) => {
      if (delivered || !/CREATE (UNIQUE )?INDEX/.test(String(init.body))) return real(url, init)
      if (!late) { late = [url, init]; throw new Error('The operation was aborted due to timeout') }
      delivered = true
      await real(...late)
      return real(url, init)
    }
    limits.length = 0
    world.retries.length = 0
    let message
    while (!world.retries.length) { message = next(); await world.queue(message.queue, [message.body]) }
    assert.equal(Math.max(...limits), 300_000, 'the copy waits five minutes')
    assert.ok(!world.queued.some((one) => one.body.kind === 'database-copy'), 'control: only the retry is left')
    await world.queue(message.queue, [message.body], 2)
    assert.ok(delivered, 'control: the retry met the work of the first try')
    const again = world.queued.filter((one) => one.body.kind === 'database-copy')
    assert.deepEqual(again.map((one) => one.delaySeconds), [60], 'it looks again a minute later')

    // Every trip takes a minute: a message stops beginning new work long before the 15 minutes it may run.
    world.server.fetch = async (url, init) => { const at = Date.now(); Date.now = () => at + 60_000; trips += 1; return real(url, init) }
    let trips = 0
    message = next()
    await world.queue(message.queue, [message.body])
    assert.ok(trips >= 4 && trips <= 7, `${trips} trips of a minute in one message`)
    world.server.fetch = real
    Date.now = clock
    await drain(world)
    assert.equal((await status()).state, 'verified')
  } finally {
    AbortSignal.timeout = timeout
    world.server.fetch = real
    Date.now = clock
    world.close()
  }
  console.log('PASS an index that outlasts the wait: the copy waits longer than a person, looks again by itself and ends verified')
}

/** Only a verified copy unlocks, only a named user who may restore backups acts, and the cache marker moves. */
async function gates() {
  const world = await boot()
  world.data.exec("INSERT INTO users(username, name, password, is_active, permissions, organization_id, must_change_password) SELECT 'clerk', 'Clerk', password, 1, '{}', organization_id, 0 FROM users WHERE username = 'admin'")
  const clerk = world.data.prepare("SELECT id FROM users WHERE username = 'clerk'").get().id
  assert.equal(await refusalOf(world, 'begin', { direction: 'to-turso', actorId: clerk }), 'actor_not_permitted')
  assert.equal(world.lockOf(world.data), undefined, 'nothing locked')
  const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
  assert.equal(await refusalOf(world, 'abort', { jobId, actorId: clerk }), 'actor_not_permitted')
  const onD1 = world.env
  await drain(world)
  const clock = Date.now
  Date.now = () => clock() + 17 * 60000
  assert.equal((await world.operator('verify', { jobId, direction: 'to-turso' })).status, 200)
  await switched(world, onD1)
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: world.actorId }), 'not_verified', 'a copy being checked again')
  world.env = onD1
  await world.restart()
  await drain(world)
  await switched(world, onD1)
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: clerk }), 'actor_not_permitted')
  const lock = world.server.db.prepare("SELECT value FROM system_flags WHERE key = 'maintenance'").get().value
  const setLock = (value) => {
    world.server.db.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
    world.server.db.prepare("UPDATE system_flags SET value = ? WHERE key = 'maintenance'").run(value)
    world.server.db.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
  }
  setLock(lock.replace(jobId, 'another-job-0001'))
  assert.equal(await refusalOf(world, 'unlock', { jobId, actorId: world.actorId }), 'not_locked', 'the lock of another job')
  setLock(lock)
  const marker = () => world.server.db.prepare("SELECT value FROM system_flags WHERE key = 'data_epoch'").get()?.value
  const before = marker()
  assert.equal((await world.operator('unlock', { jobId, actorId: world.actorId })).status, 200)
  assert.notEqual(marker(), before, 'nothing cached from before the move is served')
  world.close()
  console.log('PASS unlock needs a verified copy, its own lock and a permitted user, and moves the cache marker')
}

async function secrets() {
  const world = await boot()
  const echo = `SQLite error: no such table: ${TURSO.token} ${TURSO.url}`
  // The first request to Turso is the look at whether the target is empty.
  world.server.next({ echo })
  const failed = await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })
  assert.notEqual(failed.status, 200)
  assert.equal(world.lockOf(world.data), undefined, 'a start that fails leaves no lock')
  const jobId = (await world.operator('begin', { direction: 'to-turso', actorId: world.actorId })).json.jobId
  for (let i = 0; i < 4; i += 1) {
    const at = world.queued.findIndex((message) => message.body.kind === 'database-copy')
    const [message] = world.queued.splice(at, 1)
    world.server.next(i === 2 ? { status: 401, body: echo } : { echo, code: i === 3 ? 'SQLITE_CONSTRAINT' : null })
    await world.queue(message.queue, [message.body])
    if (!world.queued.some((queued) => queued.body.kind === 'database-copy')) await world.operator('resume', { jobId, direction: 'to-turso' })
  }
  await world.operator('status', { jobId, direction: 'to-turso' })
  await world.operator('status', { jobId: 'no-such-job-1', direction: 'to-turso' })
  world.close()
  const shown = JSON.stringify([answers, lines])
  for (const secret of [TURSO.token, 'fake-database-fake-org', OPERATOR]) assert.ok(!shown.includes(secret), `${secret} leaked`)
  assert.ok(lines.some((line) => line.includes('[database-copy]')), 'control: the failures were logged')
  console.log('PASS no answer and no log line carries the address or either token')
}

;(async () => {
  const all = [guard, move, inUse, inUseSinceTheFirstLook, allCompared, aborted,abortedWhileUnreachable, abortAfterGoLive, forbiddenMoves, unlockWithoutFigures, unlockCutOff,abortDuringUnlock, cronStepFromBeforeTheLock, outage, slowIndex, lateRule, progressAnswers, switchTooSoon, gates, secrets]
  // Names as arguments run those alone, so that a busy laptop can take the file in parts.
  const named = process.argv.slice(2)
  for (const check of all) if (!named.length || named.includes(check.name)) await check()
  kept?.close()
  console.log('\nOK')
})().catch((error) => { process.stderr.write(`${util.inspect(error)}\n${lines.slice(-20).join('\n')}\n`); process.exitCode = 1 })
