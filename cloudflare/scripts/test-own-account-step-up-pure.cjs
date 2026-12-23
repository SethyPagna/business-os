'use strict'
// An open administrator screen must not be enough to take an account. Resetting your own password goes through
// change-password (which asks for the old one), resetting another administrator asks for the acting administrator's
// own password, and changing your own sign-in email (the reset-link address) asks for it on both account writers.
// Drives the real routes/users.ts over in-memory SQLite.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { passwordHashStub } = require('./harness/password_hash_stub.cjs')
const { openDb } = require('./harness/d1compat.cjs')

function load(rel, overrides = {}) {
  const sourcePath = path.join(__dirname, '..', 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', '__filename', '__dirname', output)(
    (request) => Object.prototype.hasOwnProperty.call(overrides, request) ? overrides[request] : require(request),
    mod, mod.exports, sourcePath, path.dirname(sourcePath),
  )
  return mod.exports
}

const SCHEMA = `
  CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, permissions TEXT DEFAULT '{}', code TEXT, is_system INTEGER DEFAULT 0, updated_at TEXT);
  CREATE TABLE organizations (id INTEGER PRIMARY KEY, name TEXT, slug TEXT, public_id TEXT, is_active INTEGER DEFAULT 1);
  CREATE TABLE organization_groups (id INTEGER PRIMARY KEY, organization_id INTEGER, name TEXT, slug TEXT, is_default INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1);
  CREATE TABLE users (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL, name TEXT, password TEXT, organization_id INTEGER, organization_group_id INTEGER,
    phone TEXT, phone_lookup TEXT, phone_verified INTEGER DEFAULT 0, email TEXT, email_verified INTEGER DEFAULT 0, avatar_path TEXT,
    permissions TEXT DEFAULT '{}', role_id INTEGER, otp_enabled INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1,
    deleted_at TEXT, created_at TEXT, updated_at TEXT,
    google_subject TEXT, google_email TEXT, google_email_verified INTEGER DEFAULT 0, google_linked_at TEXT
  );
`

let db
let actor
let verifications
let auditRows = []
const isAdmin = (u) => u?.isAdmin === true || u?.role_code === 'admin'
const usersRoute = load('routes/users.ts', {
  '../lib/roleDefaults': load('lib/roleDefaults.ts'),
  hono: require('hono'),
  '../lib/passwordHash': passwordHashStub,
  '../lib/imageAudit': { enqueueImageNormalization: async () => {} },
  '../lib/db': { getDb: (env) => env.DB },
  '../lib/userIdentity': { buildUserRenameStatements: () => [] },
  '../lib/adminControlGuard': { planAdminControlWrite: async () => ({ guard: { sql: 'SELECT 1', params: {} } }), isAdminControlGuardAbort: () => false, lastAdminRequiredBody: () => ({}) },
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', actor); return next() }, revokeUserSessions: async () => {} },
  '../lib/audit': { changedFields: () => null, auditChangeColumns: () => ({}), audit: async (_env, ...args) => { auditRows.push(args) } },
  '../lib/permissions': require('./harness/permissions_stub.cjs').permissionsWith({ isAdminControlUser: isAdmin }),
  '../lib/conflictControl': { assertUpdatedAtMatch: () => {}, getExpectedUpdatedAt: () => null, writeConflictResponse: () => ({}), WriteConflictError: class {} },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {}, bumpVersions: async () => {} },
  '../lib/fileAssets': { getMediaType: () => 'image', buildUniqueStoredName: (n) => n, sanitizeOriginalFileName: (n) => n },
  '../lib/uploadSecurity': { validateUploadedBuffer: () => {} },
  '../lib/rateLimit': { checkRateLimit: async () => ({ allowed: true }), peekRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }), recordRateLimitEvent: async () => {}, getClientIp: () => '127.0.0.1' },
  '../lib/currentPasswordGuard': {
    CURRENT_PASSWORD_RATE_LIMITED_ERROR: 'Too many wrong current-password attempts. Please try again later.',
    verifyCurrentPassword: async (_c, who, plain, hash) => { verifications.push(who); return hash === `hash:${plain}` ? { ok: true } : { ok: false, rateLimited: false } },
  },
  '../lib/passwordPolicy': { newPasswordProblem: () => null, newPasswordProblemError: () => '', passwordTooShort: () => false, passwordMinLengthError: () => '', passwordKnownLeaked: () => false, setPasswordMustChange: async () => {} },
  '../lib/googleOauth': { isGoogleLinkReady: () => false },
  '../index': {},
  '../lib/actorSnapshot': { actorSnapshot: (u) => u?.username || null },
}).default
const ctx = { waitUntil(p) { p?.catch?.(() => {}) }, passThroughOnException() {} }

const OWNER = { id: 1, username: 'owner', name: 'Owner', isAdmin: true }

function reset() {
  db = openDb([SCHEMA])
  db.exec(`INSERT INTO roles(id,name,code) VALUES (1,'Admin','admin'), (2,'Cashier','cashier')`)
  db.exec(`INSERT INTO users(id,username,name,password,email,role_id,is_active) VALUES
    (1,'owner','Owner','hash:owner-pw','owner@example.com',1,1),
    (2,'cashier','Cashier','hash:cashier-pw','cashier@example.com',2,1),
    (3,'second','Second','hash:second-pw','second@example.com',1,1)`)
  actor = OWNER
  verifications = []
  auditRows = []
}

async function send(method, url, body) {
  const res = await usersRoute.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { DB: db }, ctx)
  const text = await res.text()
  return { status: res.status, body: JSON.parse(text), text }
}

const userRow = (id) => db.prepare('SELECT password, email FROM users WHERE id = @id').get({ id })

let failures = 0
async function check(name, fn) {
  try { reset(); await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

;(async () => {
  await check('reset-password on your own account is refused and changes nothing', async () => {
    const res = await send('POST', '/users/1/reset-password', { newPassword: 'owner-new-pass' })
    assert.equal(res.status, 400, res.text)
    assert.equal(res.body.code, 'use_change_password')
    assert.equal(userRow(1).password, 'hash:owner-pw')
  })

  await check('resetting another administrator needs your own password: missing and wrong are refused', async () => {
    const missing = await send('POST', '/users/3/reset-password', { newPassword: 'second-new-pass' })
    assert.equal(missing.status, 400, missing.text)
    assert.equal(missing.body.code, 'current_password_required')
    const wrong = await send('POST', '/users/3/reset-password', { newPassword: 'second-new-pass', currentPassword: 'second-pw' })
    assert.equal(wrong.status, 400, wrong.text)
    assert.equal(wrong.body.code, 'incorrect_password', "the target's own password is not accepted")
    assert.equal(userRow(3).password, 'hash:second-pw')
  })

  await check('resetting another administrator with your own password works', async () => {
    const res = await send('POST', '/users/3/reset-password', { newPassword: 'second-new-pass', currentPassword: 'owner-pw' })
    assert.equal(res.status, 200, res.text)
    assert.equal(userRow(3).password, 'hash:second-new-pass')
    assert.deepEqual(verifications, [{ actorId: 1, targetId: 1 }], "the miss allowance is the actor's own sign-in")
  })

  await check("an administrator's reset removes the linked Google sign-in", async () => {
    db.exec("UPDATE users SET google_subject = 'sub-2', google_email_verified = 1, google_linked_at = CURRENT_TIMESTAMP WHERE id = 2")
    const res = await send('POST', '/users/2/reset-password', { newPassword: 'cashier-new-pass' })
    assert.equal(res.status, 200, res.text)
    const row = db.prepare('SELECT google_subject, google_email_verified, google_linked_at FROM users WHERE id = 2').get({})
    assert.deepEqual([row.google_subject, row.google_email_verified, row.google_linked_at], [null, 0, null])
  })

  await check('resetting a staff account still needs no password', async () => {
    const res = await send('POST', '/users/2/reset-password', { newPassword: 'cashier-new-pass' })
    assert.equal(res.status, 200, res.text)
    assert.deepEqual(verifications, [])
  })

  for (const [route, body] of [
    ['/users/1/profile', { adminOverride: true }],
    ['/users/1', { role_id: 1 }],
  ]) {
    const save = (extra) => send('PUT', route, { username: 'owner', name: 'Owner', ...body, ...extra })
    await check(`PUT ${route}: changing your own email without your password is refused`, async () => {
      const res = await save({ email: 'intruder@example.com' })
      assert.equal(res.status, 400, res.text)
      assert.equal(res.body.code, 'current_password_required')
      assert.equal(userRow(1).email, 'owner@example.com')
      const cleared = await save({ email: '' })
      assert.equal(cleared.status, 400, cleared.text)
      assert.equal(userRow(1).email, 'owner@example.com')
    })
    await check(`PUT ${route}: a wrong password is refused, the right one changes the email`, async () => {
      const wrong = await save({ email: 'new@example.com', currentPassword: 'nope' })
      assert.equal(wrong.status, 400, wrong.text)
      assert.equal(wrong.body.code, 'incorrect_password')
      assert.equal(userRow(1).email, 'owner@example.com')
      const right = await save({ email: 'new@example.com', currentPassword: 'owner-pw' })
      assert.equal(right.status, 200, right.text)
      assert.equal(userRow(1).email, 'new@example.com')
    })
    await check(`PUT ${route}: saving your own account with the same email asks nothing`, async () => {
      const res = await save({ email: ' Owner@Example.com ' })
      assert.equal(res.status, 200, res.text)
      assert.deepEqual(verifications, [])
    })
  }

  await check("an administrator editing a staff member's email asks nothing", async () => {
    const res = await send('PUT', '/users/2', { username: 'cashier', name: 'Cashier', role_id: 2, email: 'other@example.com' })
    assert.equal(res.status, 200, res.text)
    assert.deepEqual(verifications, [])
  })

  await check('the log says what a new user, a new role and a deleted role were granted', async () => {
    const lastDetails = (action, entity) => auditRows.filter((row) => row[2] === action && row[3] === entity).at(-1)?.[5]
    const role = await send('POST', '/roles', { name: 'Helper', permissions: { pos: true, all: false } })
    assert.equal(role.status, 200, role.text)
    assert.deepEqual(lastDetails('create', 'role'), { name: 'Helper', permissions: { pos: true, all: false } })
    // The in-memory adapter answers inserts in D1's raw shape, so the id is read back.
    const roleId = db.prepare("SELECT id FROM roles WHERE name = 'Helper'").get({}).id

    const user = await send('POST', '/users', { username: 'new-till', password: 'a-long-password', role_id: roleId, permissions: { sales: true } })
    assert.equal(user.status, 200, user.text)
    assert.deepEqual(lastDetails('create', 'user'), { username: 'new-till', name: 'new-till', roleId, permissions: { sales: true } })

    db.exec(`UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE role_id = ${roleId}`)
    const removed = await send('DELETE', `/roles/${roleId}`, {})
    assert.equal(removed.status, 200, removed.text)
    assert.deepEqual(lastDetails('delete', 'role'), { name: 'Helper', permissions: { pos: true, all: false } })
  })

  if (failures) { console.error(`${failures} failing`); process.exit(1) }
  console.log('all ok')
})()
