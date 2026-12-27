// SEC1-01: a session re-issued by POST /api/auth/session-duration stays tied
// to the device it was re-issued on, so Devices -> Revoke / Reject kills it.
//
// The route used to take the device id from the request body. The app never
// sends one there (authTransport.updateSessionDuration spreads
// getClientDeviceInfo, which has no id), so saving "Default login duration"
// left the browser on a 10-year session with device_id NULL, and the admin's
// device revoke/reject (lib/auth.ts revokeSessionsForDevice, matched on
// device_id) revoked 0 rows for that phone.
//
// Drives the REAL lib/auth.ts (createSession, requireAuth, the session
// lookup), the real /session-duration and /me routes and the real
// routes/devices.ts revoke/reject routes over in-memory SQLite with every
// migration applied, using real Set-Cookie tokens.
//
// Pins:
//   - a re-issue carries the caller's session device_id and device_name,
//     whatever the body says (none, or another device's id);
//   - a call that loses the claim on the session it re-issues from is
//     answered 409 session_duration_conflict and mints nothing;
//   - Devices -> Revoke and Reject kill the sign-in AND every re-issued
//     session of it, including one minted from a minted one. The route revokes
//     the session it re-issues from, so re-issues that stay live beside their
//     sign-in (liveReissue: the shape of every session re-issued before that)
//     are built directly, and one chain is built through the real route;
//   - a row re-issued before this fix (device_id NULL, limit_family_id set)
//     is revoked with its family too;
//   - controls: the same account's session on another device, and another
//     account's session with the same device id, stay signed in.

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { passwordHashStub, failedSignInCostStub } = require('./harness/password_hash_stub.cjs')
const { credentialGuardPassThrough } = require('./harness/credential_guard_stub.cjs')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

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

const noop = async () => {}
const adapt = (raw) => ({
  prepare(sql) {
    const stmt = raw.prepare(sql)
    return {
      get: async (params) => stmt.get(params),
      all: async (params) => stmt.all(params),
      run: async (params) => {
        const info = stmt.run(params)
        return { changes: info.meta?.changes ?? 0, lastInsertRowid: Number(info.meta?.last_row_id ?? 0) }
      },
    }
  },
  batch: (items) => raw.batch(items),
})
const libDb = { getDb: (env) => adapt(env.DB) }
const cookie = require('hono/cookie')
const rateLimit = load('lib/rateLimit.ts', { './db': libDb, '../index': {} })
const authLib = load('lib/auth.ts', { './planTier': load('lib/planTier.ts'), './db': libDb, 'hono/cookie': cookie, '../index': {} })
const isAdminControlUser = (u) => Number(u?.id) === 1

const loadAuthRoute = (authModule) => load('routes/auth.ts', {
  '../lib/readSwitches': { readDataEpoch: async () => null, epochTag: async () => null }, // 6.0.1048: /bootstrap announces the data epoch
  hono: require('hono'),
  '../lib/offlineSaleOwnership': load('lib/offlineSaleOwnership.ts'),
  '../lib/passwordHash': passwordHashStub,
  '../lib/failedSignInCost': failedSignInCostStub,
  '../lib/requestBodyGuard': credentialGuardPassThrough,
  '../lib/db': libDb,
  '../lib/auth': authModule,
  '../lib/verification': {
    issuePasswordResetLink: noop, consumePasswordResetLink: noop, isEmailConfigured: () => false,
    normalizeEmail: (v) => String(v || '').trim().toLowerCase(),
  },
  '../lib/audit': { audit: noop },
  '../lib/secretCrypto': { encryptSecret: async (v) => v, decryptSecret: async (v) => v },
  '../lib/totp': { generateTotpSecret: () => 'S', verifyTotpStep: async () => null },
  '../lib/permissions': { isAdminControlUser },
  '../lib/planTier': { resolvePlanTier: () => 'pro' },
  '../lib/productPlan': { productPlanSummary: () => ({}) },
  '../lib/rateLimit': rateLimit,
  '../lib/currentPasswordGuard': {},
  '../lib/passwordPolicy': { passwordTooShort: () => false, passwordMinLengthError: () => '', passwordKnownLeaked: () => false, setPasswordMustChange: async () => {} },
  '../lib/settingsVisibility': { settingsVisibleTo: (_user, v) => v },
  '../lib/otpChallenge': { issueOtpChallenge: async () => 'ch', isLiveOtpChallenge: async () => false, consumeOtpChallenge: noop },
  '../lib/signInFailureLog': { recordFailedSignIn: noop },
  '../lib/loginLockout': { recordFailedLogin: noop, getLoginLockoutState: async () => ({ locked: false }), clearLoginLockout: noop },
  '../lib/deviceTrust': { requiresDeviceApproval: () => false, checkDeviceTrust: async () => ({ status: 'approved' }) },
  '../lib/deviceCookie': { resolveAndPinDevice: async (_c, _userId, bodyId) => bodyId },
  '../lib/otpReplay': { isOtpStepReplayed: async () => false, markOtpStepUsed: noop },
  '../lib/googleOauth': {},
  '../index': {},
}).default

const authRoute = loadAuthRoute(authLib)

// requireAuth that does not ask whether the session is still live: what a
// call that authenticated before a parallel call won the claim has behind it.
const looseAuthRoute = loadAuthRoute({
  ...authLib,
  requireAuth: async (c, next) => {
    const token = cookie.getCookie(c, 'bos_session')
    const row = db.prepare('SELECT user_id FROM user_sessions WHERE token_hash = @hash').get({ hash: createHash('sha256').update(token).digest('hex') })
    c.set('user', { id: row.user_id, username: 'cashier' })
    return next()
  },
})

const devicesRoute = load('routes/devices.ts', {
  hono: require('hono'),
  '../lib/db': libDb,
  '../lib/auth': authLib,
  '../lib/audit': { audit: noop },
  '../lib/permissions': { isAdminControlUser },
  '../durable-objects/broadcastHub': { broadcast: noop },
  '../lib/deviceTrust': { maxApprovedDevicesPerUser: () => 5, countApprovedDevices: async () => 0 },
  '../lib/sqlBinding': load('lib/sqlBinding.ts'),
  '../lib/sessionIdle': load('lib/sessionIdle.ts'),
  '../index': {},
}).default

const ctx = { waitUntil(p) { p?.catch?.(() => {}) }, passThroughOnException() {} }
let db
let env

function reset() {
  db = openDb(loadAll())
  db.prepare(`INSERT INTO users (id, username, name, password) VALUES
    (1, 'owner', 'Owner', 'hash:owner-pass'),
    (2, 'cashier', 'Cashier', 'hash:p0'),
    (3, 'other', 'Other', 'hash:p3')`).run({})
  env = { DB: db }
}

const signIn = async (userId, deviceId, deviceName) =>
  (await authLib.createSession(env, userId, { sessionDuration: 'always', deviceId, deviceName })).token

async function send(route, method, url, token, body) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Cookie = `bos_session=${token}`
  const init = { method, headers }
  if (method !== 'GET') init.body = JSON.stringify(body || {})
  const res = await route.request(url, init, env, ctx)
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch (_) {}
  const minted = /bos_session=([^;]+)/.exec(res.headers.get('set-cookie') || '')?.[1] || null
  return { status: res.status, body: json, text, minted }
}

// Exactly what the app sends when someone saves "Default login duration":
// AppContext.updateSessionDuration -> authTransport spreads getClientDeviceInfo()
// (clientTime / deviceTz / deviceName) and adds sessionDuration. No device id.
const APP_BODY = { sessionDuration: 'always', clientTime: '2026-09-28T01:00:00.000Z', deviceTz: 'Asia/Phnom_Penh', deviceName: 'Cashier phone' }

async function reissue(token, body = APP_BODY) {
  const res = await send(authRoute, 'POST', '/session-duration', token, body)
  assert.equal(res.status, 200, `session-duration: ${res.text}`)
  assert.ok(res.minted && res.minted !== token, 'a new session cookie was issued')
  return res.minted
}

// A re-issue that leaves its source live: the shape of every session re-issued
// before POST /session-duration revoked its source. Same family and the
// source's device, as the route sets.
async function liveReissue(token) {
  const row = db.prepare('SELECT user_id, device_id, device_name, COALESCE(limit_family_id, id) AS family FROM user_sessions WHERE token_hash = @hash')
    .get({ hash: createHash('sha256').update(token).digest('hex') })
  return (await authLib.createSession(env, row.user_id, {
    sessionDuration: 'always', deviceId: row.device_id, deviceName: row.device_name || undefined, limitFamilyId: row.family,
  })).token
}

const alive = async (token) => (await send(authRoute, 'GET', '/me', token)).status === 200
const rowCount = () => db.prepare('SELECT COUNT(*) AS n FROM user_sessions').get({}).n
const lastRow = () => db.prepare('SELECT * FROM user_sessions ORDER BY id DESC LIMIT 1').get({})
const addDevice = (id, userId, deviceId, status) => db.prepare(`
  INSERT INTO trusted_devices (id, user_id, device_id, device_name, status) VALUES (@id, @user_id, @device_id, 'Cashier phone', @status)
`).run({ id, user_id: userId, device_id: deviceId, status })

let failures = 0
async function check(name, fn) {
  try { reset(); await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

;(async () => {
  await check('a re-issue with the app\'s own body keeps the device id and name of the calling session', async () => {
    const signedIn = await signIn(2, 'phone-D', 'Cashier phone')
    const before = rowCount()
    await reissue(signedIn)
    assert.equal(rowCount(), before + 1)
    const row = lastRow()
    assert.equal(row.device_id, 'phone-D', 're-issued row carries the device id')
    assert.equal(row.device_name, 'Cashier phone', 're-issued row carries the device name')
  })

  await check('a call that loses the claim is answered 409 and mints nothing', async () => {
    const signedIn = await signIn(2, 'phone-D', 'Cashier phone')
    const won = await send(looseAuthRoute, 'POST', '/session-duration', signedIn, { ...APP_BODY, sessionDuration: '7d' })
    assert.equal(won.status, 200, won.text)
    const rows = rowCount()
    const lost = await send(looseAuthRoute, 'POST', '/session-duration', signedIn, { ...APP_BODY, sessionDuration: '7d' })
    assert.equal(lost.status, 409, lost.text)
    assert.equal(lost.body.code, 'session_duration_conflict')
    assert.equal(lost.minted, null, 'a refused call issues no cookie')
    assert.equal(rowCount(), rows, 'the losing call inserted nothing')
    assert.equal(await alive(won.minted), true)
    assert.equal(await alive(signedIn), false)
  })

  await check('the body cannot re-home a re-issue onto another device id or name', async () => {
    const signedIn = await signIn(2, 'phone-D', 'Cashier phone')
    await reissue(signedIn, { ...APP_BODY, deviceId: 'somewhere-else', deviceName: 'Front till' })
    const row = lastRow()
    assert.equal(row.device_id, 'phone-D')
    assert.equal(row.device_name, 'Cashier phone')
  })

  await check('Devices -> Revoke kills the sign-in and every re-issued session of it', async () => {
    addDevice(1, 2, 'phone-D', 'approved')
    const signedIn = await signIn(2, 'phone-D', 'Cashier phone')
    const child = await liveReissue(signedIn)
    const grandchild = await liveReissue(child)
    const second = await liveReissue(signedIn)
    const chainRoot = await signIn(2, 'phone-D', 'Cashier phone')
    const chained = await reissue(chainRoot, { sessionDuration: '7d' })
    assert.equal(await alive(chainRoot), false, 'the route revoked the session it re-issued from')
    const otherDevice = await signIn(2, 'tablet-E', 'Shop tablet')
    const otherDeviceChild = await liveReissue(otherDevice)
    const otherUser = await signIn(3, 'phone-D', 'Cashier phone')
    const admin = await signIn(1, 'owner-laptop', 'Owner laptop')
    for (const t of [signedIn, child, grandchild, second, chained]) assert.equal(await alive(t), true, 'live before the revoke')

    const res = await send(devicesRoute, 'POST', '/1/revoke', admin)
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.revokedSessions, 5, `the audit count names every live session of the device: ${res.text}`)
    for (const [label, t] of [['sign-in', signedIn], ['re-issue', child], ['re-issue of a re-issue', grandchild], ['second re-issue', second], ['re-issue minted through the route', chained]]) {
      assert.equal(await alive(t), false, `${label} is signed out by the device revoke`)
    }
    assert.equal(await alive(otherDevice), true, 'control: same account, another device, still signed in')
    assert.equal(await alive(otherDeviceChild), true, 'control: that device\'s own re-issue is untouched')
    assert.equal(await alive(otherUser), true, 'control: another account with the same device id is untouched')
    assert.equal(await alive(admin), true)
  })

  await check('Devices -> Reject kills the re-issued session too', async () => {
    addDevice(2, 2, 'phone-D', 'pending')
    const signedIn = await signIn(2, 'phone-D', 'Cashier phone')
    const child = await liveReissue(signedIn)
    const admin = await signIn(1, 'owner-laptop', 'Owner laptop')
    const res = await send(devicesRoute, 'POST', '/2/reject', admin)
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.revokedSessions, 2, res.text)
    assert.equal(await alive(signedIn), false)
    assert.equal(await alive(child), false, 'the re-issued session dies with its device')
  })

  await check('a session re-issued before this fix (device_id NULL) is revoked with its sign-in family', async () => {
    addDevice(3, 2, 'phone-D', 'approved')
    const signedIn = await signIn(2, 'phone-D', 'Cashier phone')
    const root = lastRow()
    const orphanChild = await liveReissue(signedIn)
    const orphanGrandchild = await liveReissue(orphanChild)
    // Rewrite both to the shape the old route stored: no device id or name.
    db.prepare('UPDATE user_sessions SET device_id = NULL, device_name = NULL WHERE limit_family_id = @root').run({ root: root.id })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_sessions WHERE limit_family_id = @root AND device_id IS NULL').get({ root: root.id }).n, 2)
    const otherFamily = await signIn(2, 'tablet-E', 'Shop tablet')
    const otherFamilyChild = await liveReissue(otherFamily)
    db.prepare("UPDATE user_sessions SET device_id = NULL WHERE device_id = 'tablet-E' AND limit_family_id IS NOT NULL").run({})
    const admin = await signIn(1, 'owner-laptop', 'Owner laptop')

    const res = await send(devicesRoute, 'POST', '/3/revoke', admin)
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.revokedSessions, 3, res.text)
    assert.equal(await alive(orphanChild), false, 'old NULL re-issue is revoked through its family')
    assert.equal(await alive(orphanGrandchild), false)
    assert.equal(await alive(otherFamilyChild), true, 'control: a NULL re-issue of ANOTHER device\'s sign-in stays')
    assert.equal(await alive(otherFamily), true)
  })

  if (failures) { console.error(`${failures} failing`); process.exit(1) }
  console.log('all ok')
})()
