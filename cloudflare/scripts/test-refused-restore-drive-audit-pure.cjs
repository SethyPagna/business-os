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
const { Hono } = require('hono')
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
const dbCalls = []
let lastRunParams = null
const db = {
  prepare(sql) {
    dbCalls.push(sql)
    const stmt = raw.prepare(sql)
    return {
      get: async (p) => stmt.get(p),
      all: async (p) => stmt.all(p),
      run: async (p) => { lastRunParams = p; const info = stmt.run(p); return { changes: info.meta?.changes ?? 0, lastInsertRowid: Number(info.meta?.last_row_id ?? 0) } },
    }
  },
  batch: (items) => raw.batch(items),
}

let sessionUser = null
const overrides = {
  '../lib/db': { getDb: () => db },
  './db': { getDb: () => db },
  '../lib/auth': { closeLiveConnections: async () => {}, requireAuth: async (c, next) => { c.set('user', sessionUser); return next() } },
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
  noBackup: { id: 916, username: 'no-backup', permissions: { sales: true } },
  noBackupToo: { id: 917, username: 'no-backup-too', permissions: { sales: true } },
  policy: { id: 918, username: 'policy', permissions: { sales_policy: true } },
  policyToo: { id: 919, username: 'policy-too', permissions: { sales_policy: true } },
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
    assert.equal(rows[0].entity_id, '/api/backups')
    assert.equal(rows[0].user_id, USERS.exportOnly.id)
    assert.equal(rows[0].user_name, 'export-only')
    assert.deepEqual(JSON.parse(rows[0].details), { route: '/api/backups', reason: 'restore_admin_required' })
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
    assert.equal(rows[0].entity_id, '/api/backups/maintenance/clear')
    assert.equal(reasonOf(rows[0]), 'restore_permission_required')
  })

  await check('a restore that passes both gates is unchanged: no refused-attempt row from these gates', async () => {
    clearAudit()
    const res = await call(backups, 'POST', '/', { type: 'import-folder', sourceDir: 'backups/cloudflare/x.json' }, USERS.admin)
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'current_password_required', 'an administrator under any name is asked for the password only')
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(reasonOf(rows[0]), 'current_password_required')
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
    const res = await call(system, 'POST', '/reset-data', { mode: 'sales', confirm: 'RESET SALES', acknowledged: true }, USERS.restoreNotAdmin)
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'current_password_required')
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(reasonOf(rows[0]), 'current_password_required')
  })

  await check('after PUT /users/:id renames the account "admin", the same account passes the restore gates', async () => {
    raw.prepare("INSERT OR IGNORE INTO roles (id, name, code, permissions, is_system) VALUES (990, 'Owners', 'admin', '{\"all\":true}', 1)").run()
    raw.prepare("INSERT INTO users (id, username, name, password, permissions, role_id, is_active) VALUES (930, 'admin', 'Seeded', @hash, '{}', 990, 1)")
      .run({ hash: require('bcryptjs').hashSync('own-password', 4) })
    const seeded = { id: 930, username: 'admin', role_code: 'admin', permissions: {} }
    const users = load('routes/users.ts').default
    const renamed = await call(users, 'PUT', '/users/930', { username: 'chief', name: 'Chief', role_id: 990, __rename_cascade: 'record_only' }, seeded)
    assert.equal(renamed.status, 200, renamed.text)
    assert.equal(raw.prepare('SELECT username FROM users WHERE id = 930').get({}).username, 'chief')
    clearAudit()
    const res = await call(backups, 'POST', '/', { type: 'import-folder', sourceDir: 'backups/cloudflare/x.json', currentPassword: 'own-password' }, { ...seeded, username: 'chief' })
    assert.notEqual(res.status, 403, res.text)
    assert.equal(refusedRows().length, 0, 'no gate refused it')
  })

  await check('a factory reset by a holder of the permission who is not an administrator leaves one row naming the reason', async () => {
    clearAudit()
    const res = await call(system, 'POST', '/factory-reset', {}, USERS.restoreNotAdmin)
    assert.equal(res.status, 403)
    assert.equal(res.body.code, 'factory_reset_admin_only')
    const rows = auditRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entity_id, '/factory-reset')
    assert.equal(reasonOf(rows[0]), 'factory_reset_admin_only')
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

  await check('the Drive copy an administrator chose goes into the job and the history; anything that is no file id is refused', async () => {
    const queue = env.BACKUP_QUEUE
    env.BACKUP_QUEUE = { send: async () => {} }
    try {
      for (const fileId of ["x' or name contains 'a", '../backups', 'a'.repeat(201)]) {
        clearAudit()
        const refused = await call(compat, 'POST', '/system/drive-sync/restore-stage/jobs', { fileId }, USERS.admin)
        assert.deepEqual([refused.status, refused.body.code, auditRows().length], [400, 'drive_copy_invalid', 0])
      }
      const res = await call(compat, 'POST', '/system/drive-sync/restore-stage/jobs', { fileId: ' 1AbC_d-9 ' }, USERS.admin)
      assert.equal(res.status, 202)
      assert.equal(res.body.item.drive_file_id, '1AbC_d-9')
      const rows = auditRows()
      assert.equal(rows.length, 1)
      assert.equal(JSON.parse(rows[0].details).drive_file_id, '1AbC_d-9')
    } finally { env.BACKUP_QUEUE = queue }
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

  const ageAuditRows = (minutes) => raw.prepare(`UPDATE audit_logs SET created_at = datetime('now', '-${minutes} minutes')`).run()
  const REFUSAL_PATHS = [
    ['backups restore', backups, '/', { type: 'import-folder' }],
    ['backups maintenance clear', backups, '/maintenance/clear', { force: true }],
    ['system reset-data', system, '/reset-data', { mode: 'sales' }],
    ['Drive restore-stage', compat, '/system/drive-sync/restore-stage/jobs', {}],
  ]

  await check('F1: an account with no backup permission is refused 403 as before, and its restore and maintenance-clear attempts leave one row each', async () => {
    clearAudit()
    const restore = await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    assert.equal(restore.status, 403)
    assert.deepEqual(restore.body, { error: 'You do not have permission to perform this action' })
    const clear = await call(backups, 'POST', '/maintenance/clear', { force: true }, USERS.noBackup)
    assert.equal(clear.status, 403)
    assert.deepEqual(clear.body, { error: 'You do not have permission to perform this action' })
    const rows = refusedRows()
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((row) => row.entity_id).sort(), ['/api/backups', '/api/backups/maintenance/clear'])
    for (const row of rows) {
      assert.equal(row.user_id, USERS.noBackup.id)
      assert.equal(row.user_name, 'no-backup')
      assert.equal(row.entity, 'system')
      assert.equal(reasonOf(row), 'restore_permission_required')
    }
  })

  await check('F1: only the restore and reset routes record it; an export attempt, a list and a bad type from the same account write nothing', async () => {
    clearAudit()
    for (const body of [{ type: 'export-folder' }, { type: 'export-cloudflare' }, {}, { type: 'nonsense' }]) {
      assert.equal((await call(backups, 'POST', '/', body, USERS.noBackup)).status, 403)
    }
    assert.equal((await call(backups, 'GET', '/', undefined, USERS.noBackup)).status, 403)
    assert.equal((await call(backups, 'GET', '/maintenance', undefined, USERS.noBackup)).status, 403)
    assert.equal((await call(backups, 'POST', '/', undefined, USERS.noBackup)).status, 403)
    assert.equal(auditRows().length, 0)
  })

  await check('F2: 20 refused attempts in a row by one account on one route leave one row, and every answer is still the same 403', async () => {
    for (const [label, app, route, body] of REFUSAL_PATHS) {
      clearAudit()
      const answers = new Set()
      for (let i = 0; i < 20; i += 1) {
        const res = await call(app, 'POST', route, body, label === 'Drive restore-stage' ? USERS.exportOnly : USERS.noBackup)
        assert.equal(res.status, 403, label)
        answers.add(res.text)
      }
      assert.equal(answers.size, 1, `${label}: the answer does not change between the first and the twentieth`)
      assert.equal(refusedRows().length, 1, `${label}: 20 refusals, one row`)
    }
  })

  await check('F2: a different route or a different account has its own row inside the same window', async () => {
    clearAudit()
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    await call(backups, 'POST', '/maintenance/clear', { force: true }, USERS.noBackup)
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackupToo)
    await call(system, 'POST', '/reset-data', { mode: 'sales' }, USERS.noBackup)
    await call(system, 'POST', '/reset-section', { mode: 'sales' }, USERS.noBackup)
    await call(system, 'POST', '/reset-section', { mode: 'sales' }, USERS.noBackup)
    const keys = refusedRows().map((row) => `${row.user_id}${row.entity_id}`).sort()
    assert.deepEqual(keys, [`${USERS.noBackup.id}/api/backups`, `${USERS.noBackup.id}/api/backups/maintenance/clear`, `${USERS.noBackup.id}/reset-data`, `${USERS.noBackup.id}/reset-section`, `${USERS.noBackupToo.id}/api/backups`].sort())
  })

  await check('F2: the window is 10 minutes: still one row at 9 minutes, a new row after 11', async () => {
    clearAudit()
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    ageAuditRows(9)
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    assert.equal(refusedRows().length, 1, 'inside the window')
    ageAuditRows(11)
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    assert.equal(refusedRows().length, 2, 'after the window')
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    assert.equal(refusedRows().length, 2, 'and the new row opens a new window')
  })

  await check('F2: a refused attempt is still exactly ONE D1 call whether or not the row is written, and the dedupe reads by index, never a table scan', async () => {
    clearAudit()
    dbCalls.length = 0
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    assert.equal(dbCalls.length, 1, 'first refusal: one call (the INSERT)')
    const insertSql = dbCalls[0]
    const params = lastRunParams
    dbCalls.length = 0
    await call(backups, 'POST', '/', { type: 'import-folder' }, USERS.noBackup)
    assert.equal(dbCalls.length, 1, 'suppressed refusal: still one call')
    assert.equal(refusedRows().length, 1)
    assert.match(insertSql, /^\s*INSERT INTO audit_logs[\s\S]*WHERE NOT EXISTS \(/)
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${insertSql}`).all(params).map((row) => String(row.detail))
    assert.ok(plan.some((line) => /SEARCH (prior|audit_logs) USING (COVERING )?INDEX idx_audit_logs_user_created \(user_id=\? AND created_at>\?\)/.test(line)), `the dedupe read uses an audit_logs index: ${plan.join(' | ')}`)
    assert.ok(!plan.some((line) => /SCAN (prior|audit_logs)/.test(line)), `no scan of audit_logs: ${plan.join(' | ')}`)
  })

  await check('F2: a permitted caller (and Drive connect and disconnect, which need a grant and do real work) are not deduped', async () => {
    clearAudit()
    for (let i = 0; i < 3; i += 1) assert.equal((await call(compat, 'POST', '/system/drive-sync/disconnect', {}, USERS.driveOnly)).status, 200)
    assert.equal(auditRows().filter((row) => row.action === 'drive_disconnect').length, 3)
  })

  const prod = new Hono()
  prod.route('/api/backups', backups)

  await check('N1: 20 posts to sub-paths of /api/backups that are not a route leave NO row, and every answer is the same 403', async () => {
    clearAudit()
    const answers = new Set()
    for (let i = 0; i < 20; i += 1) {
      for (const p of [`/api/backups/r${i}`, `/api/backups/m${i}/maintenance/clear`, `/api/backups/maintenance/clear/x${i}`, `/api/backups/${i}/`]) {
        const res = await call(prod, 'POST', p, { type: 'import-folder' }, USERS.noBackup)
        assert.equal(res.status, 403, p)
        answers.add(res.text)
      }
    }
    assert.deepEqual([...answers], [JSON.stringify({ error: 'You do not have permission to perform this action' })])
    assert.equal(refusedRows().length, 0, 'a path that is not one of the two restore routes writes nothing')
    for (const p of ['/api/backups/', '/API/BACKUPS', '/api/Backups/maintenance/clear']) {
      await call(prod, 'POST', p, { type: 'import-folder' }, USERS.noBackup)
    }
    assert.equal(refusedRows().length, 0, 'a trailing slash or another case is not the route and writes nothing')
  })

  await check('N1: 20 posts to each of the two exact restore routes leave one row each, keyed on the fixed route name', async () => {
    clearAudit()
    for (let i = 0; i < 20; i += 1) {
      const restore = await call(prod, 'POST', `/api/backups?n=${i}`, { type: 'import-folder', n: i }, USERS.noBackup)
      assert.equal(restore.status, 403)
      assert.deepEqual(restore.body, { error: 'You do not have permission to perform this action' })
      const clear = await call(prod, 'POST', `/api/backups/maintenance/clear?n=${i}`, { force: true }, USERS.noBackup)
      assert.equal(clear.status, 403)
      assert.deepEqual(clear.body, { error: 'You do not have permission to perform this action' })
    }
    const rows = refusedRows()
    assert.deepEqual(rows.map((row) => row.entity_id).sort(), ['/api/backups', '/api/backups/maintenance/clear'])
    for (const row of rows) assert.equal(reasonOf(row), 'restore_permission_required')
  })

  await check('N3: the no-backup gate decides the restore type from a body it reads once within the small limit, never from a clone', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'backups.ts'), 'utf8')
    assert.ok(!/\.clone\s*\(/.test(src), 'backups.ts must not clone the request')
    assert.ok(/admitRequestBody\(c, SMALL_BODY_BYTES\)/.test(src), 'the body is admitted within the small body limit before it is parsed')
    clearAudit()
    const huge = await call(prod, 'POST', '/api/backups', { type: 'import-folder', pad: 'x'.repeat(70 * 1024) }, USERS.noBackup)
    assert.equal(huge.status, 403)
    assert.deepEqual(huge.body, { error: 'You do not have permission to perform this action' })
    assert.equal(refusedRows().length, 0, 'a body above the small limit is not parsed, so it is not classified and writes nothing')
    const small = await call(prod, 'POST', '/api/backups', { type: 'import-folder' }, USERS.noBackup)
    assert.equal(small.status, 403)
    assert.equal(refusedRows().length, 1)
  })

  const settings = load('routes/settings.ts').default
  const REPLACE = { scope: 'linked', from: 'Cash', to: 'ABA', currentPassword: '' }

  await check('N2: 20 repair-integrity posts by an account without the restore permission leave one row, a different account its own, answers unchanged', async () => {
    clearAudit()
    const answers = new Set()
    for (let i = 0; i < 20; i += 1) {
      const res = await call(system, 'POST', '/repair-integrity', {}, USERS.noBackup)
      assert.equal(res.status, 403)
      assert.equal(res.body.code, 'repair_integrity_restore_permission_required')
      answers.add(res.text)
    }
    assert.equal(answers.size, 1)
    assert.equal(refusedRows().length, 1)
    assert.equal(reasonOf(refusedRows()[0]), 'repair_integrity_restore_permission_required')
    await call(system, 'POST', '/repair-integrity', {}, USERS.noBackupToo)
    await call(system, 'POST', '/repair-integrity', {}, USERS.noBackupToo)
    assert.deepEqual(refusedRows().map((row) => row.user_id).sort(), [USERS.noBackup.id, USERS.noBackupToo.id])
  })

  await check('N2: 20 linked payment-method replaces with no password by a sales_policy account leave one row, a missing password still answers 403 current_password_required', async () => {
    clearAudit()
    for (let i = 0; i < 20; i += 1) {
      const res = await call(settings, 'POST', '/payment-methods/replace', REPLACE, USERS.policy)
      assert.equal(res.status, 403)
      assert.equal(res.body.code, 'current_password_required')
    }
    assert.equal(refusedRows().length, 1)
    assert.equal(reasonOf(refusedRows()[0]), 'current_password_required')
    assert.equal(refusedRows()[0].entity_id, '/payment-methods/replace')
  })

  await check('N2: a rate-limited current-password check (429) is recorded once per window too, and answers 429 every time', async () => {
    overrides['./currentPasswordGuard'] = {
      CURRENT_PASSWORD_RATE_LIMITED_ERROR: 'Too many attempts.',
      verifyCurrentPassword: async () => ({ ok: false, rateLimited: true, retryAfterSeconds: 30 }),
    }
    try {
      clearAudit()
      for (let i = 0; i < 20; i += 1) {
        const res = await call(system, 'POST', '/repair-integrity', { currentPassword: 'guess' }, USERS.restoreNotAdmin)
        assert.equal(res.status, 429)
        assert.equal(res.body.code, 'current_password_rate_limited')
      }
      assert.equal(refusedRows().length, 1)
      assert.equal(reasonOf(refusedRows()[0]), 'current_password_rate_limited')
    } finally {
      delete overrides['./currentPasswordGuard']
    }
  })

  await check('N4: the window keys on account + route + reason: a second reason on the same route has its own row, repeats of either add none', async () => {
    const guard = { ok: false, rateLimited: false }
    overrides['./currentPasswordGuard'] = {
      CURRENT_PASSWORD_RATE_LIMITED_ERROR: 'Too many attempts.',
      verifyCurrentPassword: async () => guard,
    }
    try {
      clearAudit()
      const post = (user, password) => call(settings, 'POST', '/payment-methods/replace', { ...REPLACE, currentPassword: password }, user)
      for (let i = 0; i < 20; i += 1) assert.equal((await post(USERS.policy, '')).body.code, 'current_password_required')
      assert.deepEqual(refusedRows().map(reasonOf), ['current_password_required'], 'same reason 20 times: one row')
      for (let i = 0; i < 20; i += 1) assert.equal((await post(USERS.policy, 'guess')).body.code, 'incorrect_password')
      assert.deepEqual(refusedRows().map(reasonOf), ['current_password_required', 'incorrect_password'], 'a second reason on the same route: its own row, the first row did not hide it')
      for (let i = 0; i < 5; i += 1) {
        await post(USERS.policy, '')
        await post(USERS.policy, 'guess')
      }
      assert.equal(refusedRows().length, 2, 'repeats of both reasons add no row')
      await post(USERS.policyToo, '')
      assert.equal(refusedRows().length, 3, 'a different account has its own row for the same route and reason')
      assert.deepEqual(refusedRows().map((row) => row.user_id), [USERS.policy.id, USERS.policy.id, USERS.policyToo.id])
      for (const row of refusedRows()) assert.ok(!/guess/.test(row.details), 'no password in a row')
    } finally {
      delete overrides['./currentPasswordGuard']
    }
  })

  await check('N4: the once-guard compares the details too, so a refusal with other details is not hidden by an earlier one', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'audit.ts'), 'utf8')
    assert.ok(/prior\.details IS @details/.test(src), 'the guard reads prior.details IS @details')
  })

  await check('N2: the step-up refusal is still ONE D1 call, the dedupe read, never a second statement', async () => {
    clearAudit()
    dbCalls.length = 0
    await call(system, 'POST', '/repair-integrity', {}, USERS.noBackup)
    await call(system, 'POST', '/repair-integrity', {}, USERS.noBackup)
    assert.equal(dbCalls.filter((sql) => /audit_logs/.test(sql)).length, 2, 'one statement per refusal, written or not')
    assert.equal(refusedRows().length, 1)
  })

  await check('N2: the refusal helper writes through auditRefusalOnce and never through the un-windowed audit()', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'destructiveStepUp.ts'), 'utf8')
    assert.ok(/auditRefusalOnce\(/.test(src))
    assert.ok(!/\baudit\(c\.env/.test(src), 'no un-windowed audit() call is left in destructiveStepUp.ts')
  })

  if (failures.length) throw new Error(`${failures.length} check(s) failed`)
  console.log(`test-refused-restore-drive-audit-pure.cjs: ${passed} checks passed`)
}

main().catch((error) => {
  console.error('test-refused-restore-drive-audit-pure.cjs FAILED')
  console.error(error)
  process.exitCode = 1
})
