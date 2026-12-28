// An administrator's session left open must not be enough to take the shop over (routes/users.ts refuseWithoutOwnPassword).
//
// Before this rule two requests did it without any password: another e-mail address on the own account, then the reset link
// that is sent there; or a second administrator, who may set the first one's password. Each write that hands over an
// administrator account now needs the own current password, and every other save stays as it was.
//
// The real routes/users.ts, routes/auth.ts, lib/verification.ts, the real password check with its limit and every migration
// run here. The only replaced parts are the sign-in cookie and the mail service, which is caught before it is called.
// Run: node scripts/test-admin-handover-password-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const bcrypt = require('bcryptjs')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const MIGRATIONS = loadAll()
const OWNER = 901, HELPER = 902, CASHIER = 903, SECOND = 904, RETIRED = 905
const PASSWORD = 'owner-password-1'
const HASH = bcrypt.hashSync(PASSWORD, 4)
const mailed = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('https://api.resend.com/')) return new Response('', { status: 404 }) // the leaked-password list
  mailed.push(JSON.parse(init.body))
  return new Response('{"id":"x"}', { status: 200 })
}

let raw, actorId = OWNER, family = 1
const audits = []
// What another request writes in the moment between the check and the write of the one under test.
let meanwhile = null
const inBetween = () => { const sql = meanwhile; meanwhile = null; if (sql) raw.exec(sql) }
const db = {
  prepare: (sql) => {
    const s = raw.prepare(sql)
    return { get: async (p) => s.get(p), all: async (p) => s.all(p), run: async (p) => { inBetween(); const r = s.run(p); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } } }
  },
  batch: (items) => { inBetween(); return raw.batch(items) }, exec: (sql) => raw.exec(sql),
}
const sessionUser = (id) => {
  const row = raw.prepare(`SELECT u.id, u.username, u.name, u.organization_id, u.role_id, u.permissions, r.code AS role_code, r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = @id AND u.is_active = 1 AND u.deleted_at IS NULL`).get({ id })
  return row ? { ...row } : null
}
const authLib = {
  requireAuth: async (c, next) => { const user = sessionUser(actorId); if (!user) return c.json({ error: 'Not authenticated' }, 401); c.set('user', user); return next() },
  currentSessionLimitFamily: async () => family, getSessionUser: async () => sessionUser(actorId), revokeUserSessions: (_env, _id, options) => db.batch(options?.change || []), closeLiveConnections: async () => {}, revokeSession: async () => {},
  createSession: async () => ({ token: 't', expiresAt: '2099-01-01T00:00:00.000Z' }), setSessionCookie() {}, clearSessionCookie() {}, getSessionToken: () => 't',
}
const auditLib = { audit: async (_env, ...args) => { audits.push(args) }, changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }),
  requestDeviceColumnSql: () => 'NULL', requestDeviceParams: () => ({}), auditRefusalOnce: async () => {} }
const overrides = {
  '../lib/db': { getDb: () => db }, './db': { getDb: () => db }, '../lib/auth': authLib, './auth': authLib, '../lib/audit': auditLib, './audit': auditLib,
  '../durable-objects/broadcastHub': { broadcast: async () => {} }, '../lib/cache': { bumpVersion: async () => {}, bumpVersions: async () => {} },
  '../lib/imageAudit': { enqueueImageNormalization: async () => {} },
}
const cache = new Map()
function load(rel) {
  if (cache.has(rel)) return cache.get(rel).exports
  const mod = { exports: {} }
  cache.set(rel, mod)
  const file = path.join(__dirname, '..', 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file }).outputText
  new Function('require', 'module', 'exports', output)((request) => {
    if (Object.hasOwn(overrides, request)) return overrides[request]
    if (!request.startsWith('.')) return require(request)
    const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
    return load(next.endsWith('.ts') ? next : `${next}.ts`)
  }, mod, mod.exports)
  return mod.exports
}
const users = load('routes/users.ts').default
const auth = load('routes/auth.ts').default
const env = () => ({ DB: raw, CACHE: { get: async () => null, put: async () => {}, delete: async () => {} }, APP_ENCRYPTION_KEY: 'd'.repeat(64), RESEND_API_KEY: 'placeholder', RESEND_FROM_EMAIL: 'shop@example.test', BUSINESS_OS_ADMIN_URL: 'https://admin.shop.test' })
async function send(app, method, url, body) {
  const later = []
  const res = await app.request(url, { method, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify(body) }, env(), { waitUntil: (work) => { later.push(work) }, passThroughOnException() {} })
  await Promise.all(later) // the reset e-mail goes out after the answer
  const json = await res.json().catch(() => null)
  return { status: res.status, code: json?.code, body: json }
}
const row = (id) => ({ ...raw.prepare('SELECT * FROM users WHERE id = @id').get({ id }) })
const count = () => raw.prepare('SELECT COUNT(*) AS n FROM users').get({}).n
const roleId = (code) => raw.prepare('SELECT id FROM roles WHERE code = @code').get({ code }).id
const edit = (id, changes = {}) => {
  const { username, name, email, phone, role_id, is_active, permissions } = row(id)
  return send(users, 'PUT', `/users/${id}`, { username, name, email, phone, role_id, is_active, permissions: JSON.parse(permissions || '{}'), ...changes })
}
const profile = (id, changes = {}) => {
  const { username, name, email, phone } = row(id)
  return send(users, 'PUT', `/users/${id}/profile`, { username, name, email, phone, adminOverride: true, ...changes })
}
const newUser = (changes = {}) => send(users, 'POST', '/users', { username: 'fresh', name: 'Fresh', password: 'a-long-enough-pass-9', role_id: roleId('employee'), ...changes })

function reset() {
  raw = openDb(MIGRATIONS)
  actorId = OWNER; family = 1; mailed.length = 0; audits.length = 0; meanwhile = null
  const has = raw.prepare("SELECT COUNT(*) AS n FROM roles WHERE code IN ('admin','employee')").get({}).n
  if (Number(has) < 2) raw.exec(`INSERT OR IGNORE INTO roles(name,code,permissions,is_system) VALUES('Admin','admin','{"all":true}',1),('Employee','employee','{"sales":true}',0)`)
  raw.exec("INSERT INTO roles(id,name,code,permissions,is_system) VALUES(77,'Team leader',NULL,'{\"sales\":true}',0),(78,'Owners',NULL,'{\"all\":true}',0)")
  const add = raw.prepare(`INSERT INTO users(id,username,name,email,password,role_id,permissions,is_active) VALUES(@id,@username,@username,@email,@password,@role_id,'{}',@is_active)`)
  for (const [id, username, email, code, active] of [[OWNER, 'owner', 'owner@shop.test', 'admin', 1], [HELPER, 'helper', 'helper@shop.test', 'employee', 1], [CASHIER, 'cashier', null, null, 1], [SECOND, 'second', 'second@shop.test', 'admin', 1], [RETIRED, 'retired', 'retired@shop.test', 'admin', 0]]) {
    add.run({ id, username, email, password: HASH, role_id: code ? roleId(code) : 77, is_active: active })
  }
}

let passed = 0
async function check(name, run) { reset(); await run(); passed += 1; console.log(`ok - ${name}`) }
const asks = (answer, label) => assert.deepEqual([answer.status, answer.code], [400, 'current_password_required'], `${label}: ${JSON.stringify(answer.body)}`)
const saves = (answer, label) => assert.equal(answer.status, 200, `${label}: ${JSON.stringify(answer.body)}`)

;(async () => {
  await check('an open session cannot send the reset link to another address', async () => {
    asks(await edit(OWNER, { email: 'someone.else@evil.test' }), 'Users page')
    asks(await profile(OWNER, { email: 'someone.else@evil.test' }), 'My Profile')
    assert.equal(row(OWNER).email, 'owner@shop.test')
    await send(auth, 'POST', '/password-reset/email', { identifier: 'owner' })
    assert.deepEqual(mailed.map((mail) => mail.to), [['owner@shop.test']], 'the link still goes to the owner')
  })

  await check('an open session cannot make an administrator, by any road', async () => {
    const before = count()
    asks(await newUser({ role_id: roleId('admin') }), 'a new administrator')
    asks(await newUser({ role_id: 78 }), 'a new account in a role with full control')
    asks(await newUser({ permissions: { all: true } }), 'a new account with full control of its own')
    assert.equal(count(), before)
    asks(await edit(HELPER, { role_id: roleId('admin') }), 'the administrator role')
    asks(await edit(HELPER, { role_id: 78 }), 'a role with full control')
    asks(await edit(HELPER, { permissions: { all: true } }), 'full control of its own')
    asks(await edit(RETIRED, { is_active: 1 }), 'an administrator let back in')
    asks(await send(users, 'PUT', '/roles/77', { name: 'Team leader', permissions: { all: true } }), 'a role people hold gains full control')
    assert.equal(sessionUser(HELPER).role_code, 'employee')
    assert.equal(row(RETIRED).is_active, 0)
    assert.equal(JSON.parse(raw.prepare('SELECT permissions FROM roles WHERE id = 77').get({}).permissions).all, undefined)
  })

  await check('a person cannot be put into a role that is not there yet, and a role with full control is not made without the password', async () => {
    const next = Number(raw.prepare('SELECT MAX(id) AS n FROM roles').get({}).n) + 1
    const early = await edit(HELPER, { role_id: next })
    assert.deepEqual([early.status, early.code], [409, 'role_missing'], JSON.stringify(early.body))
    for (const odd of ['abc', -1, 1.5, '77x']) assert.equal((await edit(HELPER, { role_id: odd })).code, 'role_missing', String(odd))
    asks(await send(users, 'POST', '/roles', { name: 'Helpers', permissions: { all: true } }), 'a new role with full control')
    assert.equal(Number(raw.prepare('SELECT MAX(id) AS n FROM roles').get({}).n), next - 1)
    saves(await send(users, 'POST', '/roles', { name: 'Helpers', permissions: { sales: true } }), 'an ordinary new role')
    saves(await send(users, 'POST', '/roles', { name: 'Partners', permissions: { all: true }, currentPassword: PASSWORD }), 'with the password')
    assert.equal(sessionUser(HELPER).role_code, 'employee')
  })

  await check('a person whose role is gone can still be saved, switched off and deleted', async () => {
    const lost = () => { reset(); raw.exec(`UPDATE users SET role_id = 4321 WHERE id = ${HELPER}`) }
    lost(); saves(await edit(HELPER, { name: 'New name' }), 'saved')
    lost(); saves(await edit(HELPER, { is_active: 0 }), 'switched off')
    lost(); saves(await edit(HELPER, { delete_user: true }), 'deleted')
    lost(); assert.equal((await edit(HELPER, { role_id: 4322 })).code, 'role_missing', 'another lost role is still refused')
    lost(); asks(await send(users, 'POST', '/roles', { name: 'Late', permissions: { all: true } }), 'the role that would fall to that person')
  })

  await check('"active" is one value for the check and for the write', async () => {
    const odd = '1.00000000000000011102230246251565404236316680908203126' // 1 for the database, not for JavaScript
    const answer = await edit(RETIRED, { is_active: odd })
    if (answer.status === 200) assert.equal(row(RETIRED).is_active, 0, JSON.stringify(answer.body))
    const raised = await edit(HELPER, { role_id: roleId('admin'), is_active: odd })
    assert.ok(raised.code === 'current_password_required' || row(HELPER).is_active === 0, JSON.stringify(raised.body))
    assert.equal(sessionUser(HELPER)?.role_code === 'admin', false)
    saves(await edit(CASHIER, { is_active: 2 }), 'an odd number')
    assert.equal(row(CASHIER).is_active, 0)
    saves(await edit(CASHIER, { is_active: true }), 'true')
    assert.equal(row(CASHIER).is_active, 1)
  })

  await check('two edits at the same moment do not make an administrator without the password', async () => {
    const changed = (answer, label) => assert.deepEqual([answer.status, answer.code], [409, 'admin_control_changed'], `${label}: ${JSON.stringify(answer.body)}`)
    const roleGains = "UPDATE roles SET permissions = '{\"all\":true}' WHERE id = 77"
    meanwhile = roleGains
    changed(await edit(HELPER, { role_id: 77 }), 'the role gains full control while the person is put into it')
    assert.equal(sessionUser(HELPER).role_code, 'employee')

    reset()
    raw.exec("UPDATE users SET role_id = (SELECT id FROM roles WHERE code = 'employee') WHERE id = 903") // nobody holds role 77
    meanwhile = `UPDATE users SET role_id = 77 WHERE id = ${HELPER}`
    changed(await send(users, 'PUT', '/roles/77', { name: 'Team leader', permissions: { all: true } }), 'the person comes into the role while it gains full control')
    assert.equal(JSON.parse(raw.prepare('SELECT permissions FROM roles WHERE id = 77').get({}).permissions).all, undefined)

    reset()
    raw.exec(`UPDATE users SET permissions = '{"all":false}' WHERE id = ${CASHIER}`) // in role 77, kept out of full control by an own entry
    meanwhile = `UPDATE users SET permissions = '{}' WHERE id = ${CASHIER}`
    changed(await send(users, 'PUT', '/roles/77', { name: 'Team leader', permissions: { all: true } }), 'the own entry goes at the same moment')

    reset()
    const before = count()
    meanwhile = roleGains
    changed(await newUser({ role_id: 77 }), 'a new account in that role')
    assert.equal(count(), before)

    reset()
    saves(await edit(HELPER, { role_id: 77 }), 'control: nothing else happens')
    saves(await newUser({ role_id: 77 }), 'control: a new account')
  })

  await check('an open session cannot take another administrator over', async () => {
    asks(await send(users, 'POST', `/users/${SECOND}/reset-password`, { newPassword: 'brand-new-pass-77' }), 'a new password')
    asks(await edit(SECOND, { email: 'someone.else@evil.test' }), 'another address')
    asks(await profile(SECOND, { email: null }), 'no address')
    assert.equal(row(SECOND).password, HASH)
    assert.equal(row(SECOND).email, 'second@shop.test')
  })

  await check('with the own password each of them saves', async () => {
    const mine = { currentPassword: PASSWORD }
    saves(await edit(OWNER, { email: 'new.owner@shop.test', ...mine }), 'own address')
    saves(await profile(OWNER, { email: 'newer.owner@shop.test', ...mine }), 'own address in My Profile')
    assert.equal(row(OWNER).email, 'newer.owner@shop.test')
    saves(await newUser({ role_id: roleId('admin'), ...mine }), 'a new administrator')
    saves(await edit(HELPER, { role_id: roleId('admin'), ...mine }), 'a raise')
    saves(await edit(RETIRED, { is_active: 1, ...mine }), 'let back in')
    saves(await send(users, 'PUT', '/roles/77', { name: 'Team leader', permissions: { all: true }, ...mine }), 'the role')
    saves(await send(users, 'POST', `/users/${SECOND}/reset-password`, { newPassword: 'brand-new-pass-77', ...mine }), 'a new password')
    assert.ok(!JSON.stringify(audits).includes(PASSWORD), 'the password is not written to the history')
  })

  await check('every other save asks for nothing', async () => {
    saves(await edit(OWNER, { name: 'New Name', phone: '012345678', email: ' OWNER@shop.test ' }), 'own name and phone, the same address')
    saves(await profile(OWNER, { name: 'Newer Name' }), 'My Profile')
    saves(await edit(SECOND, { name: 'Second Name' }), 'the name of another administrator')
    saves(await edit(SECOND, { role_id: roleId('employee') }), 'an administrator made an employee')
    saves(await edit(HELPER, { email: 'helper.new@shop.test' }), 'the address of an employee')
    saves(await send(users, 'POST', `/users/${HELPER}/reset-password`, { newPassword: 'brand-new-pass-78' }), 'the password of an employee')
    saves(await newUser(), 'a new employee')
    saves(await send(users, 'PUT', '/roles/77', { name: 'Team leader', permissions: { sales: true, inventory: true } }), 'a role that stays ordinary')
  })

  await check('a wrong password changes nothing and waits after ten tries, like everywhere; the right one of another person is wrong', async () => {
    raw.prepare('UPDATE users SET password = @p WHERE id = @id').run({ p: bcrypt.hashSync('password-of-helper', 4), id: HELPER })
    const wrong = await edit(HELPER, { role_id: roleId('admin'), currentPassword: 'password-of-helper' })
    assert.deepEqual([wrong.status, wrong.code], [400, 'incorrect_password'])
    for (const value of [{ a: 1 }, 5, true, ['x']]) asks(await edit(HELPER, { role_id: roleId('admin'), currentPassword: value }), 'a value that is no text')
    for (let i = 0; i < 9; i += 1) await profile(OWNER, { email: 'x@evil.test', currentPassword: `guess-${i}` })
    const locked = await newUser({ role_id: roleId('admin'), currentPassword: PASSWORD })
    assert.deepEqual([locked.status, locked.code], [429, 'current_password_rate_limited'], 'one allowance for all of these writes')
    family = 2
    saves(await newUser({ role_id: roleId('admin'), currentPassword: PASSWORD }), 'a fresh sign-in has its own tries')
  })

  await check('the other checks answer first, so nobody types a password for a change that cannot save', async () => {
    raw.exec(`UPDATE users SET is_active = 0 WHERE id = ${SECOND}`)
    assert.equal((await edit(OWNER, { is_active: 0, email: 'x@y.test' })).code, 'last_admin_required')
    assert.equal((await edit(OWNER, { username: 'renamed', email: 'x@y.test' })).code, 'rename_choice_required')
    assert.equal((await newUser({ role_id: roleId('admin'), username: 'owner' })).status, 409)
    actorId = HELPER
    assert.equal((await newUser({ role_id: roleId('admin'), currentPassword: PASSWORD })).status, 403, 'no password makes an employee an administrator')
  })

  globalThis.fetch = realFetch
  console.log(`${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
