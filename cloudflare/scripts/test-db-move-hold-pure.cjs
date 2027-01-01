'use strict'
// While the database is being moved, the writers the staff write lock does not reach write nothing to the old database:
// sign-in (staff, customer, Google), password resets, 2FA, device approval, sessions, switches, and the background work a
// read or a queue starts. Signed-in people keep reading. Real Worker (harness/db_backend_world.cjs) over node:sqlite.
//
// HOLD_SOURCES=<sha> runs the same checks with the changed Worker sources taken from that commit (they fail there).
// HOLD_CALLS_BASE=<sha> also compares, with no lock, the database calls of the guarded paths with that commit's.
// Run: node scripts/test-db-move-hold-pure.cjs
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const util = require('node:util')
const { bootBackendWorld, ORIGIN, ROOT } = require('./harness/db_backend_world.cjs')

const lines = []
for (const name of ['log', 'warn', 'error', 'info', 'debug']) {
  const real = console[name].bind(console)
  console[name] = (...args) => { const line = util.format(...args); lines.push(line); if (/^(PASS|FAIL|\n?OK)/.test(line)) real(line) }
}

const REPO = path.join(ROOT, '..')
const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
function sourcesAt(sha) {
  if (!sha) return {}
  const changed = git('diff', '--name-only', '--diff-filter=M', sha, '--', 'cloudflare/src').split('\n').filter((name) => name.endsWith('.ts'))
  return Object.fromEntries(changed.map((name) => [name.slice('cloudflare/src/'.length), git('show', `${sha}:${name}`)]))
}

const MOVE = 'database_move_in_progress'
const pack = (language) => JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'frontend', 'src', 'lang', `${language}.json`), 'utf8'))
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex')

async function totp(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const char of base32) bits += alphabet.indexOf(char).toString(2).padStart(5, '0')
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const hmac = crypto.createHmac('sha1', key).update(counter).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0')
}

async function boot(sources, env = {}) {
  // A move can be held only where one can be run: the operator secret is set, as on the night.
  const world = await bootBackendWorld({ seed: false, sources, env: { APP_ENCRYPTION_KEY: 'd'.repeat(64), DATABASE_COPY_OPERATOR_TOKEN: 'operator-token-for-the-hold-0123456789abcd', ...env } })
  world.data.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
  world.adminId = world.data.prepare("SELECT id FROM users WHERE username = 'admin'").get().id
  return world
}

const permitted = (db, work) => {
  db.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
  work()
  db.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
}
const lock = (db) => permitted(db, () => db.prepare("INSERT INTO system_flags(key, value) VALUES ('maintenance', ?)")
  .run(JSON.stringify({ mode: 'database-move', token: 't', jobId: 'job-lock-1', direction: 'to-turso', startedAt: '2026-12-23T00:00:00.000Z', startedBy: 'admin' })))
const unlock = (db) => permitted(db, () => db.exec("DELETE FROM system_flags WHERE key = 'maintenance'"))

const SKIPPED = new Set(['login_lockouts', 'portal_auth_lockouts', 'portal_password_resets', 'portal_sessions', 'quota_usage', 'rate_limit_events', 'user_sessions', 'verification_codes'])

/** Every row of every table that would be copied, so any write to one shows. */
function copied(db) {
  const out = {}
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE '%\\_fts%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'").all()) {
    // The start-up check's per-build cache row is left out of the copy too (lib/dbCopyCore.ts).
    const filter = name === 'system_flags' ? " WHERE key <> 'core_invariants_build'" : ''
    if (!SKIPPED.has(name)) out[name] = JSON.stringify(db.prepare(`SELECT * FROM "${name}"${filter}`).all(), (key, value) => (typeof value === 'bigint' ? String(value) : value))
  }
  return out
}
function unchanged(before, db, label) {
  const after = copied(db)
  const moved = Object.keys(after).filter((name) => after[name] !== before[name])
  assert.deepEqual(moved, [], `${label} wrote to ${moved}`)
}

let failures = 0
async function check(label, work) {
  try {
    await work()
    console.log(`PASS ${label}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL ${label}: ${String(error?.message || error).split('\n').slice(0, 3).join(' | ')}`)
  }
}

const refusedForMove = (answer, label) => assert.deepEqual([answer.status, answer.json?.code], [503, MOVE], `${label}: ${answer.status} ${answer.text.slice(0, 160)}`)

async function addStaff(world, { id, username }) {
  world.data.prepare("INSERT OR IGNORE INTO roles(id, name, code, permissions, is_system) VALUES (777, 'Cashier', 'move_cashier', '{\"pos\":true}', 0)").run()
  world.data.prepare("INSERT INTO users(id, username, name, password, role_id, permissions, is_active, organization_id, must_change_password) VALUES (?, ?, ?, 'x', 777, '{}', 1, ?, 0)")
    .run(id, username, username, world.orgId)
  const token = `tok-${username}`
  world.data.prepare("INSERT INTO user_sessions(user_id, token_hash, device_name, device_tz, device_id, expires_at, last_seen_at) VALUES (?, ?, 'Till', 'Asia/Phnom_Penh', ?, '2099-01-01T00:00:00.000Z', datetime('now'))")
    .run(id, sha256(token), `device-${username}-0001`)
  return `bos_session=${token}`
}

async function signInAndCredentials(sources) {
  const world = await boot(sources)
  const password = world.adminPassword
  const login = (username, secret, extra = {}) => world.send('POST', '/api/auth/login', { username, password: secret, ...extra }, { cookie: null })
  // 2FA turned on before the lock, and a first factor passed, so the second step can be tried under it.
  const setup = await world.send('POST', '/api/auth/otp/setup', { password })
  assert.equal(setup.status, 200, setup.text)
  const confirmed = await world.send('POST', '/api/auth/otp/confirm', { userId: world.adminId, token: await totp(setup.json.secret), password })
  assert.equal(confirmed.status, 200, confirmed.text)
  const first = await login('admin', password)
  assert.ok(first.json.otpChallenge, `control: the first factor answers a challenge, ${first.text}`)
  world.data.prepare("UPDATE users SET email = 'admin@example.test' WHERE id = ?").run(world.adminId)
  const linkToken = 'reset-link-token-for-the-move-test'
  world.data.prepare("INSERT INTO verification_codes(user_id, purpose, code_hash, target, max_attempts, expires_at, created_at) VALUES (?, 'password_reset_link', ?, 'admin@example.test', 1, '2099-01-01 00:00:00', datetime('now'))")
    .run(world.adminId, sha256(linkToken))
  lock(world.data)
  const before = copied(world.data)

  await check('a right password is refused with the short message in both languages', async () => {
    const answer = await login('admin', password)
    refusedForMove(answer, 'login')
    assert.equal(answer.json.error, pack('en').database_move_in_progress)
    assert.equal(answer.json.error, 'Database is moving. Try again in a few minutes.')
    assert.match(pack('km').database_move_in_progress, /[ក-៿]/)
    assert.doesNotMatch(pack('km').database_move_in_progress, /សូម/)
    assert.equal(answer.setCookie, null)
    unchanged(before, world.data, 'sign-in')
  })
  await check('a wrong password and an unknown name get the same answer', async () => {
    refusedForMove(await login('admin', 'wrong-password-on-purpose'), 'wrong password')
    refusedForMove(await login('nobody-at-all', 'wrong-password-on-purpose'), 'unknown name')
    unchanged(before, world.data, 'failed sign-in')
  })
  await check('the second sign-in factor is refused', async () => {
    refusedForMove(await world.send('POST', '/api/auth/otp/verify', { userId: world.adminId, token: await totp(setup.json.secret), otpChallenge: first.json.otpChallenge }, { cookie: null }), 'otp verify')
    unchanged(before, world.data, 'otp verify')
  })
  await check('password resets are refused, for a known and an unknown account alike', async () => {
    for (const identifier of ['admin', 'nobody-at-all']) {
      refusedForMove(await world.send('POST', '/api/auth/password-reset/admin-request', { identifier }, { cookie: null }), `admin request ${identifier}`)
      refusedForMove(await world.send('POST', '/api/auth/password-reset/email', { identifier }, { cookie: null }), `email ${identifier}`)
    }
    refusedForMove(await world.send('POST', '/api/auth/password-reset/complete', { accessToken: linkToken, newPassword: 'A-Brand-New-Pass-2027' }, { cookie: null }), 'complete')
    assert.equal(world.data.prepare('SELECT consumed_at FROM verification_codes WHERE code_hash = ?').get(sha256(linkToken)).consumed_at, null, 'the link stays usable')
    unchanged(before, world.data, 'password reset')
  })
  await check('2FA, session length, device approval and read switches are refused', async () => {
    for (const [method, url, body] of [
      ['POST', '/api/auth/otp/setup', { password, currentToken: await totp(setup.json.secret) }],
      ['POST', '/api/auth/otp/disable', { password }],
      ['POST', '/api/auth/session-duration', { sessionDuration: '1d' }],
      ['POST', '/api/auth/devices/1/approve', {}],
      ['POST', '/api/auth/devices/sessions/revoke-user', { userId: world.adminId }],
      ['POST', '/api/auth/oauth/unlink', { currentPassword: password }],
      ['PUT', '/api/runtime/read-switches', { name: 'probe', state: 'off' }],
    ]) refusedForMove(await world.send(method, url, body), `${method} ${url}`)
    unchanged(before, world.data, 'authenticated writes')
  })
  await check('a signed-in person keeps reading and can sign out', async () => {
    assert.equal((await world.send('GET', '/api/auth/me')).status, 200)
    assert.equal((await world.send('GET', '/api/settings')).status, 200)
    assert.equal((await world.send('POST', '/api/auth/logout', {})).status, 200)
    unchanged(before, world.data, 'reading')
  })
  await check('a customer sign-in and sign-up are refused', async () => {
    refusedForMove(await world.send('POST', '/api/portal/auth/signin', { phone: '012345678', password: 'x' }, { cookie: null }), 'portal sign-in')
    refusedForMove(await world.send('POST', '/api/portal/auth/signup', { phone: '012345678', password: 'x' }, { cookie: null }), 'portal sign-up')
    unchanged(before, world.data, 'portal sign-in')
  })
  await check('control: without the lock the same people sign in', async () => {
    unlock(world.data)
    const answer = await login('admin', password)
    assert.ok(answer.status === 200 && answer.json.otpRequired, `${answer.status} ${answer.text}`)
  })
  world.close()
}

/** A signed-in cashier and everything a read or a queued message would write about: the background writers' work. */
async function backgroundFixtures(world) {
  const cashier = await addStaff(world, { id: 4001, username: 'cashier_move' })
  world.data.prepare("INSERT INTO trusted_devices(user_id, device_id, device_name, status) VALUES (4001, 'device-cashier_move-0001', 'Till', 'approved')").run()
  const account = Number(world.data.prepare("INSERT INTO portal_accounts(membership_id, name, phone, password_hash, consent_version, consent_at, age_confirmed_at) VALUES ('LC-00001', 'Shopper', '012000111', 'x', ?, datetime('now'), datetime('now')) RETURNING id").get(portalConsentVersion()).id)
  world.data.prepare("INSERT INTO portal_sessions(account_id, token_hash, expires_at) VALUES (?, ?, '2099-01-01T00:00:00.000Z')").run(account, sha256('portal-token'))
  for (const [table, key] of [['telegram_scheduled_sends', 'overview-queued'], ['telegram_scheduled_sends', 'overview-drained']]) {
    world.data.prepare(`INSERT INTO ${table}(send_key, kind, shift_id, due_at, created_at, dispatch) VALUES (?, 'shift_overview', 1, '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 'fallback')`).run(key)
  }
  world.data.prepare("INSERT INTO telegram_shift_report_sends(send_key, shift_id, payload_json, due_at, dispatch, created_at) VALUES ('report-queued', 1, '{}', '2000-01-01T00:00:00.000Z', 'fallback', '2000-01-01T00:00:00.000Z')").run()
  await world.env.ASSETS.put('uploads/tiny.png', new Uint8Array([137, 80, 78, 71]))
  world.data.exec("DELETE FROM system_flags WHERE key = 'core_invariants_build'")
  return { cashier, account }
}

const backgroundWork = async (world, cashier) => {
  await world.queue('business-os-backup-assets', [{ kind: 'telegram-shift-overview', key: 'overview-queued' }])
  await world.queue('business-os-backup-assets', [{ kind: 'telegram-shift-report', key: 'report-queued' }])
  await world.queue('business-os-media', [{ kind: 'optimize-image', assetKey: 'uploads/tiny.png' }])
  await world.send('GET', '/api/auth/me', undefined, { cookie: cashier })
  await world.request(new Request(`${ORIGIN}/api/portal/auth/me`, { headers: { cookie: 'bos_portal=portal-token' } }))
}

function assertBackgroundWrote(world, account) {
  const status = (table, key) => world.data.prepare(`SELECT status FROM ${table} WHERE send_key = ?`).get(key).status
  assert.notEqual(status('telegram_scheduled_sends', 'overview-queued'), 'pending')
  assert.notEqual(status('telegram_shift_report_sends', 'report-queued'), 'pending')
  assert.ok(world.data.prepare("SELECT cookie_bound_at FROM trusted_devices WHERE user_id = 4001").get().cookie_bound_at, 'the device was bound')
  assert.ok(world.data.prepare('SELECT member_code FROM portal_accounts WHERE id = ?').get(account).member_code, 'the member code was minted')
  assert.ok(world.data.prepare("SELECT 1 FROM image_audit WHERE key = 'uploads/tiny.png'").get(), 'the image was recorded')
}

async function background(sources) {
  const world = await boot(sources)
  const { cashier, account } = await backgroundFixtures(world)
  lock(world.data)
  const before = copied(world.data)

  await check('a queued or drained Telegram send stays pending', async () => {
    await world.queue('business-os-backup-assets', [{ kind: 'telegram-shift-overview', key: 'overview-queued' }])
    await world.queue('business-os-backup-assets', [{ kind: 'telegram-shift-report', key: 'report-queued' }])
    // The first GET of a fresh isolate drains what is due.
    await world.restart()
    assert.equal((await world.send('GET', '/api/settings')).status, 200)
    unchanged(before, world.data, 'telegram')
  })
  await check('the start-up check of a new isolate changes nothing that is copied', async () => {
    await world.restart()
    assert.equal((await world.send('GET', '/api/settings')).status, 200)
    unchanged(before, world.data, 'start-up check')
  })
  await check('a signed-in device is not bound to its cookie', async () => {
    const answer = await world.send('GET', '/api/auth/me', undefined, { cookie: cashier })
    assert.equal(answer.status, 200, answer.text)
    unchanged(before, world.data, 'device adoption')
    assert.equal(answer.setCookie, null)
  })
  await check('a customer reading their account mints no member code', async () => {
    const answer = await world.request(new Request(`${ORIGIN}/api/portal/auth/me`, { headers: { cookie: 'bos_portal=portal-token' } }))
    assert.equal(answer.status, 200, await answer.clone().text())
    assert.equal(world.data.prepare('SELECT member_code FROM portal_accounts WHERE id = ?').get(account).member_code, null)
  })
  await check('a queued image step records nothing', async () => {
    await world.queue('business-os-media', [{ kind: 'optimize-image', assetKey: 'uploads/tiny.png' }])
    unchanged(before, world.data, 'media queue')
  })
  await check('control: without the lock the same work writes', async () => {
    unlock(world.data)
    await world.restart()
    await backgroundWork(world, cashier)
    assertBackgroundWrote(world, account)
  })
  world.close()
}

// Today's production has neither setting. [answer status, database calls] of each guarded path there.
const SWITCHED_OFF = {
  'staff sign-in': [200, 13],
  // Two calls of these two are the line in the history about the failed sign-in (lib/signInFailureLog.ts).
  'staff sign-in, wrong password': [401, 14],
  'staff sign-in, unknown name': [401, 9],
  'customer sign-in': [401, 6],
  'admin reset request': [200, 5],
  'email reset': [200, 1],
  'reset complete': [400, 1],
  'device adoption': [200, 2],
  'staff write': [200, 5],
  'member code': [200, 5], // 1 of them the account's last use, once a day; 6 until a customer's session cost one call instead of three (portalSession.ts)
  'telegram overview': [null, 4],
  'telegram report': [null, 3],
  'image step': [null, 1],
}

/** With neither setting, no guard asks about a move, sends a call of its own or changes an answer. */
async function switchedOff(sources) {
  const off = () => boot(sources, { DATABASE_COPY_OPERATOR_TOKEN: undefined, PORTAL_ABUSE_HMAC_SECRET: 'p'.repeat(48) })
  const asked = (world) => world.log.flatMap((entry) => (entry.kind === 'batch' ? entry.statements : [entry])).filter((statement) => statement.sql.includes('database-move')).map((statement) => statement.sql.trim().split('\n')[0])

  await check('switched off: each guarded path makes the calls and gives the answers it did before the guards', async () => {
    const world = await off()
    const { cashier } = await backgroundFixtures(world)
    const got = {}
    const count = async (label, work) => {
      const from = world.log.length
      const answer = await work()
      got[label] = [answer?.status ?? null, world.log.length - from]
    }
    const post = (url, body, cookie = null) => world.send('POST', url, body, { cookie })
    await count('staff sign-in', () => post('/api/auth/login', { username: 'admin', password: world.adminPassword }))
    await count('staff sign-in, wrong password', () => post('/api/auth/login', { username: 'admin', password: 'wrong-password-on-purpose' }))
    await count('staff sign-in, unknown name', () => post('/api/auth/login', { username: 'nobody-at-all', password: 'wrong-password-on-purpose' }))
    await count('customer sign-in', () => post('/api/portal/auth/signin', { phone: '012000111', password: 'wrong-password' }))
    await count('admin reset request', () => post('/api/auth/password-reset/admin-request', { identifier: 'admin' }))
    await count('email reset', () => post('/api/auth/password-reset/email', { identifier: 'admin' }))
    await count('reset complete', () => post('/api/auth/password-reset/complete', { accessToken: 'no-such-token', newPassword: 'A-Brand-New-Pass-2027' }))
    await count('device adoption', () => world.send('GET', '/api/auth/me', undefined, { cookie: cashier }))
    await count('staff write', () => post('/api/auth/session-duration', { sessionDuration: '1d' }, cashier))
    await count('member code', () => world.request(new Request(`${ORIGIN}/api/portal/auth/me`, { headers: { cookie: 'bos_portal=portal-token' } })))
    await count('telegram overview', () => world.queue('business-os-backup-assets', [{ kind: 'telegram-shift-overview', key: 'overview-queued' }]))
    await count('telegram report', () => world.queue('business-os-backup-assets', [{ kind: 'telegram-shift-report', key: 'report-queued' }]))
    await count('image step', () => world.queue('business-os-media', [{ kind: 'optimize-image', assetKey: 'uploads/tiny.png' }]))
    console.log(`PASS switched off: ${JSON.stringify(got)}`)
    assert.deepEqual(asked(world), [], 'a guard asked about a move')
    assert.deepEqual(got, SWITCHED_OFF)
    world.close()
  })
  // A lock can be left in a database (a restore to a moment during a move): without the settings it stops no sign-in or background write.
  await check('switched off: sign-in and the background writers ignore a lock left in the database', async () => {
    const world = await off()
    const { cashier, account } = await backgroundFixtures(world)
    lock(world.data)
    const answer = await world.send('POST', '/api/auth/login', { username: 'admin', password: world.adminPassword }, { cookie: null })
    assert.equal(answer.status, 200, answer.text)
    await backgroundWork(world, cashier)
    assertBackgroundWrote(world, account)
    world.close()
  })
}

function portalConsentVersion() {
  const text = fs.readdirSync(path.join(ROOT, 'src', 'lib')).map((name) => (name.endsWith('.ts') ? fs.readFileSync(path.join(ROOT, 'src', 'lib', name), 'utf8') : '')).join('\n')
  return /PORTAL_CONSENT_VERSION = '([^']+)'/.exec(text)[1]
}

/** With no lock, the guarded paths send the database as many calls as they did before the guards. */
async function callCounts(sources) {
  const world = await boot(sources)
  const cashier = await addStaff(world, { id: 4001, username: 'cashier_move' })
  const counts = []
  const count = async (label, work) => {
    const from = world.log.length
    await work()
    counts.push([label, world.log.length - from])
  }
  await count('sign-in right', () => world.send('POST', '/api/auth/login', { username: 'admin', password: world.adminPassword }, { cookie: null }))
  await count('sign-in wrong', () => world.send('POST', '/api/auth/login', { username: 'admin', password: 'wrong-password-on-purpose' }, { cookie: null }))
  await count('admin reset request', () => world.send('POST', '/api/auth/password-reset/admin-request', { identifier: 'admin' }, { cookie: null }))
  await count('email reset', () => world.send('POST', '/api/auth/password-reset/email', { identifier: 'admin' }, { cookie: null }))
  await count('reset complete', () => world.send('POST', '/api/auth/password-reset/complete', { accessToken: 'no-such-token', newPassword: 'A-Brand-New-Pass-2027' }, { cookie: null }))
  await count('me', () => world.send('GET', '/api/auth/me', undefined, { cookie: cashier }))
  await count('session length', () => world.send('POST', '/api/auth/session-duration', { sessionDuration: '1d' }, { cookie: cashier }))
  await count('switch off', () => world.send('PUT', '/api/runtime/read-switches', { name: 'probe', state: 'off' }))
  world.close()
  return counts
}

;(async () => {
  const sources = sourcesAt(process.env.HOLD_SOURCES)
  await signInAndCredentials(sources)
  await background(sources)
  await switchedOff(sources)
  if (process.env.HOLD_CALLS_BASE) {
    await check('with no lock, the same database calls as before', async () => {
      const now = await callCounts({})
      console.log(`PASS calls now ${JSON.stringify(now)}`)
      assert.deepEqual(now, await callCounts(sourcesAt(process.env.HOLD_CALLS_BASE)))
    })
  }
  if (failures) process.exitCode = 1
  else console.log('\nOK')
})().catch((error) => { process.stderr.write(`${util.inspect(error)}\n${lines.slice(-20).join('\n')}\n`); process.exitCode = 1 })
