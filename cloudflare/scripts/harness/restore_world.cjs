'use strict'
// The REAL routes/backups.ts and routes/system.ts (every lib real, bundled with esbuild) over node:sqlite with every migration, foreign
// keys on, a real-behaving R2 double, and a D1 that counts calls and refuses the one past the limit the way the platform does
// ("Too many API requests by single Worker invocation."): that is what makes a restore stop part-way.
// Replaced: the session (the signed-in user is given) and the password hash check ('pw' is right).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { build } = require('esbuild')
const { makeFakeR2 } = require('./fake_r2.cjs')

// RESTORE_WORLD_ROOT: the `cloudflare` folder of another checkout, to run the same test on the code before a change.
const root = process.env.RESTORE_WORLD_ROOT || path.resolve(__dirname, '..', '..')
const PASSWORD = 'pw'
const ADMIN_ID = 9001

const STUBS = {
  auth: `export const requireAuth = async (c, next) => { c.set('user', c.env.USER); return next() }
    export const getSessionUser = async (c) => c.env.USER
    export const closeLiveConnections = async () => {}`,
  currentPasswordGuard: `export const CURRENT_PASSWORD_RATE_LIMITED_ERROR = 'limited'
    export const verifyCurrentPassword = async (_c, _who, typed) => ({ ok: typed === '${PASSWORD}', rateLimited: false })`,
}

async function bundleRoutes() {
  const bundle = await build({
    stdin: { resolveDir: root, loader: 'ts', contents: `
      export { default as backups } from './src/routes/backups.ts'
      export { default as system } from './src/routes/system.ts'
      export * as backupLib from './src/lib/backup.ts'
      export * as maintenanceLib from './src/lib/maintenance.ts'
      export * as planTier from './src/lib/planTier.ts'
      export * as invariants from './src/lib/coreDataInvariants.ts'
      export * as gate from './src/lib/coreInvariantsGate.ts'
      ${fs.existsSync(path.join(root, 'src/routes/portalMembers.ts')) ? "export { default as portalMembers } from './src/routes/portalMembers.ts'" : ''}
      ${fs.existsSync(path.join(root, 'src/lib/restoredRowChanges.ts')) ? "export * as rowChanges from './src/lib/restoredRowChanges.ts'" : ''}
    ` },
    bundle: true, write: false, format: 'cjs', platform: 'node', external: ['cloudflare:*'], logLevel: 'error',
    plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /\/(auth|currentPasswordGuard)$/ }, (args) => (args.path.startsWith('.') ? { path: args.path.split('/').pop(), namespace: 'stub' } : undefined))
      b.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: 'runtime' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: STUBS[args.path], loader: 'js' }))
      b.onLoad({ filter: /.*/, namespace: 'runtime' }, () => ({ contents: 'export class DurableObject {}; export class WorkerEntrypoint {}; export const env = {}', loader: 'js' }))
    } }],
  })
  const mod = new Module(path.join(root, 'restore-world-bundle.cjs'))
  mod.filename = mod.id
  mod.paths = Module._nodeModulePaths(root)
  mod._compile(bundle.outputFiles[0].text, mod.filename)
  return mod.exports
}

class CallLimitError extends Error {
  constructor() { super('Too many API requests by single Worker invocation.') }
}

const MIGRATIONS = path.join(root, 'migrations')
const migrationNames = () => fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()

/** `leaveOut(name)`: the migrations this database has not had yet; world.migrate(name) applies one later, as a release does. */
function openWorld({ planTier = 'paid', leaveOut = () => false } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)')
  const migrate = (name) => {
    sqlite.exec('PRAGMA foreign_keys = OFF')
    sqlite.exec(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'))
    sqlite.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(name)
    sqlite.exec('PRAGMA foreign_keys = ON')
  }
  for (const name of migrationNames()) if (!leaveOut(name)) migrate(name)

  // One counter per invocation (request); `limit` is what the platform allows one invocation.
  const meter = { calls: 0, limit: Infinity, log: null, batches: null, beforeCall: null } // batches: an array, and every transaction adds its statements
  const pretended = new Map() // table -> rows a backup is told it holds (see pretendRows)
  const cache = new Map()
  const prepare = (sql) => {
    if (!cache.has(sql)) cache.set(sql, sqlite.prepare(sql))
    return cache.get(sql)
  }
  const pretendedPage = (sql, params) => {
    const counted = /^SELECT COUNT\(\*\) AS (\w+) FROM "(\w+)"$/.exec(sql)
    if (counted && pretended.has(counted[2])) return [{ [counted[1]]: pretended.get(counted[2]) }]
    const table = /^SELECT rowid AS "(\w+)", \* FROM "(\w+)" WHERE rowid/.exec(sql)
    if (!table || !pretended.has(table[2])) return null
    const [after, upper, size] = params.length === 3 ? params : [0, ...params]
    return Array.from({ length: Math.min(size, upper - after) }, (_, index) => ({ [table[1]]: after + index + 1, id: after + index + 1 }))
  }
  const spend = async (sql) => {
    meter.calls += 1
    if (meter.log) meter.log.push(sql)
    if (meter.calls > meter.limit) throw new CallLimitError()
    if (meter.beforeCall) await meter.beforeCall(meter.calls, sql)
  }
  const statement = (sql, params = []) => {
    const run = () => {
      const page = pretendedPage(sql, params)
      if (page) return { success: true, results: page, meta: { changes: 0, rows_read: page.length, rows_written: 0 } }
      const prepared = prepare(sql)
      if (prepared.columns().length) return { success: true, results: prepared.all(...params), meta: { changes: 0, rows_read: 0, rows_written: 0 } }
      const info = prepared.run(...params)
      return { success: true, results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid), rows_read: 0, rows_written: 0 } }
    }
    return {
      sql, params, _run: run,
      bind: (...values) => {
        assert.ok(values.length <= 100, `D1 allows 100 bound values, got ${values.length}`)
        return statement(sql, values.map((value) => (typeof value === 'boolean' ? Number(value) : value)))
      },
      first: async (column) => { await spend(sql); const row = run().results[0] ?? null; return column && row ? row[column] : row },
      all: async () => { await spend(sql); return run() },
      run: async () => { await spend(sql); return run() },
    }
  }
  const DB = {
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      if (meter.batches) meter.batches.push(statements.map((item) => item.sql))
      await spend(`batch(${statements.length})`)
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        const results = statements.map((item) => item._run())
        sqlite.exec('COMMIT')
        return results
      } catch (error) { sqlite.exec('ROLLBACK'); throw error }
    },
    withSession() { return DB },
  }
  const kv = new Map()
  const queued = []
  const env = {
    DB, PLAN_TIER: planTier, EPOCH_SETTLE_MS: '0', BUSINESS_OS_ADMIN_PASSWORD: 'seed-password-for-tests',
    ASSETS: makeFakeR2(),
    BACKUP_QUEUE: { send: async (message) => { queued.push(message) } },
    BROADCAST_HUB: { idFromName: (name) => name, get: () => ({ fetch: async () => new Response('{}') }) },
    CACHE: {
      get: async (key) => (kv.has(key) ? kv.get(key) : null),
      put: async (key, value) => { kv.set(key, String(value)) },
      delete: async (key) => { kv.delete(key) },
      list: async ({ prefix = '' } = {}) => ({ keys: [...kv.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
    },
    USER: { id: ADMIN_ID, username: 'admin', role_code: 'admin', permissions: '{"all":true}', role_permissions: '{"all":true}' },
  }

  const world = { sqlite, env, meter, kv, queued }
  world.migrate = (name) => { migrate(name); cache.clear() }
  // Stock tables accept writes only inside a permitted transaction (the triggers of the migrations).
  world.exec = (...statements) => {
    sqlite.exec('BEGIN')
    try {
      sqlite.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
      for (const sql of statements) sqlite.exec(sql)
      sqlite.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
      sqlite.exec('COMMIT')
    } catch (error) { sqlite.exec('ROLLBACK'); throw error }
  }
  /** A backup reads `count` rows from this table (made up page by page), which costs its calls without the time to store them. */
  world.pretendRows = (table, insertAtId, count) => { world.exec(insertAtId(count)); pretended.set(table, count) }
  world.stopPretending = () => { for (const table of pretended.keys()) world.exec(`DELETE FROM "${table}"`); pretended.clear() }
  world.count = (table) => sqlite.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
  /** Every row of every given table, as one digest per table. */
  world.fingerprint = (tables) => Object.fromEntries(tables.map((table) => {
    const hash = createHash('sha256')
    let n = 0
    for (const row of sqlite.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).iterate()) { n += 1; hash.update(JSON.stringify(Object.values(row))) }
    return [table, `${n}:${hash.digest('hex').slice(0, 16)}`]
  }))
  world.hold = () => sqlite.prepare("SELECT value FROM system_flags WHERE key='maintenance'").get()?.value ?? null
  world.setHold = (state) => world.exec(state === null
    ? "DELETE FROM system_flags WHERE key='maintenance'"
    : `INSERT OR REPLACE INTO system_flags(key,value,updated_at) VALUES('maintenance','${JSON.stringify(state).replace(/'/g, "''")}',CURRENT_TIMESTAMP)`)
  world.request = async (app, method, url, body, { limit = Infinity, context } = {}) => {
    meter.calls = 0
    meter.limit = limit
    const init = { method, headers: { 'Content-Type': 'application/json' } }
    if (body !== undefined) init.body = JSON.stringify(body)
    const kept = []
    try {
      const response = await app.request(url, init, env, context || { waitUntil: (work) => { kept.push(work) }, passThroughOnException() {} })
      const text = await response.text()
      let json = null
      try { json = JSON.parse(text) } catch { /* a plain error page */ }
      return { status: response.status, body: json, text, calls: meter.calls, kept }
    } finally { meter.limit = Infinity }
  }

  sqlite.exec("INSERT OR IGNORE INTO roles(id,name,code,permissions,is_system) VALUES(9001,'Admin','admin','{\"all\":true}',1)")
  const adminRole = sqlite.prepare("SELECT id FROM roles WHERE code='admin'").get().id
  sqlite.prepare('UPDATE roles SET is_system=1 WHERE id=?').run(adminRole)
  sqlite.prepare("DELETE FROM users WHERE lower(username)='admin'").run()
  sqlite.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active) VALUES(?,'admin','Admin','x',?,'{}',1)").run(ADMIN_ID, adminRole)
  // The signed-in person as the session gives him: a reset compares him with the stored account once more.
  Object.assign(env.USER, { permissions: '{}', role_permissions: sqlite.prepare('SELECT permissions FROM roles WHERE id=?').get(adminRole).permissions })
  return world
}

module.exports = { bundleRoutes, openWorld, migrationNames, MIGRATIONS, PASSWORD, ADMIN_ID }
