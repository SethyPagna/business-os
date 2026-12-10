'use strict'
// Both ways the Worker creates an account keep giving it the organisation and its group, so no account made after migration 0336 is born without one:
//   - POST /api/users by an administrator (routes/users.ts resolveDefaultOrg), also when that administrator is itself an old account with no organisation;
//   - the core-data seed of the first admin (lib/coreDataInvariants.ts).
// Drives the REAL routes/users.ts and lib/coreDataInvariants.ts over in-memory SQLite built from the real migration chain.
//
// Run: node scripts/test-account-organization-creators-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const Module = require('node:module')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')

const SRC = path.join(__dirname, '..', 'src')
function loadReal(relPath, overrides = {}) {
  const sourcePath = path.join(SRC, relPath)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: sourcePath,
  })
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request in overrides) return overrides[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    const module = { exports: {} }
    new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(module.exports, withProductStockGuard(require), module, sourcePath, path.dirname(sourcePath))
    return module.exports
  } finally { Module._load = originalLoad }
}
const noop = async () => {}
const ctx = { waitUntil(p) { p?.catch?.(() => {}) }, passThroughOnException() {} }
const permissions = loadReal('lib/permissions.ts')

let db
function sessionUser(id) {
  const row = db.prepare(`SELECT u.id, u.username, u.name, u.organization_id, u.role_id, u.permissions, u.is_active, r.code AS role_code, r.permissions AS role_permissions, r.name AS role_name
    FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = @id AND u.is_active = 1 AND u.deleted_at IS NULL`).get({ id })
  return row ? { ...row } : null
}
const app = loadReal('routes/users.ts', {
  '../lib/roleDefaults': loadReal('lib/roleDefaults.ts'),
  '../lib/imageAudit': { enqueueImageNormalization: noop },
  '../lib/db': { getDb: (env) => env.DB },
  '../lib/userIdentity': { buildUserRenameStatements: () => [] },
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', sessionUser(Number(c.req.header('x-actor')))); return next() }, revokeUserSessions: noop },
  '../lib/audit': { requestDeviceColumnSql: () => 'NULL', requestDevicePatch: () => ({}), audit: noop },
  '../lib/permissions': permissions,
  '../lib/adminControlGuard': loadReal('lib/adminControlGuard.ts', { './permissions': permissions }),
  '../lib/conflictControl': loadReal('lib/conflictControl.ts'),
  '../durable-objects/broadcastHub': { broadcast: noop },
  '../lib/cache': { bumpVersion: noop },
  '../lib/fileAssets': { getMediaType: () => 'image', buildUniqueStoredName: (n) => n, sanitizeOriginalFileName: (n) => n },
  '../lib/uploadSecurity': { validateUploadedBuffer: () => {} },
  '../lib/rateLimit': { checkRateLimit: async () => ({ allowed: true }), getClientIp: () => '127.0.0.1' },
  '../lib/currentPasswordGuard': { CURRENT_PASSWORD_RATE_LIMITED_ERROR: 'x', verifyCurrentPassword: async () => ({ ok: true }) },
  '../lib/passwordPolicy': loadReal('lib/passwordPolicy.ts'),
  '../lib/passwordHash': loadReal('lib/passwordHash.ts'),
  '../lib/googleOauth': { isGoogleLinkReady: () => false },
  '../index': {},
  '../lib/actorSnapshot': { actorSnapshot: (u) => u?.username || null },
}).default

function wrapDb(raw) {
  return { prepare(sql) { const statement = raw.prepare(sql); return {
    get: async (params) => statement.get(params), all: async (params) => statement.all(params) || [],
    run: async (params) => { const result = statement.run(params); return { changes: Number(result.meta?.changes || 0), lastInsertRowid: Number(result.meta?.last_row_id || 0) } },
  } } }
}

const ADMIN_OLD = 900010
function worldWithOldAdmin(through) {
  db = openDb(loadAll(through ? { through } : undefined))
  db.prepare("INSERT INTO roles(id,name,code,permissions,is_system) VALUES (900003,'Administrator','admin','{\"all\":true}',1),(900001,'Counter','employee','{}',0)").run()
  db.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,organization_group_id) VALUES (@id,'old-admin','Old Admin','x',900003,'{}',1,NULL,NULL)").run({ id: ADMIN_OLD })
}
async function createAccount(name) {
  const res = await app.request('/users', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-actor': String(ADMIN_OLD) },
    body: JSON.stringify({ username: name, name, password: 'Correct-Horse-4-Battery-Staple', role_id: 900001 }) }, { DB: wrapDb(db) }, ctx)
  const body = await res.json()
  assert.equal(res.status, 200, JSON.stringify(body))
  return { ...db.prepare('SELECT organization_id AS org, organization_group_id AS grp FROM users WHERE id = @id').get({ id: body.id }) }
}

let passed = 0
async function check(name, run) { await run(); passed++; console.log(`PASS ${name}`) }

;(async () => {
  await check('an administrator who has no organisation yet (before the migration) still creates accounts that have the organisation and its default group', async () => {
    worldWithOldAdmin(335)
    assert.equal(db.prepare('SELECT organization_id AS o FROM users WHERE id = @id').get({ id: ADMIN_OLD }).o, null)
    assert.deepEqual(await createAccount('made-before'), { org: 1, grp: 1 })
  })

  await check('after the migration the same route copies the creator\'s own organisation and group', async () => {
    worldWithOldAdmin()
    assert.deepEqual(await createAccount('made-after'), { org: 1, grp: 1 }, 'the migration ran before this admin existed, so it is still blind, and the creator rule still gives the new account both')
    db.prepare('UPDATE users SET organization_id = 1, organization_group_id = 1 WHERE id = @id').run({ id: ADMIN_OLD })
    assert.deepEqual(await createAccount('made-from-an-organised-admin'), { org: 1, grp: 1 })
  })

  await check('the core-data seed gives the first admin an organisation and a group', async () => {
    const raw = openDb(loadAll())
    raw.exec('DELETE FROM users')
    let stampedBuild = true
    Object.defineProperty(globalThis, '__WORKER_BUILD_REVISION__', { configurable: true, get: () => (stampedBuild ? 'abc1234' : undefined) })
    const core = loadReal('lib/coreDataInvariants.ts', {
      './customTableName': loadReal('lib/customTableName.ts'),
      './db': { getDb: () => wrapDb(raw) },
      './sqlBinding': loadReal('lib/sqlBinding.ts'),
      '../index': {},
      './passwordHash': { hashPassword: async () => 'hash' },
      './passwordPolicy': loadReal('lib/passwordPolicy.ts'),
      './roleDefaults': loadReal('lib/roleDefaults.ts'),
    })
    const result = await core.ensureCoreDataInvariants({ BUSINESS_OS_ORGANIZATION_NAME: 'Test OS', BUSINESS_OS_ORGANIZATION_SLUG: 'test-os', BUSINESS_OS_ADMIN_PASSWORD: 'Configured-Secret-1' })
    assert.equal(result.adminUserCreated, true)
    const admin = { ...raw.prepare("SELECT organization_id AS org, organization_group_id AS grp FROM users WHERE username = 'admin'").get({}) }
    assert.equal(typeof admin.org, 'number')
    assert.equal(typeof admin.grp, 'number')
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM organization_groups g WHERE g.id = @grp AND g.organization_id = @org').get(admin).n, 1, 'the group belongs to the organisation')
    stampedBuild = false
  })

  console.log(`${passed} groups passed`)
})().catch(error => { console.error(error); process.exit(1) })
