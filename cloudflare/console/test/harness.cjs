// Loads the REAL console Worker (console/src plus the shop modules it imports, lib/db.ts
// included) over an in-memory SQLite database that answers like a D1 binding. Nothing of
// the console or of lib/ is stubbed; only the platform bindings are (D1, ASSETS, limiter).
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..', '..')
const ORIGIN = 'https://flexos-console.example.test'

function fakeD1(db, log) {
  // log.ms: time spent inside the stand-in database, which a Worker's processor limit does not count.
  const run = (sql, values) => {
    const at = performance.now()
    try {
      return execute(sql, values)
    } finally {
      log.ms = (log.ms || 0) + performance.now() - at
    }
  }
  const execute = (sql, values) => {
    log.push(sql)
    if (log.failOn && log.failOn.test(sql)) throw new Error(`SQLITE_ERROR: secret internal detail near "${sql}"`)
    const statement = db.prepare(sql)
    if (statement.columns().length) {
      const results = statement.all(...values)
      return { success: true, results, meta: { changes: 0 } }
    }
    const info = statement.run(...values)
    return { success: true, results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } }
  }
  // log.hold = { on: /sql/, fn }: runs fn once, just before the first matching write or query.
  const hold = async (sql) => {
    if (!log.hold || !log.hold.on.test(sql)) return
    const { fn } = log.hold
    log.hold = null
    await fn()
  }
  const prepare = (sql) => ({
    bind: (...values) => ({
      sql, values,
      all: async () => { await hold(sql); return run(sql, values) },
      run: async () => { await hold(sql); return run(sql, values) },
    }),
  })
  return {
    prepare,
    batch: async (statements) => {
      await hold(statements.map((s) => s.sql).join('\n'))
      db.exec('BEGIN IMMEDIATE')
      try {
        const results = statements.map((s) => run(s.sql, s.values))
        db.exec('COMMIT')
        return results
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

function migrationSql() {
  const dir = path.join(ROOT, 'console', 'migrations')
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
}

// mutate: { file: 'console/src/x.ts', find, replace } breaks one guard so a test can prove it notices.
function loader(mutate) {
  const cache = new Map()
  return function load(rel) {
    if (cache.has(rel)) return cache.get(rel).exports
    const sourcePath = path.join(ROOT, rel)
    let source = fs.readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n')
    for (const m of mutate ? [].concat(mutate) : []) {
      if (m.file !== rel) continue
      assert.ok(source.includes(m.find), `mutant text not found in ${rel}: ${m.find}`)
      source = source.split(m.find).join(m.replace)
    }
    const output = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: sourcePath,
    }).outputText
    const mod = { exports: {} }
    cache.set(rel, mod)
    const localRequire = (request) => {
      if (!request.startsWith('.')) return require(request)
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
      return load(`${resolved}.ts`)
    }
    new Function('require', 'module', 'exports', output)(localRequire, mod, mod.exports)
    return mod.exports
  }
}

function assetBinding() {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
  return {
    fetch: async (request) => {
      const file = path.join(ROOT, 'console', 'public', new URL(request.url).pathname.slice(1))
      if (!fs.existsSync(file)) return new Response('', { status: 404 })
      return new Response(fs.readFileSync(file), { headers: { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' } })
    },
  }
}

function base32Decode(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0, value = 0
  const out = []
  for (const char of text) {
    value = (value << 5) | alphabet.indexOf(char)
    bits += 5
    if (bits >= 8) { bits -= 8; out.push((value >>> bits) & 255) }
  }
  return Buffer.from(out)
}

// RFC 6238, computed here so a broken verifier cannot agree with itself.
function totp(secret, offset = 0) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset))
  const mac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const at = mac[19] & 15
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1000000).padStart(6, '0')
}

const wrongCode = (secret) => {
  const near = [-2, -1, 0, 1, 2].map((n) => totp(secret, n))
  for (let n = 0; ; n += 1) {
    const code = String(n).padStart(6, '0')
    if (!near.includes(code)) return code
  }
}

function createConsole(options = {}) {
  const db = new DatabaseSync(':memory:')
  for (const sql of migrationSql()) db.exec(sql)
  const log = []
  const load = loader(options.mutate)
  let app = load('console/src/index.ts').default
  // A later version of the console over the same database and secrets.
  const release = (mutate) => { app = loader([].concat(options.mutate || [], mutate))('console/src/index.ts').default }
  const env = {
    DB: fakeD1(db, log),
    ASSETS: assetBinding(),
    CONSOLE_LIMITER: { limit: async () => ({ success: true }) },
    APP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    PASSWORD_PEPPER: crypto.randomBytes(32).toString('hex'),
    SETUP_CODE: crypto.randomBytes(24).toString('hex'),
    ...(options.env || {}),
  }
  const owner = { username: 'owner', password: `pw-${crypto.randomBytes(9).toString('base64url')}`, secret: '', recovery: [] }
  const rows = (sql, ...values) => db.prepare(sql).all(...values)
  const headers = () => load('console/src/index.ts').SECURITY_HEADERS

  // One browser: its own cookie jar and network address.
  function browser(ip = '203.0.113.10', target) {
    const jar = new Map()
    async function request(method, url, { json, body, headers: extra = {}, rawCookie } = {}) {
      const sent = {
        'CF-Connecting-IP': ip,
        ...(method === 'GET' ? {} : { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' }),
        ...(json !== undefined || body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(jar.size || rawCookie ? { Cookie: rawCookie || [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...extra,
      }
      for (const key of Object.keys(sent)) if (sent[key] == null) delete sent[key]
      const response = await (target || app).request(`${ORIGIN}${url}`, {
        method, headers: sent, body: body !== undefined ? body : json === undefined ? undefined : JSON.stringify(json),
      }, env)
      const cookies = response.headers.getSetCookie()
      for (const line of cookies) {
        const [pair] = line.split(';')
        const at = pair.indexOf('=')
        const name = pair.slice(0, at)
        const value = pair.slice(at + 1)
        if (value) jar.set(name, value)
        else jar.delete(name)
      }
      const text = await response.text()
      let parsed = null
      try { parsed = JSON.parse(text) } catch (_) {}
      assert.ok(!/SQLITE|SQLITE_ERROR|secret internal detail|\bat .+:\d+:\d+|TypeError|SyntaxError/.test(text) || url === '/app.js', `error text in the body of ${method} ${url}: ${text.slice(0, 200)}`)
      return { status: response.status, headers: response.headers, cookies, text, body: parsed }
    }
    return { jar, request, get: (url, o) => request('GET', url, o), post: (url, json, o = {}) => request('POST', url, { json, ...o }) }
  }

  // Runs the whole first-account flow, as the owner's browser would.
  async function setup(client = browser()) {
    const start = await client.post('/api/setup/start', { setupCode: env.SETUP_CODE, username: owner.username, password: owner.password })
    assert.equal(start.status, 200, start.text)
    owner.secret = start.body.secret
    const done = await client.post('/api/setup/confirm', { setupCode: env.SETUP_CODE, pending: start.body.pending, code: totp(owner.secret) })
    assert.equal(done.status, 200, done.text)
    owner.recovery = done.body.recoveryCodes
    return { start, done }
  }

  // Lets the next request use the current code again (the tests run faster than the clock).
  const freshStep = () => db.exec('UPDATE owner_account SET last_totp_step = 0')

  async function signIn(client, over = {}) {
    if (!('code' in over) && !('recoveryCode' in over)) freshStep()
    const fields = { username: owner.username, password: owner.password, ...(over.recoveryCode ? {} : { code: totp(owner.secret) }), ...over }
    return client.post('/api/signin', fields)
  }

  // Moves every limiter clock back, as waiting would.
  function wait(minutes) {
    db.exec(`UPDATE login_lockouts SET locked_until = strftime('%Y-%m-%dT%H:%M:%fZ', locked_until, '-${minutes} minutes') WHERE locked_until IS NOT NULL`)
    db.exec(`UPDATE rate_counters SET window_start = window_start - ${minutes * 60000}`)
  }

  return { db, env, log, load, app, release, owner, rows, browser, setup, signIn, freshStep, wait, totp: (o) => totp(owner.secret, o), wrongCode: () => wrongCode(owner.secret), headers }
}

// check(): a scenario that must pass. mutant(): the same scenario must fail once a guard is broken.
function suite() {
  let failed = 0
  const queue = []
  const check = (name, fn) => queue.push({ name, fn })
  const mutant = (name, mutate, fn) => queue.push({ name: `red when ${name}`, fn: async () => {
    try {
      await fn({ mutate })
    } catch (error) {
      if (/mutant text not found/.test(String(error.message))) throw error
      if (!(error instanceof assert.AssertionError)) throw error
      return
    }
    assert.fail('the scenario still passed with the guard broken')
  } })
  const run = async () => {
    const quiet = console.error
    console.error = () => {}
    for (const { name, fn } of queue) {
      try {
        await fn({})
        process.stdout.write(`ok   ${name}\n`)
      } catch (error) {
        failed += 1
        process.stdout.write(`FAIL ${name}\n${error && error.stack}\n`)
      }
    }
    console.error = quiet
    process.stdout.write(`${queue.length - failed}/${queue.length} passed\n`)
    process.exitCode = failed ? 1 : 0
  }
  return { check, mutant, run }
}

module.exports = { createConsole, suite, ORIGIN, ROOT }
