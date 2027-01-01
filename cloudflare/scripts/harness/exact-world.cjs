'use strict'
// The whole Worker (the entry that wrangler.toml names: every middleware, route and lib, bundled with esbuild) running inside this Node process on an in-memory SQLite that carries every
// migration. Nothing in src/ is replaced: sign-in, rights, the D1 adapter, the caches and the audit trail are the shipped code. Only the platform is a stand-in: D1 over
// node:sqlite, KV, R2, the Cache API and the Durable Object stubs live in memory, and no request can leave the process (fetch refuses, unless a test answers it itself: world.answerOutside).
//
// One database serves many runs: `run(fn)` opens a transaction, gives `fn` a fresh Worker instance on it, and rolls everything back, so a run costs milliseconds.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { loadAll } = require('./load_migrations.cjs')
const { seedStockFixture } = require('./seed-stock-fixture.cjs')

const root = path.resolve(__dirname, '..', '..')
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const D1_MAX_BOUND = 100

const bundles = new Map(), compiled = new Map()
const compile = (text, filename) => new vm.Script(`(function(exports,require,module,setTimeout,caches,fetch,console,Date){${text}\n})`, { filename })
/** The file that Cloudflare starts. */
const entryOf = (checkout) => { const config = path.join(checkout, 'wrangler.toml'); return path.join(checkout, (fs.existsSync(config) && /^main\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(config, 'utf8'))?.[1]) || 'src/index.ts') }
/**
 * The Worker as one script. `edits`: planted faults for a control, [[from, to], ...] on the bundled text, each `from` (a text or a pattern) exactly once.
 * `checkout`: the cloudflare folder whose Worker it is, for a test that runs two versions beside each other.
 */
function workerScript(edits, checkout = root) {
  if (!bundles.has(checkout)) bundles.set(checkout, require('esbuild').buildSync({
    entryPoints: [entryOf(checkout)], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*'], nodePaths: [path.join(root, 'node_modules')], logLevel: 'error',
  }).outputFiles[0].text)
  let text = bundles.get(checkout)
  if (!edits?.length) { if (!compiled.has(checkout)) compiled.set(checkout, compile(text, 'worker-bundle.cjs')); return compiled.get(checkout) }
  for (const [from, to] of edits) {
    assert.equal(typeof from === 'string' ? text.split(from).length - 1 : [...text.matchAll(new RegExp(from, 'g'))].length, 1, `a planted fault must match the bundle once: ${String(from).slice(0, 80)}`)
    text = text.replace(from, typeof to === 'function' ? to : () => to)
  }
  return compile(text, 'worker-bundle-planted.cjs')
}
const migrationsOf = (checkout) => fs.readdirSync(path.join(checkout, 'migrations')).filter((name) => name.endsWith('.sql')).sort()

// ---------------------------------------------------------------- D1 over node:sqlite
const bindable = (value) => {
  if (value === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'")
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return value
}
const d1Error = (error) => {
  const suffix = /constraint|RAISE/i.test(error.message) || (error.errcode & 0xff) === 19 ? 'SQLITE_CONSTRAINT' : 'SQLITE_ERROR'
  const wrapped = new Error(`D1_ERROR: ${error.message}: ${suffix}`)
  wrapped.cause = error
  return wrapped
}
class D1Statement {
  constructor(d1, sql, values = []) { this.d1 = d1; this.sql = sql; this.values = values }
  bind(...values) { return new D1Statement(this.d1, this.sql, values) }
  execute() {
    if (this.values.length > D1_MAX_BOUND) throw new Error(`D1_ERROR: too many SQL variables at offset 0: SQLITE_ERROR (${this.values.length} bound)`)
    const values = this.values.map(bindable)
    try {
      const statement = this.d1.statement(this.sql)
      const before = this.d1.totalChanges.get().n
      let results = []
      if (statement.columns().length > 0) results = statement.all(...values)
      else statement.run(...values)
      const after = this.d1.lastInsert.get()
      return { success: true, results, meta: { changes: after.n - before, last_row_id: Number(after.id), changed_db: after.n !== before, rows_read: 0, rows_written: after.n - before, duration: 0 } }
    } catch (error) { throw d1Error(error) }
  }
  one() { this.d1.count += 1; return this.d1.line(() => this.execute()) }
  async all() { return this.one() }
  async run() { return this.one() }
  async first(column) { const row = this.one().results[0] ?? null; return column === undefined || row === null ? row : row[column] }
  async raw() { return this.one().results.map((row) => Object.values(row)) }
}
class D1Database {
  constructor(raw, cache) {
    this.raw = raw
    this.cache = cache
    this.count = 0
    this.calls = 0
    this.cut = null
    this.totalChanges = raw.prepare('SELECT total_changes() AS n')
    this.lastInsert = raw.prepare('SELECT total_changes() AS n, last_insert_rowid() AS id')
  }
  statement(sql) {
    let statement = this.cache.get(sql)
    if (!statement) { statement = this.raw.prepare(sql); if (this.cache.size > 4000) this.cache.clear(); this.cache.set(sql, statement) }
    return statement
  }
  prepare(sql) { return new D1Statement(this, sql) }
  /** One call to the database. `cut: { at, done, once }` ends the line at that call, for a test: before the call does anything, or, with `done`, after it was done and before the answer arrives; with `once` only that call fails. */
  line(work) {
    this.calls += 1
    if (!this.cut || this.calls < this.cut.at || (this.cut.once && this.calls > this.cut.at)) return work()
    if (this.calls === this.cut.at && this.cut.done) work()
    throw new Error('D1_ERROR: Network connection lost.')
  }
  // D1's batch is one transaction. A run already sits in one, so a savepoint gives the same whole-or-nothing answer.
  async batch(statements) {
    this.count += statements.length
    return this.line(() => {
      this.raw.exec('SAVEPOINT d1_batch')
      try {
        const results = statements.map((statement) => statement.execute())
        this.raw.exec('RELEASE d1_batch')
        return results
      } catch (error) {
        if (this.raw.isTransaction) { this.raw.exec('ROLLBACK TO d1_batch'); this.raw.exec('RELEASE d1_batch') }
        throw error
      }
    })
  }
  async exec(sql) { this.raw.exec(sql); return { count: 1, duration: 0 } }
  withSession() { return this }
}

/** SQLite's own clock follows `now()` as well: every date function that means "now", and the column defaults. For a test whose acts lie on several days. */
function moveSqlClock(raw, now) {
  const plain = new DatabaseSync(':memory:'), prepared = new Map()
  const ask = (name, args) => {
    const key = `${name}${args.length}`
    if (!prepared.has(key)) prepared.set(key, plain.prepare(`SELECT ${name}(${args.map(() => '?').join(',')}) AS v`))
    return prepared.get(key).get(...args).v
  }
  const moment = () => new Date(now()).toISOString().replace('T', ' ').replace('Z', '')
  const dated = (args) => (!args.length || args[0] === 'now' ? [moment(), ...args.slice(1)] : args)
  const options = { varargs: true, deterministic: true }
  for (const name of ['datetime', 'date', 'time', 'julianday', 'unixepoch']) raw.function(name, options, (...args) => ask(name, dated(args)))
  raw.function('strftime', options, (format, ...args) => ask('strftime', [format, ...dated(args)]))
  raw.function('current_timestamp', () => moment().slice(0, 19))
  raw.function('current_date', () => moment().slice(0, 10))
}

// ---------------------------------------------------------------- the other bindings
function memoryKv() {
  const store = new Map()
  return {
    store,
    get: async (key, type) => { const v = store.get(key); if (v === undefined) return null; return (type === 'json' || type?.type === 'json') ? JSON.parse(v) : v },
    put: async (key, value) => { store.set(key, typeof value === 'string' ? value : String(value)) },
    delete: async (key) => { store.delete(key) },
    list: async ({ prefix = '' } = {}) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: '' }),
  }
}
function memoryR2() {
  const store = new Map()
  const head = (key) => (store.has(key) ? { key, size: store.get(key).length, etag: 'e', httpEtag: '"e"', uploaded: new Date(), httpMetadata: {}, customMetadata: {} } : null)
  // A part of a file, as R2 gives it; `size` stays the size of the whole file.
  return {
    store,
    head: async (key) => head(key),
    // A byte range is answered with that range: a long file is read in parts, and a store that ignores the range hands out its first lines again.
    get: async (key, options) => { const h = head(key); if (!h) return null; const { offset, length, suffix } = options?.range ?? {}; const from = suffix === undefined ? offset ?? 0 : Math.max(0, h.size - suffix); const bytes = store.get(key).slice(from, length === undefined ? undefined : from + length); return { ...h, ...(options?.range ? { range: { offset: from, length: bytes.length } } : {}), body: new Blob([bytes]).stream(), arrayBuffer: async () => bytes.buffer, text: async () => Buffer.from(bytes).toString('utf8'), json: async () => JSON.parse(Buffer.from(bytes).toString('utf8')), writeHttpMetadata() {} } },
    put: async (key, value) => { store.set(key, new Uint8Array(await new Response(value).arrayBuffer())); return head(key) },
    delete: async (keys) => { for (const key of [].concat(keys)) store.delete(key) },
    list: async ({ prefix = '' } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(prefix)).map(head), truncated: false, delimitedPrefixes: [] }),
  }
}
const durableObject = () => ({ idFromName: (name) => ({ name }), idFromString: (name) => ({ name }), newUniqueId: () => ({ name: 'n' }), get: () => ({ fetch: async () => new Response('{}', { status: 200 }) }) })
function memoryCaches() {
  const store = new Map()
  const key = (request) => (typeof request === 'string' ? request : request.url)
  return { store, default: {
    match: async (request) => { const hit = store.get(key(request)); return hit ? new Response(hit.body, { status: hit.status, headers: hit.headers }) : undefined },
    put: async (request, response) => { store.set(key(request), { body: await response.text(), status: response.status, headers: [...response.headers] }) },
    delete: async (request) => store.delete(key(request)),
  } }
}

const ADMIN_PASSWORD = 'exact-world-first-password-1'

/**
 * @param seed       (world) => void, runs once inside a stock fixture transaction on top of the Worker's own first-request seed
 * @param accounts   { name: { role, permissions } }: signed-in accounts besides `admin`
 * @param sourceEdits planted faults for a control: { bundle: [[from, to]] }
 */
async function createExactWorld({ seed, accounts = {}, sourceEdits, bindings = {}, quiet = true, checkout = root, database, wholeClock = false } = {}) {
  assert.ok(!sourceEdits || Array.isArray(sourceEdits.bundle), 'planted faults are given as { bundle: [[from, to]] }')
  const script = workerScript(sourceEdits?.bundle, checkout)
  const raw = new DatabaseSync(database?.file ?? ':memory:')
  raw.exec('PRAGMA foreign_keys = OFF')
  // A shop saved by world.save opens with its rows; the database updates this version has and the saved shop had not yet are applied, as a release does.
  if (database) for (const name of migrationsOf(checkout).filter((n) => !database.migrations.includes(n))) raw.exec(fs.readFileSync(path.join(checkout, 'migrations', name), 'utf8'))
  else for (const sql of checkout === root ? loadAll() : migrationsOf(checkout).map((name) => fs.readFileSync(path.join(checkout, 'migrations', name), 'utf8'))) raw.exec(sql)
  raw.limits.exprDepth = 100
  const statementCache = new Map()
  const logs = []
  const sink = quiet ? { log() {}, info() {}, warn: (...a) => logs.push(['warn', a.map(String).join(' ')]), error: (...a) => logs.push(['error', a.map((x) => (x && x.stack) || String(x)).join(' ')]), debug() {} } : console
  const outside = []

  // `clockMs` moves the Worker's own clock (Date) forward or back; with `wholeClock` SQLite's datetime('now') goes with it, without it that keeps the real time (faster).
  const world = { raw, logs, outside, tokens: {}, users: {}, clockMs: 0 }
  class WorldDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(Date.now() + world.clockMs) }
    static now() { return Date.now() + world.clockMs }
  }

  if (wholeClock) moveSqlClock(raw, () => Date.now() + world.clockMs)

  let runBindings = {}
  function instance() {
    const caches = memoryCaches()
    const mod = { exports: {} }
    const refuseFetch = async (input, init) => { const url = String(input?.url ?? input); outside.push(url); const answer = world.answerOutside?.(url, init); if (answer) return answer; throw new TypeError('fetch failed: the exact world has no network') }
    // Back-off sleeps only slow a test down; the order of events stays the same.
    const quickTimeout = (fn, ms, ...args) => setTimeout(fn, ms > 1000 ? ms : 0, ...args)
    script.runInThisContext()(mod.exports, require, mod, quickTimeout, caches, refuseFetch, sink, WorldDate)
    const db = new D1Database(raw, statementCache)
    const env = {
      DB: db, CACHE: memoryKv(), ASSETS: memoryR2(), BROADCAST_HUB: durableObject(), SYNC_UPLOADS: durableObject(),
      PLAN_TIER: 'paid', BUSINESS_OS_PUBLIC_URL: 'https://shop.example.test', BUSINESS_OS_ADMIN_URL: 'https://admin.example.test',
      BUSINESS_OS_ADMIN_PASSWORD: ADMIN_PASSWORD, EPOCH_SETTLE_MS: '0', ...bindings, ...runBindings,
    }
    return { worker: mod.exports.default, env, db, caches }
  }

  let live = instance()
  async function send(method, url, body, { as = 'admin', headers = {}, token, form } = {}) {
    const waits = []
    const cookie = as === null ? {} : { cookie: `bos_session=${token ?? world.tokens[as]}` }
    if (as !== null && token === undefined) assert.ok(world.tokens[as], `no account named ${as}`)
    const init = { method, headers: { ...(body === undefined || form ? {} : { 'content-type': 'application/json' }), 'cf-connecting-ip': '203.0.113.7', ...cookie, ...headers } }
    if (form) init.body = form
    else if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body)
    const before = live.db.count
    const response = await live.worker.fetch(new Request(`http://localhost${url}`, init), live.env, { waitUntil: (p) => { waits.push(Promise.resolve(p).catch(() => {})) }, passThroughOnException() {} })
    const text = await response.text()
    while (waits.length) await waits.shift()
    let json = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: response.status, json, text, headers: response.headers, statements: live.db.count - before }
  }
  world.send = send
  world.rows = (sql, ...bind) => { let s = statementCache.get(sql); if (!s) { s = raw.prepare(sql); statementCache.set(sql, s) } return s.all(...bind) }
  world.row = (sql, ...bind) => world.rows(sql, ...bind)[0]
  world.exec = (sql) => raw.exec(sql)
  world.stockWrite = (fn) => {
    if (!raw.isTransaction) return seedStockFixture(raw, fn)
    raw.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
    try { return fn() } finally { raw.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'") }
  }
  world.fresh = () => { live = instance() }
  world.live = () => live
  /** `fn` against a second Worker that remembers nothing (empty caches), on the same rows. */
  world.withoutMemory = async (fn) => { const remembered = live; live = instance(); try { return await fn() } finally { live = remembered } }
  const tokenOf = (name) => `tok-${name}-${sha256(name).slice(0, 12)}`
  world.signIn = (name, userId) => {
    const token = tokenOf(name)
    world.tokens[name] = token
    world.users[name] = userId
    raw.prepare("INSERT INTO user_sessions(user_id,token_hash,device_name,device_tz,expires_at,last_seen_at) VALUES(?,?,'Test Device','Asia/Phnom_Penh','2099-01-01T00:00:00.000Z',datetime('now'))").run(userId, sha256(token))
  }

  if (database) for (const { username, id } of world.rows("SELECT DISTINCT u.username, u.id FROM users u JOIN user_sessions s ON s.user_id=u.id WHERE s.device_name='Test Device'")) { world.tokens[username] = tokenOf(username); world.users[username] = id }
  else {
    // The Worker seeds its organization, branches, roles and first administrator on the first request.
    const first = await send('GET', '/api/settings', undefined, { as: null })
    assert.ok(first.status < 500, `the Worker did not start: ${first.status} ${first.text.slice(0, 300)} ${logs.map((l) => l[1]).join('\n').slice(0, 2000)}`)
    const admin = world.row("SELECT id FROM users WHERE username='admin'")
    assert.ok(admin, 'the Worker seeds the first administrator')
    raw.prepare('UPDATE users SET must_change_password=0 WHERE id=?').run(admin.id)
    world.signIn('admin', admin.id)
    const organization = world.row('SELECT id FROM organizations ORDER BY id LIMIT 1')
    for (const [name, { role = `r_${name}`, permissions = {} }] of Object.entries(accounts)) {
      let roleRow = world.row('SELECT id FROM roles WHERE code=?', role)
      if (!roleRow) { raw.prepare('INSERT INTO roles(name,code,permissions) VALUES(?,?,?)').run(role, role, JSON.stringify(permissions)); roleRow = world.row('SELECT id FROM roles WHERE code=?', role) }
      raw.prepare("INSERT INTO users(username,name,password,role_id,permissions,is_active,organization_id) VALUES(?,?,'x',?,'{}',1,?)").run(name, name, roleRow.id, organization?.id ?? null)
      world.signIn(name, world.row('SELECT id FROM users WHERE username=?', name).id)
    }
    if (seed) seedStockFixture(raw, () => seed(world))
  }
  raw.exec('PRAGMA foreign_keys = ON') // as on D1
  world.fresh()

  /** The read switches as an administrator leaves them: the named ones on, every other one off. */
  world.setSwitches = (names) => raw.prepare("INSERT OR REPLACE INTO system_flags(key,value) VALUES('read_switches',?)")
    .run(JSON.stringify({ epoch: 1, set_at: '2026-11-04T00:00:00.000Z', set_by: 1, switches: Object.fromEntries(names.map((name) => [name, 'on'])) }))

  /** Everything `fn` does, on a fresh Worker, is taken back afterwards. */
  world.run = async (fn, { bindings: more = {} } = {}) => {
    runBindings = more
    raw.exec('BEGIN')
    world.fresh()
    logs.length = 0
    world.clockMs = 0
    try { return await fn(world) } finally { raw.exec('ROLLBACK') }
  }
  /** Writes the shop as it stands to a file and says how to open it again (`database`). Inside a run, its rows are kept first. */
  world.save = (file) => {
    const inRun = raw.isTransaction
    if (inRun) raw.exec('COMMIT')
    raw.prepare('VACUUM INTO ?').run(file)
    if (inRun) raw.exec('BEGIN')
    return { file, migrations: migrationsOf(checkout) }
  }
  world.dispose = () => { statementCache.clear(); raw.close() }
  return world
}

module.exports = { createExactWorld, ADMIN_PASSWORD, sha256 }
