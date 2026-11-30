// Owner 27 Oct 2026 (R13): a refused restore or reset attempt and every Google Drive connect or disconnect leave one
// audit row naming who, when and what -- never a token, a secret or a file's contents. Refusals reuse the existing
// step_up_refused / system row (entity_id = route, details = { route, reason }); Drive uses backup / drive_connect and
// backup / drive_disconnect. One INSERT per event, no extra read. The 403 answers are unchanged.
//
// Drives the REAL routes/backups.ts, routes/system.ts and routes/compat.ts against the migrated schema.
// Run: node scripts/test-refused-restore-drive-audit-pure.cjs

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`FAIL ${name}: ${String(error.message).split(/\r?\n/).filter(Boolean).slice(0, 4).join(' | ')}`)
  }
}

const raw = openDb(loadAll())
const db = {
  prepare(sql) {
    const stmt = raw.prepare(sql)
    return {
      get: async (p) => stmt.get(p),
      all: async (p) => stmt.all(p),
      run: async (p) => { const info = stmt.run(p); return { changes: info.meta?.changes ?? 0, lastInsertRowid: Number(info.meta?.last_row_id ?? 0) } },
    }
  },
  batch: (items) => raw.batch(items),
}

let sessionUser = null
const overrides = {
  '../lib/db': { getDb: () => db },
  './db': { getDb: () => db },
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', sessionUser); return next() } },
}
const cache = new Map()
function load(rel) {
  if (cache.has(rel)) return cache.get(rel).exports
  const sourcePath = path.join(__dirname, '..', 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText
  const mod = { exports: {} }
  cache.set(rel, mod)
  const localRequire = (request) => {
    if (Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request]
    if (!request.startsWith('.')) return require(request)
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
    return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
  }
  new Function('require', 'module', 'exports', output)(localRequire, mod, mod.exports)
  return mod.exports
}

const kv = new Map()
const d1 = {
  prepare(sql) {
    const stmt = raw.prepare(sql)
    return {
      bind: (...args) => ({
        first: async () => stmt.get(args) ?? null,
        all: async () => ({ results: stmt.all(args) }),
        run: async () => stmt.run(args),
      }),
    }
  },
  batch: (items) => raw.batch(items),
}
const env = {
  DB: d1,
  CACHE: { get: async (k) => (kv.has(k) ? kv.get(k) : null), put: async (k, v) => { kv.set(k, String(v)) }, delete: async (k) => { kv.delete(k) } },
  GOOGLE_DRIVE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
  GOOGLE_DRIVE_CLIENT_SECRET: 'client-secret-must-not-be-logged',
  AUTH_SESSION_SECRET: 'state-secret-for-tests-only-0123456789',
  APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
  BUSINESS_OS_ADMIN_URL: 'https://admin.example.test',
  BUSINESS_OS_API_URL: 'https://admin.example.test',
}

const USERS = {
  exportOnly: { id: 911, username: 'export-only', permissions: { backup: true, drive_credentials: true } },
  restoreNotAdmin: { id: 912, username: 'restore-not-admin', permissions: { backup: true, backup_restore: true } },
  adminNoRestore: { id: 913, username: 'admin-no-restore', role_code: 'admin', permissions: { backup: true } },
  admin: { id: 914, username: 'owner', role_code: 'admin', permissions: { all: true } },
  driveOnly: { id: 915, username: 'drive-only', permissions: { drive_credentials: true } },
}
for (const u of Object.values(USERS)) {
  raw.prepare(`INSERT INTO users (id, username, name, password, permissions, is_active) VALUES (@id, @username, @username, 'x', @permissions, 1)`)
    .run({ id: u.id, username: u.username, permissions: JSON.stringify(u.permissions) })
}
const session = (u) => ({ id: u.id, username: u.username, permissions: JSON.stringify(u.permissions), role_code: u.role_code || null, role_permissions: null })

async function call(app, method, pathname, body, user) {
  sessionUser = session(user)
  const init = { method, headers: { 'Content-Type': 'application/json' } }
  if (body !== undefined) init.body = JSON.stringify(body)
  const res = await app.request(pathname, init, env, { waitUntil() {}, passThroughOnException() {} })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch (_) {}
  return { status: res.status, body: json, text }
}
const auditRows = () => raw.prepare('SELECT user_id, user_name, action, entity, entity_id, details, created_at FROM audit_logs ORDER BY id').all()
const clearAudit = () => raw.prepare('DELETE FROM audit_logs').run()
const refusedRows = () => auditRows().filter((row) => row.action === 'step_up_refused')
const reasonOf = (row) => JSON.parse(row.details).reason

async function main() {
  const backups = load('routes/backups.ts').default
  const system = load('routes/system.ts').default
  const compat = load('routes/compat.ts').default

  await check('restore refused for a non-admin account: 403 unchanged, one audit row naming who, route and reason', async () => {
    clearAudit()
    const res = await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.exportOnly)
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'admin_required')
    assert.equal(res.body.error, 'Only an administrator can restore a database backup.')
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].action, 'step_up_refused')
    assert.equal(rows[0].entity, 'system')
    assert.equal(rows[0].entity_id, '/')
    assert.equal(rows[0].user_id, USERS.exportOnly.id)
    assert.equal(rows[0].user_name, 'export-only')
    assert.deepEqual(JSON.parse(rows[0].details), { route: '/', reason: 'restore_admin_required' })
    assert.ok(rows[0].created_at, 'the row carries its time')
  })

  await check('the restore route audits its own permission refusal too (an administrator always holds the permission, so it is source-locked)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'backups.ts'), 'utf8')
    const at = src.indexOf("} else if (type === 'import-folder')")
    const branch = src.slice(at, src.indexOf('} else {', at))
    const compact = branch.replace(/\s+/g, ' ')
    assert.ok(compact.includes("!hasPermission(user, 'backup_restore')) { await auditRefusedRestore(c, 'restore_permission_required') return c.json({ error: 'You do not have permission to perform this action' }, 403)"))
  })

  await check('forcing the maintenance hold off without the restore permission: 403 unchanged, one audit row', async () => {
    clearAudit()
    const res = await call(backups, 'POST', '/maintenance/clear', { force: true }, USERS.exportOnly)
    assert.equal(res.status, 403)
    assert.deepEqual(res.body, { error: 'You do not have permission to perform this action' })
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entity_id, '/maintenance/clear')
    assert.equal(reasonOf(rows[0]), 'restore_permission_required')
  })

  await check('a restore that passes both gates is unchanged: no refused-attempt row from these gates', async () => {
    clearAudit()
    const res = await call(backups, 'POST', '/', { type: 'import-folder', sourceDir: 'backups/cloudflare/x.json' }, USERS.admin)
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'restore_builtin_admin_only', 'the built-in admin step-up answers exactly as before')
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(reasonOf(rows[0]), 'restore_builtin_admin_only')
    const noHold = await call(backups, 'POST', '/maintenance/clear', {}, USERS.restoreNotAdmin)
    assert.equal(noHold.status, 200)
    assert.deepEqual(noHold.body, { cleared: true, wasSet: false })
    assert.equal(auditRows().length, 1, 'a permitted caller adds no refusal row')
  })

  await check('reset refused without the restore permission: reset-data, reset-section and factory-reset each leave one row, answers unchanged', async () => {
    for (const route of ['/reset-data', '/reset-section', '/factory-reset']) {
      clearAudit()
      const res = await call(system, 'POST', route, { mode: 'sales' }, USERS.exportOnly)
      assert.equal(res.status, 403, route)
      assert.deepEqual(res.body, { error: 'You do not have permission to perform this action' }, route)
      const rows = auditRows()
      assert.equal(rows.length, 1, route)
      assert.equal(rows[0].action, 'step_up_refused')
      assert.equal(rows[0].entity_id, route)
      assert.equal(reasonOf(rows[0]), 'restore_permission_required')
      assert.equal(rows[0].user_id, USERS.exportOnly.id)
      assert.equal(rows[0].user_name, 'export-only')
    }
  })

  await check('a permitted reset caller is not recorded as refused by the permission gate', async () => {
    clearAudit()
    const res = await call(system, 'POST', '/reset-data', { mode: 'sales' }, USERS.restoreNotAdmin)
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'reset_builtin_admin_only')
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(reasonOf(rows[0]), 'reset_builtin_admin_only')
  })

  await check('disconnecting Drive writes exactly one backup / drive_disconnect row with the actor and no secret', async () => {
    raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('drive_sync_refresh_token', 'refresh-secret-value')").run()
    clearAudit()
    const res = await call(compat, 'POST', '/system/drive-sync/disconnect', {}, USERS.driveOnly)
    assert.equal(res.status, 200)
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].action, 'drive_disconnect')
    assert.equal(rows[0].entity, 'backup')
    assert.equal(rows[0].entity_id, 'google-drive')
    assert.equal(rows[0].user_id, USERS.driveOnly.id)
    assert.equal(rows[0].user_name, 'drive-only')
    assert.ok(!/refresh-secret-value|client-secret/.test(JSON.stringify(rows[0])), 'no token or secret in the row')
  })

  await check('forget-credentials is a Drive disconnect and leaves one row naming the route', async () => {
    clearAudit()
    const res = await call(compat, 'POST', '/system/drive-sync/forget-credentials', {}, USERS.driveOnly)
    assert.equal(res.status, 200)
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].action, 'drive_disconnect')
    assert.equal(JSON.parse(rows[0].details).via, 'forget-credentials')
  })

  await check('a refused Drive disconnect (no drive_credentials grant) writes no disconnect row', async () => {
    clearAudit()
    const res = await call(compat, 'POST', '/system/drive-sync/disconnect', {}, USERS.restoreNotAdmin)
    assert.equal(res.status, 403)
    assert.equal(auditRows().filter((row) => row.action === 'drive_disconnect').length, 0)
  })

  await check('connecting Drive writes exactly one backup / drive_connect row naming the authoriser, never a token', async () => {
    const started = await call(compat, 'POST', '/system/drive-sync/oauth/start', { returnOrigin: 'https://admin.example.test', returnPath: '/' }, USERS.admin)
    assert.equal(started.status, 200)
    const state = new URL(started.body.url).searchParams.get('state')
    assert.ok(state)
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
      if (String(url).includes('openidconnect')) return new Response(JSON.stringify({ email: 'owner@example.test' }), { status: 200 })
      return new Response(JSON.stringify({ refresh_token: 'refresh-token-secret', access_token: 'access-token-secret', expires_in: 3600 }), { status: 200 })
    }
    try {
      clearAudit()
      sessionUser = null
      const res = await compat.request(`/system/drive-sync/oauth/callback?code=auth-code&state=${encodeURIComponent(state)}`, { method: 'GET' }, env, { waitUntil() {}, passThroughOnException() {} })
      assert.equal(res.status, 200)
    } finally {
      globalThis.fetch = realFetch
    }
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].action, 'drive_connect')
    assert.equal(rows[0].entity, 'backup')
    assert.equal(rows[0].entity_id, 'google-drive')
    assert.equal(rows[0].user_id, USERS.admin.id)
    assert.ok(!/refresh-token-secret|access-token-secret|auth-code|client-secret/.test(JSON.stringify(rows[0])), 'no token, code or secret in the row')
  })

  await check('a failed Drive connect writes no connect row', async () => {
    const started = await call(compat, 'POST', '/system/drive-sync/oauth/start', { returnOrigin: 'https://admin.example.test', returnPath: '/' }, USERS.admin)
    const state = new URL(started.body.url).searchParams.get('state')
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
    try {
      clearAudit()
      const res = await compat.request(`/system/drive-sync/oauth/callback?code=bad&state=${encodeURIComponent(state)}`, { method: 'GET' }, env, { waitUntil() {}, passThroughOnException() {} })
      assert.equal(res.status, 400)
    } finally {
      globalThis.fetch = realFetch
    }
    assert.equal(auditRows().length, 0)
  })

  if (failures.length) throw new Error(`${failures.length} check(s) failed`)
  console.log(`test-refused-restore-drive-audit-pure.cjs: ${passed} checks passed`)
}

main().catch((error) => {
  console.error('test-refused-restore-drive-audit-pure.cjs FAILED')
  console.error(error)
  process.exitCode = 1
})
