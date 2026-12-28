'use strict'
// A new password, an account switched off, a device rejected or a two-step sign-in cleared ends sign-ins. That was a second save: when it was lost, the
// old sign-in, say on a stolen phone, went on behind the new password. Now both are saved or neither. Also: an administrator made ordinary is signed out
// (nobody ever approved that device), and of two people who save the same account at once the second is told.
// The real routes and lib/auth.ts with real cookies, on every migration. Run (from cloudflare/): node scripts/test-account-change-ends-sign-ins-pure.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const bcrypt = require('bcryptjs')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { transpileOnce } = require('./harness/transpile_once.cjs')

const OWNER = 901, SECOND = 902, CASHIER = 903, PASSWORD = 'owner-password-1', NEW = 'a-long-enough-pass-9', HASH = bcrypt.hashSync(PASSWORD, 4)
globalThis.fetch = async () => new Response('', { status: 404 }) // the list of leaked passwords
const loadRoutes = () => {
  const overrides = {
    '../lib/db': { getDb: () => db }, './db': { getDb: () => db },
    '../durable-objects/broadcastHub': { broadcast: async () => {}, endLiveConnections: async () => {} },
    '../lib/verification': { consumePasswordResetLink: async () => ({ ok: true, userId: CASHIER }), issuePasswordResetLink: async () => ({ issued: false }), normalizeEmail: String, isEmailConfigured: () => false },
  }
  const cache = new Map()
  const load = (rel) => {
    if (cache.has(rel)) return cache.get(rel).exports
    const mod = { exports: {} }, file = path.join(__dirname, '..', 'src', rel)
    cache.set(rel, mod)
    new Function('require', 'module', 'exports', transpileOnce(fs.readFileSync(file, 'utf8'), file))((request) => {
      if (Object.hasOwn(overrides, request)) return overrides[request]
      if (!request.startsWith('.')) return require(request)
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
      return load(next.endsWith('.ts') ? next : `${next}.ts`)
    }, mod, mod.exports)
    return mod.exports
  }
  return { users: load('routes/users.ts').default, auth: load('routes/auth.ts').default, devices: load('routes/devices.ts').default }
}

let raw, meanwhile = null
const between = () => { const sql = meanwhile; meanwhile = null; if (sql) raw.exec(sql) }
const db = {
  prepare: (sql) => {
    const s = raw.prepare(sql)
    return { get: async (p) => s.get(p), all: async (p) => s.all(p), run: async (p) => { between(); const r = s.run(p); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } } }
  },
  batch: async (items) => { between(); return raw.batch(items) }, exec: async (sql) => raw.exec(sql),
}
const { users, auth, devices } = loadRoutes()
const token = (id) => `always.${id}`
const get = (sql, params = {}) => raw.prepare(sql).get(params)
const row = (id) => get('SELECT * FROM users WHERE id = @id', { id })
const signedIn = (id) => Number(get('SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = @id AND revoked_at IS NULL', { id }).n)
async function send(app, method, url, body, actor = OWNER) {
  const later = []
  const res = await app.request(url, {
    method, headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '203.0.113.9', ...(actor ? { Cookie: `bos_session=${token(actor)}` } : {}) }, body: JSON.stringify(body || {}),
  }, { DB: raw, CACHE: { get: async () => null, put: async () => {}, delete: async () => {} }, APP_ENCRYPTION_KEY: 'd'.repeat(64) }, { waitUntil: (p) => later.push(p), passThroughOnException() {} })
  await Promise.allSettled(later)
  return { status: res.status, body: await res.json().catch(() => null) }
}
const edit = (id, changes) => {
  const { username, name, email, phone, role_id, is_active, permissions, updated_at } = row(id)
  return send(users, 'PUT', `/users/${id}`, { username, name, email, phone, role_id, is_active, permissions: JSON.parse(permissions || '{}'), expectedUpdatedAt: updated_at, ...changes })
}

function reset() {
  raw = openDb(loadAll()); meanwhile = null
  const role = (code) => get('SELECT id FROM roles WHERE code = @code', { code }).id
  raw.exec("INSERT OR IGNORE INTO roles(name,code,permissions,is_system) VALUES('Admin','admin','{\"all\":true}',1),('Employee','employee','{\"sales\":true}',0)")
  raw.exec("INSERT INTO roles(id,name,code,permissions,is_system) VALUES(77,'Team leader',NULL,'{\"sales\":true}',0),(78,'Owners',NULL,'{\"all\":true}',0)")
  for (const [id, username, roleId] of [[OWNER, 'owner', role('admin')], [SECOND, 'second', role('admin')], [CASHIER, 'cashier', role('employee')]]) {
    raw.prepare(`INSERT INTO users(id,username,name,password,role_id,permissions,is_active,otp_enabled,updated_at) VALUES(@id,@username,@username,@password,@roleId,'{}',1,1,'2026-12-01 08:00:00')`).run({ id, username, password: HASH, roleId })
    raw.prepare(`INSERT INTO trusted_devices(id,user_id,device_id,device_name,status) VALUES(@id,@id,@device,'Phone','approved')`).run({ id, device: `phone-${id}` })
    raw.prepare(`INSERT INTO user_sessions(user_id,token_hash,device_id,expires_at,last_seen_at) VALUES(@id,@hash,@device,'2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP)`)
      .run({ id, hash: createHash('sha256').update(token(id)).digest('hex'), device: `phone-${id}` })
  }
}
const cutOff = () => raw.exec("CREATE TRIGGER cut_off BEFORE UPDATE OF revoked_at ON user_sessions BEGIN SELECT RAISE(ABORT, 'Network connection lost') ; END")

let passed = 0
async function check(name, run) {
  reset()
  try { await run(); passed += 1; console.log(`ok - ${name}`) } catch (error) { process.exitCode = 1; console.error(`not ok - ${name}\n${error.message}`) }
}
/** `act` once with the end of the sign-ins cut off (nothing may be saved), then again undisturbed. */
async function bothOrNeither(who, act, saved) {
  const before = signedIn(who)
  cutOff()
  const broken = await act()
  assert.ok(broken.status >= 500, JSON.stringify(broken))
  assert.deepEqual([saved(), signedIn(who)], [false, before], 'nothing is saved alone')
  raw.exec('DROP TRIGGER cut_off')
  const answer = await act()
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.deepEqual([saved(), signedIn(who)], [true, 0])
}
const has = (id, password) => bcrypt.compareSync(password, row(id).password) || row(id).password !== HASH

;(async () => {
  await check('an administrator gives somebody a new password', () =>
    bothOrNeither(CASHIER, () => send(users, 'POST', `/users/${CASHIER}/reset-password`, { newPassword: NEW }), () => has(CASHIER, NEW)))
  await check('a new password by the e-mailed link', () =>
    bothOrNeither(CASHIER, () => send(auth, 'POST', '/password-reset/complete', { accessToken: 'link', newPassword: NEW }, null), () => has(CASHIER, NEW)))
  await check('an account is switched off', () =>
    bothOrNeither(CASHIER, () => edit(CASHIER, { is_active: 0 }), () => row(CASHIER).is_active === 0))
  await check('two-step sign-in is cleared for somebody', () =>
    bothOrNeither(CASHIER, () => send(auth, 'POST', '/otp/recover', { userId: CASHIER, password: PASSWORD, confirmation: 'RESET 2FA' }), () => row(CASHIER).otp_enabled === 0))
  for (const decision of ['revoke', 'reject']) await check(`a device: ${decision}`, () =>
    bothOrNeither(CASHIER, () => send(devices, 'POST', `/${CASHIER}/${decision}`), () => get('SELECT status FROM trusted_devices WHERE id = @id', { id: CASHIER }).status === 'rejected'))

  await check('the own password: this browser stays signed in, the others do not; a forced change is over', async () => {
    raw.prepare(`INSERT INTO user_sessions(user_id,token_hash,expires_at,last_seen_at) VALUES(${CASHIER},'other','2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP)`).run({})
    raw.exec(`UPDATE users SET must_change_password = 1 WHERE id = ${CASHIER}`)
    const answer = await send(users, 'POST', `/users/${CASHIER}/change-password`, { currentPassword: PASSWORD, newPassword: NEW }, CASHIER)
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.deepEqual([signedIn(CASHIER), has(CASHIER, NEW), row(CASHIER).must_change_password], [1, true, 0])
  })

  await check('an administrator made ordinary signs in again, anybody else stays signed in', async () => {
    assert.equal((await edit(CASHIER, { role_id: 77 })).status, 200)
    assert.equal((await edit(SECOND, { name: 'Second person' })).status, 200)
    assert.deepEqual([signedIn(CASHIER), signedIn(SECOND)], [1, 1])
    assert.equal((await edit(SECOND, { role_id: 77 })).status, 200)
    assert.deepEqual([signedIn(SECOND), signedIn(OWNER)], [0, 1])
  })

  await check('the same when their role loses full control', async () => {
    raw.exec(`UPDATE users SET role_id = 78 WHERE id = ${SECOND}; UPDATE users SET role_id = 77 WHERE id = ${CASHIER}`)
    const change = (id, name, permissions) => send(users, 'PUT', `/roles/${id}`, { name, permissions })
    assert.equal((await change(77, 'Team leader', { sales: true, reports: true })).status, 200)
    assert.deepEqual([signedIn(CASHIER), signedIn(SECOND)], [1, 1])
    assert.equal((await change(78, 'Owners', { sales: true })).status, 200)
    assert.deepEqual([signedIn(CASHIER), signedIn(SECOND), signedIn(OWNER)], [1, 0, 1])
  })

  await check('two people save the same account at once: the second is told and nothing of it is saved', async () => {
    meanwhile = `UPDATE users SET permissions = '{"sales":false}', updated_at = '2026-12-02 08:00:00' WHERE id = ${CASHIER}`
    const answer = await edit(CASHIER, { name: 'Late', is_active: 0 })
    assert.deepEqual([answer.status, answer.body?.code, answer.body?.actualUpdatedAt], [409, 'write_conflict', '2026-12-02 08:00:00'], JSON.stringify(answer.body))
    assert.equal(answer.body.current.password, undefined)
    assert.deepEqual([row(CASHIER).name, row(CASHIER).is_active, row(CASHIER).permissions, signedIn(CASHIER)], ['cashier', 1, '{"sales":false}', 1])
  })

  console.log(`\n${passed} checks passed.`)
})().catch((error) => { console.error(error); process.exit(1) })
