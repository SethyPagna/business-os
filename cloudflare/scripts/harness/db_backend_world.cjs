'use strict'
// The REAL Worker (src/index.ts, bundled with esbuild for node) over node:sqlite, with either a recording D1 or Turso selected.
//   bootBackendWorld({ backend: 'd1' | 'turso', seed: true, sources: { 'lib/x.ts': text }, env: {} }) -> world
// 'd1': env.DB is a D1 double that records every SQL text, bound value list and batch boundary (world.log).
// 'turso': DB_BACKEND=libsql, the global fetch answers from the fake Hrana server over the same seeded data (world.server), and
// env.DB is a poisoned object: any use of it throws and is counted (world.poisonedUses).
// `sources` replaces source files of the bundle (a mutant, or the parent commit). Clock and randomness restart with every world,
// so two worlds that make the same calls bind the same values.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { createFakeHranaServer } = require('./fake_hrana_server.cjs')
const { makeFakeR2 } = require('./fake_r2.cjs')
const { seedSql, seedContext, contextOn, ADMIN } = require('../read-budget/seed.cjs')

const ROOT = path.resolve(__dirname, '..', '..')
const SRC = path.join(ROOT, 'src')
const ORIGIN = 'http://127.0.0.1:4391'
const TURSO = { url: 'libsql://fake-database-fake-org.turso.io', token: 'fake-hrana-token' }
const ADMIN_PASSWORD = 'Budget-Admin-Pass-2026'
const RealDate = Date
const START = RealDate.now()

const bundles = new Map()
async function bundle(sources) {
  const key = JSON.stringify(sources)
  if (bundles.has(key)) return bundles.get(key)
  const { build } = require('esbuild')
  const out = await build({
    stdin: { contents: "export { default as worker, SyncUploadSession } from './src/index'", resolveDir: ROOT, loader: 'ts' },
    bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', conditions: ['workerd', 'worker', 'browser'], logLevel: 'error',
    alias: { 'cloudflare:workers': path.join(ROOT, 'scripts/read-budget/cloudflare-workers-stub.mjs') },
    define: { __WORKER_BUILD_REVISION__: '"backend"', __WORKER_BUILD_HASH__: '"backend"', __WORKER_BUILT_AT__: '"2026-11-02T00:00:00Z"' },
    plugins: [{ name: 'sources', setup(b) {
      b.onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, (args) => {
        const rel = path.relative(SRC, args.path).split(path.sep).join('/')
        return Object.prototype.hasOwnProperty.call(sources, rel) ? { contents: sources[rel], loader: 'ts', resolveDir: path.dirname(args.path) } : undefined
      })
    } }],
  })
  bundles.set(key, out.outputFiles[0].text)
  return out.outputFiles[0].text
}

/** A fresh module instance, so no memo of one world reaches another. */
function load(code) {
  const filename = path.join(ROOT, 'db-backend-world-bundle.cjs')
  const mod = new Module(filename)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(ROOT)
  mod._compile(code, filename)
  return mod.exports
}

function determinism() {
  let tick = 0
  let state = 0x2f6e2b1
  class SteadyDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(SteadyDate.now()); else super(...args) }
    static now() { tick += 1; return START + tick * 3 }
  }
  globalThis.Date = SteadyDate
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
  const fill = (array) => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = next() & 255
    return array
  }
  const real = { getRandomValues: globalThis.crypto.getRandomValues, randomUUID: globalThis.crypto.randomUUID }
  globalThis.crypto.getRandomValues = fill
  globalThis.crypto.randomUUID = () => {
    const hex = Buffer.from(fill(new Uint8Array(16))).toString('hex')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`
  }
  return () => { globalThis.Date = RealDate; Object.assign(globalThis.crypto, real) }
}

function migrate(db, dir) {
  for (const file of fs.readdirSync(path.join(ROOT, dir)).filter((n) => n.endsWith('.sql')).sort()) db.exec(fs.readFileSync(path.join(ROOT, dir, file), 'utf8'))
}

const bindable = (values) => values.map((value) => {
  if (value === undefined) throw new Error('D1_TYPE_ERROR: undefined cannot be bound')
  if (typeof value === 'boolean') return value ? 1 : 0
  return value instanceof ArrayBuffer ? new Uint8Array(value) : value
})

// What D1 refuses, so that a statement it would refuse fails here too. `column` also bounds the totals (count, sum, min,
// max) of one statement. Its documented limit of 32 arguments a function is left out: saving a sale passes more, and D1 takes it.
const D1_LIMITS = { column: 100, compoundSelect: 5, likePatternLength: 50, sqlLength: 100_000, variableNumber: 100 }

/** Runs `work` under D1's limits; the same database may also stand in for Turso, which has none of them. Node before 24.15 cannot set limits. */
function underD1Limits(db, work) {
  if (!db.limits) return work()
  const before = Object.fromEntries(Object.keys(D1_LIMITS).map((name) => [name, db.limits[name]]))
  Object.assign(db.limits, D1_LIMITS)
  try { return work() } finally { Object.assign(db.limits, before) }
}

/** A D1Database over node:sqlite; `record` receives each call as it is sent. */
function d1Over(db, record = () => {}) {
  const run = (sql, values) => underD1Limits(db, () => {
    try {
      const statement = db.prepare(sql)
      const before = Number(db.prepare('SELECT total_changes() AS n').get().n)
      const results = statement.all(...bindable(values)).map((row) => ({ ...row }))
      const after = Number(db.prepare('SELECT total_changes() AS n').get().n)
      const changes = after === before ? 0 : Number(db.prepare('SELECT changes() AS n').get().n)
      const last = after === before ? 0 : Number(db.prepare('SELECT last_insert_rowid() AS id').get().id)
      return { success: true, results, meta: { changes, last_row_id: last, rows_read: results.length, rows_written: after - before, duration: 0 } }
    } catch (error) {
      throw new Error(`D1_ERROR: ${error.message}`)
    }
  })
  const statement = (sql, values) => {
    const send = async () => { record({ kind: 'one', sql, values }); return run(sql, values) }
    return {
      sql, values,
      bind: (...bound) => statement(sql, bound),
      all: send,
      run: send,
      async first(column) { const row = (await send()).results[0]; return row ? (column === undefined ? row : row[column] ?? null) : null },
    }
  }
  return {
    prepare: (sql) => statement(sql, []),
    async batch(statements) {
      record({ kind: 'batch', statements: statements.map((s) => ({ sql: s.sql, values: s.values })) })
      db.exec('BEGIN')
      try {
        const out = statements.map((s) => run(s.sql, s.values))
        db.exec('COMMIT')
        return out
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

function kv() {
  const store = new Map()
  return {
    async get(key, type) { const value = store.get(key); return value === undefined ? null : (type === 'json' || type?.type === 'json') ? JSON.parse(value) : value },
    async put(key, value) { store.set(key, String(value)) },
    async delete(key) { store.delete(key) },
    async list({ prefix = '' } = {}) { return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true } },
  }
}

const durableStorage = () => {
  const store = new Map()
  return {
    async get(key) { return store.get(key) },
    async put(key, value) { store.set(key, value) },
    async delete(key) { return store.delete(key) },
    async list() { return new Map(store) },
    async deleteAll() { store.clear() },
    async setAlarm() {},
  }
}

// `turso`: a fake Turso that already holds a database (one a tool loaded); it is served as it is, neither migrated nor changed first.
async function bootBackendWorld({ backend = 'd1', seed = true, sources = {}, env: extraEnv = {}, turso } = {}) {
  const code = await bundle(sources)
  const restoreGlobals = determinism()
  const realFetch = globalThis.fetch
  const realCaches = globalThis.caches
  const log = []
  const fetched = []
  const server = turso ?? createFakeHranaServer({ token: TURSO.token })
  const data = backend === 'turso' ? server.db : new DatabaseSync(':memory:')
  const importData = new DatabaseSync(':memory:')
  data.exec('PRAGMA foreign_keys = ON')
  migrate(importData, 'migrations-import')
  if (!turso) {
    migrate(data, 'migrations')
    data.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)')
    for (const name of fs.readdirSync(path.join(ROOT, 'migrations')).filter((n) => n.endsWith('.sql')).sort()) data.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(name)
  }

  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input)
    fetched.push(url)
    if (url.startsWith('https://fake-database-fake-org.turso.io/')) return server.fetch(url, init)
    return new Response('External network refused', { status: 503 })
  }
  globalThis.caches = { default: { match: async () => undefined, put: async () => {}, delete: async () => false }, open: async () => ({ match: async () => undefined, put: async () => {}, delete: async () => false }) }

  const world = { log, fetched, server, data, poisonedUses: [], queued: [], orgId: null, ctx: null, cookie: null, errors: [] }
  const poisoned = new Proxy({}, { get: (target, prop) => {
    if (typeof prop === 'symbol' || prop === 'then') return undefined
    world.poisonedUses.push(prop)
    throw new Error(`the D1 binding was used (${prop})`)
  } })
  const queue = (name) => ({ async send(body, options) { world.queued.push({ queue: name, body, ...options }) }, async sendBatch(messages) { for (const m of messages) world.queued.push({ queue: name, body: m.body }) } })
  const env = {
    DB: backend === 'turso' ? poisoned : d1Over(data, (entry) => log.push(entry)),
    IMPORT_DB: d1Over(importData),
    ...(backend === 'turso' ? { DB_BACKEND: 'libsql', TURSO_DB_URL: TURSO.url, TURSO_AUTH_TOKEN: TURSO.token } : {}),
    CACHE: kv(), ASSETS: makeFakeR2(),
    IMPORT_QUEUE: queue('business-os-import'), MEDIA_QUEUE: queue('business-os-media'), BACKUP_QUEUE: queue('business-os-backup-assets'),
    BROADCAST_HUB: { idFromName: () => 'hub', get: () => ({ fetch: async () => new Response('{}') }) },
    PLAN_TIER: 'paid', BUSINESS_OS_LOCAL_DEV: '1', BUSINESS_OS_PUBLIC_URL: ORIGIN, BUSINESS_OS_ADMIN_URL: ORIGIN,
    BUSINESS_OS_ORGANIZATION_SLUG: 'budgetorg', BUSINESS_OS_ORGANIZATION_NAME: 'Budget Org', BUSINESS_OS_ADMIN_PASSWORD: ADMIN_PASSWORD, EPOCH_SETTLE_MS: '0',
    ...extraEnv,
  }
  Object.assign(world, { env }, load(code))

  const settled = async (run) => {
    const pending = []
    const ctx = { waitUntil: (p) => { pending.push(Promise.resolve(p).catch((error) => { world.errors.push(String(error?.message || error)) })) }, passThroughOnException() {} }
    const out = await run(ctx)
    for (let i = 0; i < pending.length; i += 1) await pending[i]
    return out
  }
  world.request = async (request) => settled((ctx) => world.worker.fetch(request, world.env, ctx))
  world.send = async (method, url, body, opts = {}) => {
    const cookie = opts.cookie === undefined ? world.cookie : opts.cookie
    const response = await world.request(new Request(ORIGIN + url, {
      method,
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: response.status, json, text, setCookie: response.headers.get('set-cookie') }
  }
  world.retries = []
  world.queue = (name, bodies, attempts = 1) => settled(() => world.worker.queue({ queue: name, messages: bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts, body, ack() {}, retry(options) { world.retries.push(options) } })), ackAll() {}, retryAll() {} }, world.env))
  world.cron = (cron) => settled((ctx) => world.worker.scheduled({ cron, scheduledTime: Date.now() }, world.env, ctx))
  world.durableUpload = () => new world.SyncUploadSession({ storage: durableStorage(), blockConcurrencyWhile: (fn) => fn() }, world.env)

  // Direct access to the data for fixtures: never recorded, never through the Worker.
  world.db = d1Over(data)
  world.all = async (sql, ...values) => (await world.db.prepare(sql).bind(...values).all()).results
  world.addSwitches = async (names) => { await world.db.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES('read_switches', ?)").bind(JSON.stringify({ epoch: 1, switches: Object.fromEntries(names.map((n) => [n, 'on'])) })).run() }
  world.restoreSwitches = async () => { await world.db.prepare("DELETE FROM system_flags WHERE key = 'read_switches'").run() }
  // A fresh isolate on the same data: a new module instance, so memos (the read switches among them) are read again.
  world.restart = async () => { Object.assign(world, load(code)) }
  world.close = () => { restoreGlobals(); globalThis.fetch = realFetch; globalThis.caches = realCaches; server.close(); importData.close(); if (backend !== 'turso') data.close() }

  // The Worker seeds its organization, branches, roles and built-in admin on the first request it handles.
  const first = await world.send('GET', '/api/settings')
  assert.ok(first.status < 500, `the first request failed: ${first.status} ${first.text.slice(0, 200)}`)
  const organization = (await world.all('SELECT id FROM organizations ORDER BY id LIMIT 1'))[0]
  assert.ok(organization, `no organization was seeded: ${first.text.slice(0, 200)}`)
  world.orgId = organization.id
  world.adminPassword = ADMIN_PASSWORD
  const session = async (userId, name) => {
    const token = `tok-${name}`
    await world.db.prepare("INSERT INTO user_sessions (user_id, token_hash, device_name, device_tz, expires_at, last_seen_at) VALUES (?, ?, 'Test Device', 'Asia/Phnom_Penh', '2099-01-01T00:00:00.000Z', datetime('now'))")
      .bind(userId, crypto.createHash('sha256').update(token).digest('hex')).run()
    return `bos_session=${token}`
  }
  const builtIn = (await world.all("SELECT id FROM users WHERE username = 'admin'"))[0]
  world.builtInCookie = await session(builtIn.id, 'builtin')
  world.cookie = world.builtInCookie
  if (seed) {
    world.ctx = contextOn(seedContext().anchorDate)
    for (const sql of seedSql({ variant: 'base' })) data.exec(sql)
    await world.db.prepare("INSERT INTO roles(id,name,code,permissions,is_system) VALUES(901,'Budget admin','admin','{\"all\":true}',0)").run()
    await world.db.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,must_change_password) VALUES(901,?,'Budget Admin','x',901,'{}',1,?,0)").bind(ADMIN.username, organization.id).run()
    await world.db.prepare("DELETE FROM system_flags WHERE key='core_invariants_build'").run()
    world.cookie = await session(901, 'budget')
  }
  log.length = 0
  return world
}

module.exports = { bootBackendWorld, d1Over, ROOT, ORIGIN, TURSO }
