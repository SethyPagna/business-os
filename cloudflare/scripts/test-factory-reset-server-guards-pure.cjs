// FX-sec item 1 (security hunt H-sec): POST /api/system/factory-reset wiped
// every table, user and uploaded file for any account holding
// 'backup_restore', with NO body at all. The typed "FACTORY RESET" phrase
// lived only in the browser (ResetData.tsx), the route never asked for the
// caller's password, took no backup first (unlike every reset-data mode),
// and answered with the reseeded admin password in its JSON.
//
// Drives the REAL routes/system.ts POST /factory-reset over in-memory SQLite
// with the REAL lib/permissions.ts, and pins that the wipe runs only when ALL
// of these hold, in this order, and that each refusal changes nothing:
//   - administrator control (isAdminControlUser), not merely backup_restore;
//   - body.confirm === 'FACTORY RESET' (exact, case-sensitive);
//   - the caller's current password (lib/currentPasswordGuard.ts);
//   - a seed admin password is configured (otherwise the wipe would leave
//     nobody able to sign in);
//   - a full backup completed first.
// And the response never carries the seed password.
//
// Run: node scripts/test-factory-reset-server-guards-pure.cjs

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')

function loadReal(relPath, overrides = {}) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  })
  const originalLoad = Module._load
  // Kept installed for the module's lifetime: the route loads some helpers
  // lazily with await import(), which transpiles to a deferred require().
  const patched = function patchedLoad(request, parent, isMain) {
    if (request === '../lib/productStockGuard') return require('./harness/product_stock_guard.cjs')
    if (Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  const mod = { exports: {} }
  const localRequire = require('./harness/product_stock_guard.cjs').withProductStockGuard((request) => patched.call(Module, request, module, false))
  new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
    mod.exports, localRequire, mod, sourcePath, path.dirname(sourcePath),
  )
  return mod.exports
}

const SCHEMA = `
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password TEXT, deleted_at TEXT, role_id INTEGER, is_active INTEGER DEFAULT 1, permissions TEXT);
  CREATE TABLE roles(id INTEGER PRIMARY KEY,code TEXT,is_system INTEGER,permissions TEXT);
  CREATE TABLE sales (id INTEGER PRIMARY KEY, total REAL);
  CREATE TABLE shift_sessions (id INTEGER PRIMARY KEY, closed_at TEXT, cancelled_at TEXT);
  CREATE TABLE system_flags (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  INSERT INTO system_flags(key,value) VALUES('stock_schema_epoch','legacy-separate-pool-v1');
  CREATE TABLE import_job_rows (id INTEGER PRIMARY KEY);
  CREATE TABLE import_job_source_rows (id INTEGER PRIMARY KEY);
`

let db
let log
let backupFails
let backupState
let seedPassword
let cache
let actor
let passwordLimited

const SEED_SECRET = 'seed-secret-Zq81'
const ADMIN = { id: 1, username: 'front-desk', role_code: 'admin', permissions: '{}', role_permissions: '{}' }
// Holds backup_restore (the old gate) but is not an administrator.
const RESTORER = { id: 2, username: 'restorer', role_code: 'manager', permissions: JSON.stringify({ backup: true, backup_restore: true }), role_permissions: '{}' }
// Named "admin" with no admin role and no `all` grant (item 2's reserved name).
const NAMED_ADMIN = { id: 3, username: 'admin', role_code: 'employee', permissions: JSON.stringify({ backup_restore: true }), role_permissions: '{}' }

const permissions = loadReal('lib/permissions.ts')

const { withStepUp } = require('./harness/step_up_lib.cjs')
const app = withStepUp(loadReal, 'routes/system.ts', {
  hono: require('hono'),
  '../lib/planTier': loadReal('lib/planTier.ts'),
  '../lib/actorSnapshot': { actorSnapshot: (u) => u?.username || null },
  '../lib/db': { getDb: () => db },
  '../lib/auth': { closeLiveConnections: async () => {}, requireAuth: async (c, next) => { c.set('user', actor); return next() } },
  '../lib/contactDeleteGuard': loadReal('lib/contactDeleteGuard.ts'),
  '../lib/audit': { audit: async (...args) => { log.push(`audit:${args[3]}`) }, auditRefusalOnce: async () => { log.push('audit:step_up_refused') } },
  '../lib/permissions': permissions,
  '../lib/dataIntegrity': { runDataIntegrityCheck: async () => ({}) },
  '../lib/errorReporting': { reportError: async () => false },
  '../lib/rateLimit': { checkRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }), getClientIp: () => '127.0.0.1' },
  '../lib/r2': {
    listObjects: async (_bucket, prefix) => { log.push(`r2-list:${prefix}`); return [] },
    deleteObject: async () => {},
    deleteObjectsBulk: async (_bucket, keys) => ({ deleted: keys.length, errors: [] }),
  },
  '../lib/importRetention': { cleanOrphanImportStaging: async () => ({}) },
  // Thumbnails derived from uploads/: the pure key helper only (the wipe itself is by prefix).
  '../lib/imageVariantStore': { variantKeysForUploadKeys: () => [] },
  '../lib/productProposals': { removeProposals: async () => {} },
  '../lib/uploadReferences': {},
  '../lib/media': { sanitizeMediaList: (v) => v },
  '../lib/coreDataInvariants': {
    FACTORY_RESET_TABLES: ['sales'],
    PRODUCTS_RESET_TABLES: [], SALES_RESET_TABLES: ['sales'], FULL_RESET_EXTRA_TABLES: [], RESET_LOCKED_SALE_TABLES: [], RESET_LOCKED_TABLES: [],
    presentResetTables: async (_db, tables) => tables,
    dropAllCustomTables: async () => { log.push('drop-custom'); return [] },
    ensureCoreDataInvariants: async () => { log.push('reseed'); return { adminUserCreated: true, adminPassword: seedPassword } },
    resolveSeedAdminPassword: () => seedPassword,
  },
  '../lib/backup': {
    BACKUP_TABLES: ['sales', 'products', 'customers'], WRITTEN_BY_THE_APP: [], readBackBackup: async () => null,
    createBackupForReset: async () => { log.push('backup'); if (backupFails) throw new Error('simulated backup failure'); return backupState },
    createSectionBackup: async () => { log.push('section-backup'); return { name: 's' } },
  },
  '../lib/currentPasswordGuard': {
    CURRENT_PASSWORD_RATE_LIMITED_ERROR: 'Too many wrong current-password attempts. Please try again later.',
    verifyCurrentPassword: async (_c, who, plain, hash) => {
      log.push(`verify:${who.actorId}->${who.targetId}`)
      if (passwordLimited) return { ok: false, rateLimited: true, retryAfterSeconds: 60 }
      return hash === `hash:${plain}` ? { ok: true } : { ok: false, rateLimited: false }
    },
  },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {}, bumpVersions: async () => {} },
}).default

const ctx = { waitUntil(p) { p?.catch?.(() => {}) }, passThroughOnException() {} }

function reset() {
  db = openDb([SCHEMA])
  db.prepare("INSERT INTO roles VALUES(1,'admin',1,'{}'),(2,'manager',0,'{}')").run()
  for (const [user, password] of [[ADMIN, 'owner-pw'], [RESTORER, 'restorer-pw'], [NAMED_ADMIN, 'named-pw']]) {
    db.prepare('INSERT INTO users(id, username, password, role_id, permissions) VALUES (@id, @username, @password, @role, @permissions)')
      .run({ id: user.id, username: user.username, password: `hash:${password}`, role: user === ADMIN ? 1 : 2, permissions: user.permissions })
  }
  db.prepare(`INSERT INTO sales(id, total) VALUES (1, 10), (2, 20)`).run()
  log = []
  backupFails = false
  backupState = { ready: true, copied: 0, total: 0 }
  seedPassword = SEED_SECRET
  passwordLimited = false
  cache = new Map()
  actor = ADMIN
}

const env = () => ({
  DB: db,
  ASSETS: {},
  CACHE: { get: async (k) => cache.get(k) ?? null, put: async (k, v) => { cache.set(k, v) } },
})

async function post(body) {
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' } }
  if (body !== undefined) init.body = JSON.stringify(body)
  const res = await app.request('/factory-reset', init, env(), ctx)
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* keep raw */ }
  return { status: res.status, json, text }
}

const salesLeft = () => db.prepare('SELECT COUNT(*) AS n FROM sales').get().n
const wiped = () => log.includes('drop-custom') || log.includes('reseed') || salesLeft() !== 2
const GOOD = { acknowledged:true, confirm: 'FACTORY RESET', currentPassword: 'owner-pw' }

let failures = 0
async function check(name, fn) {
  try { reset(); await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

;(async () => {
  await check('backup_restore without administrator control is refused and nothing is touched', async () => {
    actor = RESTORER
    const res = await post({ acknowledged:true, confirm: 'FACTORY RESET', currentPassword: 'restorer-pw' })
    assert.equal(res.status, 403, res.text)
    assert.equal(res.json?.code, 'factory_reset_admin_only')
    assert.equal(res.json?.error, 'Only an administrator can run a factory reset.')
    assert.ok(log.includes('audit:step_up_refused'), 'the refusal is recorded')
    assert.equal(wiped(), false, 'no wipe')
    assert.equal(log.includes('backup'), false, 'no backup either')
  })

  await check('a user merely NAMED admin (no admin role, no all grant) is not an administrator here', async () => {
    actor = NAMED_ADMIN
    const res = await post({ acknowledged:true, confirm: 'FACTORY RESET', currentPassword: 'named-pw' })
    assert.equal(res.status, 403, res.text)
    assert.equal(res.json?.code, 'factory_reset_admin_only')
    assert.equal(wiped(), false)
  })

  await check('an account switched off or deleted after sign-in is refused at the password step', async () => {
    for (const change of ["UPDATE users SET is_active=0 WHERE id=1", "UPDATE users SET deleted_at='2026-12-27' WHERE id=1"]) {
      reset()
      db.prepare(change).run()
      const res = await post(GOOD)
      assert.equal(res.status, 403, res.text)
      assert.equal(res.json?.error, 'Please sign in again to continue.')
      assert.equal(log.some((entry) => entry.startsWith('verify:')), false, 'its password is not even checked')
      assert.equal(log.includes('backup'), false)
      assert.equal(wiped(), false)
    }
  })

  await check('an administrator with NO body is refused (the phrase is enforced server-side)', async () => {
    const res = await post(undefined)
    assert.equal(res.status, 400, res.text)
    assert.equal(res.json?.code, 'factory_reset_confirm_required')
    assert.equal(wiped(), false)
    assert.equal(log.includes('backup'), false)
  })

  await check('a wrong or near-miss phrase is refused', async () => {
    for (const confirm of ['factory reset', 'FACTORY  RESET', ' FACTORY RESET', 'FACTORY RESET ', true, 1, null]) {
      reset()
      const res = await post({ confirm, currentPassword: 'owner-pw' })
      assert.equal(res.status, 400, `${JSON.stringify(confirm)} -> ${res.text}`)
      assert.equal(res.json?.code, 'factory_reset_confirm_required')
      assert.equal(wiped(), false, JSON.stringify(confirm))
    }
  })

  await check('the phrase without the current password is refused', async () => {
    const res = await post({ acknowledged:true, confirm: 'FACTORY RESET' })
    assert.equal(res.status, 400, res.text)
    assert.equal(res.json?.code, 'current_password_required')
    assert.equal(wiped(), false)
  })

  await check('a wrong current password is refused with 400 (never 401) and nothing is touched', async () => {
    const res = await post({ acknowledged:true, confirm: 'FACTORY RESET', currentPassword: 'guess' })
    assert.equal(res.status, 400, res.text)
    assert.equal(res.json?.code, 'incorrect_password')
    assert.ok(log.includes('verify:1->1'), 'the check runs through the shared current-password guard, on the caller')
    assert.equal(wiped(), false)
    assert.equal(log.includes('backup'), false)
  })

  await check('a rate-limited password check answers 429 and nothing is touched', async () => {
    passwordLimited = true
    const res = await post(GOOD)
    assert.equal(res.status, 429, res.text)
    assert.equal(wiped(), false)
  })

  await check('with no seed admin password configured the wipe is refused (it would lock everyone out)', async () => {
    seedPassword = null
    const res = await post(GOOD)
    assert.equal(res.status, 409, res.text)
    assert.equal(res.json?.code, 'factory_reset_seed_unavailable')
    assert.equal(wiped(), false)
    assert.equal(log.includes('backup'), false)
  })

  await check('a failed backup aborts before any delete', async () => {
    backupFails = true
    const res = await post(GOOD)
    assert.equal(res.status, 500, res.text)
    assert.match(String(res.json?.error || ''), /backup/i)
    assert.equal(wiped(), false)
  })

  await check('a backup still copying pictures refuses with the count, changes nothing and does not use up the attempts', async () => {
    backupState = { ready: false, copied: 20, total: 25 }
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await post(GOOD)
      assert.equal(res.status, 409, res.text)
      assert.equal(res.json?.code, 'reset_backup_not_ready')
      assert.deepEqual([res.json.copied, res.json.total], [20, 25])
      assert.equal(wiped(), false)
      assert.equal(log.some((entry) => entry.startsWith('r2-list:')), false)
    }
    backupState = { ready: true, copied: 25, total: 25 }
    const done = await post(GOOD)
    assert.equal(done.status, 200, done.text)
    assert.equal(salesLeft(), 0)
  })

  await check('all four conditions met: backup first, then the wipe; no password in the response', async () => {
    const res = await post(GOOD)
    assert.equal(res.status, 200, res.text)
    assert.equal(res.json?.success, true)
    assert.equal(salesLeft(), 0, 'the wipe ran')
    const backupAt = log.indexOf('backup')
    assert.ok(backupAt > -1, 'a full backup was taken')
    assert.ok(backupAt < log.indexOf('drop-custom'), `backup precedes the first destructive step: ${log.join(',')}`)
    assert.ok(backupAt < log.indexOf('reseed'))
    assert.equal(res.text.includes(SEED_SECRET), false, 'the seed admin password never leaves the Worker')
    assert.equal(res.json?.admin?.password ?? null, null)
  })

  await check('the R2 wipe covers variants/ (thumbnails of the wiped uploads/ must not stay reachable)', async () => {
    const res = await post(GOOD)
    assert.equal(res.status, 200, res.text)
    const listed = log.filter((entry) => entry.startsWith('r2-list:'))
    assert.deepEqual(listed, ['r2-list:uploads/', 'r2-list:variants/', 'r2-list:imports/'])
  })

  if (failures) { console.error(`${failures} failing`); process.exit(1) }
  console.log('all ok')
})()
