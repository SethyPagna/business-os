// A staff sign-in nobody used for the shop's idle limit has ended (lib/sessionIdle.ts; 30 days unless an administrator
// chose 7, 14, 60 or 90). Before it, "Always stay signed in" kept a lost or forgotten browser signed in for ten years.
//
// What must hold:
//   - a sign-in in use is never ended, whatever the limit is changed to: "used" is at most minutes old;
//   - a sign-in from before the rule goes on until it reaches the limit itself;
//   - an ended one stays ended when the limit is raised later;
//   - a sign-in in use pays no extra read, and a failed read of the setting signs nobody out;
//   - only an administrator changes it, on its own route, and the change is in the history.
//
// Drives the REAL lib/auth.ts, routes/devices.ts and lib/ephemeralRetention.ts with real Hono over the migrated schema.
// Run: node scripts/test-session-idle-limit-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')
const compiled = new Map()
function loadTs(rel, overrides, mutate, cache) {
  if (cache.has(rel)) return cache.get(rel).exports
  const sourcePath = path.join(SRC, rel)
  const source = fs.readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n')
  const text = mutate(source, rel)
  if (!compiled.has(text)) {
    compiled.set(text, ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: sourcePath }).outputText)
  }
  const mod = { exports: {} }
  cache.set(rel, mod)
  const localRequire = (request) => {
    if (Object.prototype.hasOwnProperty.call(overrides, request)) return overrides[request]
    if (!request.startsWith('.')) return require(request)
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
    return loadTs(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`, overrides, mutate, cache)
  }
  new Function('require', 'module', 'exports', compiled.get(text))(localRequire, mod, mod.exports)
  return mod.exports
}

const DAY = 24 * 60 * 60 * 1000
const MINUTE = 60 * 1000
const ENV = { APP_ENCRYPTION_KEY: 'synthetic-key-for-the-idle-limit-test-0123456789' }
const sqlite = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const hash = (token) => createHash('sha256').update(token).digest('hex')

// Building the migrated schema costs seconds: every check shares one database and starts from no sessions, setting or history.
const raw = openDb(loadAll())
raw.prepare(`INSERT INTO roles (id, code, name, permissions, is_system) VALUES (901, 'cashier-idle', 'Cashier', '{"pos":true,"settings":true}', 0)`).run({})
raw.prepare(`INSERT INTO roles (id, code, name, permissions, is_system) VALUES (902, 'admin', 'Administrator', '{}', 1)`).run({})
raw.prepare(`INSERT INTO users (id, username, name, password, permissions, role_id, is_active) VALUES (910, 'sokha', 'Sokha', 'x', '{}', 901, 1)`).run({})
raw.prepare(`INSERT INTO users (id, username, name, password, permissions, role_id, is_active) VALUES (911, 'owner', 'Owner', 'x', '{}', 902, 1)`).run({})

function world(mutate = (text) => text) {
  for (const table of ['user_sessions', 'audit_logs']) raw.prepare(`DELETE FROM ${table}`).run({})
  raw.prepare("DELETE FROM settings WHERE key = 'session_idle_days' OR key LIKE '%_last_run%'").run({})
  const log = []
  const state = { failSettings: false }
  const db = {
    prepare(sql) {
      log.push(sql)
      const statement = raw.prepare(sql)
      const guard = () => { if (state.failSettings && /FROM settings/.test(sql)) throw new Error('synthetic database error') }
      return {
        get: async (params) => { guard(); return statement.get(params ?? {}) },
        all: async (params) => { guard(); return statement.all(params ?? {}) },
        run: async (params) => { const info = statement.run(params ?? {}); return { changes: info.meta?.changes ?? info.changes ?? 0 } },
      }
    },
    batch: (items) => raw.batch(items),
  }
  const overrides = {
    './db': { getDb: () => db }, '../lib/db': { getDb: () => db }, '../index': {},
    '../durable-objects/broadcastHub': { broadcast: async () => {} },
  }
  const cache = new Map()
  const auth = loadTs('lib/auth.ts', overrides, mutate, cache)
  const app = new Hono()
  app.get('/api/till', auth.requireAuth, (c) => c.json({ ok: true, id: c.get('user').id }))
  app.route('/api/auth/devices', loadTs('routes/devices.ts', overrides, mutate, cache).default)
  const pending = []
  const ctx = { waitUntil: (work) => { pending.push(Promise.resolve(work)) }, passThroughOnException() {} }
  const signIn = (token, { userId = 910, seenAgo = 0, createdAgo = 400 * DAY, lastSeen } = {}) => {
    const now = Date.now()
    raw.prepare(`INSERT INTO user_sessions (user_id, token_hash, device_name, created_at, expires_at, last_seen_at) VALUES (@userId, @hash, 'Till', @created, @expires, @seen)`)
      .run({ userId, hash: hash(token), created: sqlite(now - Math.max(createdAgo, seenAgo)), expires: new Date(now + 3650 * DAY).toISOString(), seen: lastSeen === undefined ? sqlite(now - seenAgo) : lastSeen })
  }
  const call = async (token, route = '/api/till', method = 'GET', body) => {
    log.length = 0
    const res = await app.request(route, {
      method, headers: { Cookie: `bos_session=${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
    }, ENV, ctx)
    const json = await res.json().catch(() => null)
    const statements = [...log]
    await Promise.all(pending.splice(0))
    return { status: res.status, json, statements }
  }
  const row = (token) => raw.prepare('SELECT * FROM user_sessions WHERE token_hash = @hash').get({ hash: hash(token) })
  const setLimit = (value) => raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('session_idle_days', @value)").run({ value: String(value) })
  return { state, signIn, call, row, setLimit, load: (rel) => loadTs(rel, overrides, mutate, cache) }
}

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

;(async () => {
  await check('30 days without use ends the sign-in, a minute less does not, and the ended row is closed', async () => {
    const w = world()
    w.signIn('unused', { seenAgo: 30 * DAY + MINUTE })
    w.signIn('almost', { seenAgo: 30 * DAY - MINUTE })
    const ended = await w.call('unused')
    assert.equal(ended.status, 401)
    assert.equal(ended.json.code, 'invalid_session', 'the page shows its normal sign-in screen')
    assert.notEqual(w.row('unused').revoked_at, null)
    assert.equal((await w.call('almost')).status, 200)
    assert.equal(w.row('almost').revoked_at, null)
    assert.ok(Date.parse(`${w.row('almost').last_seen_at.replace(' ', 'T')}Z`) > Date.now() - MINUTE, 'using it starts the count again')
  })

  await check('an ended sign-in does not come back when the limit is raised later', async () => {
    const w = world()
    w.setLimit(7)
    w.signIn('unused', { seenAgo: 8 * DAY })
    assert.equal((await w.call('unused')).status, 401)
    w.setLimit(90)
    assert.equal((await w.call('unused')).status, 401)
  })

  await check('nobody at work is signed out when the limit is lowered to its shortest', async () => {
    const w = world()
    w.signIn('till', { seenAgo: 20 * MINUTE })
    w.signIn('weekend', { seenAgo: 3 * DAY })
    assert.equal((await w.call('till')).status, 200)
    w.setLimit(7)
    assert.equal((await w.call('till')).status, 200)
    assert.equal((await w.call('weekend')).status, 200)
  })

  await check('a sign-in from before the rule goes on: only the time since its last use counts, not its age', async () => {
    const w = world()
    w.signIn('old', { createdAgo: 900 * DAY, seenAgo: 29 * DAY })
    assert.equal((await w.call('old')).status, 200)
  })

  await check('without a last use the sign-in time counts, and a time that cannot be read ends nothing', async () => {
    const w = world()
    w.signIn('never-seen', { lastSeen: null, createdAgo: 31 * DAY })
    w.signIn('odd', { lastSeen: 'not a time' })
    assert.equal((await w.call('never-seen')).status, 401)
    assert.equal((await w.call('odd')).status, 200)
  })

  await check('a sign-in in use reads nothing more than before; only a gap of a week asks for the setting, once', async () => {
    const w = world()
    w.signIn('till', { seenAgo: 20 * MINUTE })
    w.signIn('late', { seenAgo: 8 * DAY })
    const settingsReads = (result) => result.statements.filter((sql) => /FROM settings/.test(sql)).length
    assert.equal(settingsReads(await w.call('till')), 0)
    assert.equal(settingsReads(await w.call('late')), 1)
    const { SESSION_IDLE_CHOICES } = w.load('lib/sessionIdle.ts')
    const pinned = fs.readFileSync(path.join(SRC, 'lib/auth.ts'), 'utf8').match(/const SHORTEST_SESSION_IDLE_MS = (\d+) \* 24 \* 60 \* 60 \* 1000/)
    assert.equal(Number(pinned?.[1]), Math.min(...SESSION_IDLE_CHOICES), 'lib/auth.ts asks as early as the shortest choice')
  })

  await check('a failed read of the setting is an error, never a sign-out', async () => {
    const w = world()
    w.signIn('late', { seenAgo: 40 * DAY })
    w.state.failSettings = true
    assert.equal((await w.call('late')).status, 500)
    assert.equal(w.row('late').revoked_at, null)
  })

  await check('a stored value that is not one of the choices means 30 days', async () => {
    const w = world()
    for (const value of ['0', '1', '9999', 'never', '']) {
      w.setLimit(value)
      w.signIn(`a${value}`, { seenAgo: 29 * DAY })
      w.signIn(`b${value}`, { seenAgo: 31 * DAY })
      assert.equal((await w.call(`a${value}`)).status, 200, `29 days with "${value}"`)
      assert.equal((await w.call(`b${value}`)).status, 401, `31 days with "${value}"`)
    }
  })

  await check('an administrator changes it on its own route and the change is in the history; anybody else is refused', async () => {
    const w = world()
    w.signIn('admin', { userId: 911 })
    w.signIn('cashier')
    const route = '/api/auth/devices/session-idle'
    assert.equal((await w.call('cashier', route, 'PUT', { days: 90 })).status, 403)
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'session_idle_days'").get({}).n, 0)
    for (const days of [0, 1, 31, 365, 'never', null]) {
      const refused = await w.call('admin', route, 'PUT', { days })
      assert.deepEqual([refused.status, refused.json.code], [400, 'invalid_session_idle_days'], String(days))
    }
    assert.deepEqual((await w.call('admin', route, 'PUT', { days: 14 })).json, { idleDays: 14 })
    assert.deepEqual((await w.call('admin', route, 'PUT', { days: 14 })).json, { idleDays: 14 })
    const history = raw.prepare("SELECT user_id, old_value, new_value FROM audit_logs WHERE entity = 'settings'").all({})
    assert.equal(history.length, 1, 'saving the same value again adds no line')
    assert.equal(history[0].user_id, 911)
    assert.deepEqual([JSON.parse(history[0].old_value), JSON.parse(history[0].new_value)], [{ session_idle_days: 30 }, { session_idle_days: 14 }])
  })

  await check('the general settings route neither shows nor takes the key', async () => {
    const w = world()
    assert.equal(w.load('lib/settingsSensitive.ts').isSensitiveSettingKey('session_idle_days'), true)
    assert.match(fs.readFileSync(path.join(SRC, 'routes/settings.ts'), 'utf8'), /DEDICATED_ENDPOINT_SETTING_KEYS = new Set\(\[[^\]]*'session_idle_days'/)
  })

  await check('the panel lists only sign-ins that still work, and shows when each ends if nobody uses it', async () => {
    const w = world()
    w.setLimit(14)
    w.signIn('admin', { userId: 911 })
    w.signIn('used', { seenAgo: 2 * DAY })
    w.signIn('unused', { seenAgo: 15 * DAY })
    const { json } = await w.call('admin', '/api/auth/devices/sessions')
    assert.equal(json.idleDays, 14)
    assert.deepEqual(json.idleChoices, [7, 14, 30, 60, 90])
    assert.deepEqual(json.sessions.map((s) => s.user_id).sort(), [910, 911])
    const used = json.sessions.find((s) => s.user_id === 910)
    assert.ok(Math.abs(Date.parse(used.expires_at) - (Date.now() + 12 * DAY)) < 5000, used.expires_at)
    const { sessionEndsAt } = w.load('lib/sessionIdle.ts')
    const soon = new Date(Date.now() + DAY).toISOString()
    assert.equal(sessionEndsAt({ expires_at: soon, last_seen_at: sqlite(Date.now()), created_at: sqlite(Date.now()) }, 14), soon, 'an earlier own expiry stays')
  })

  await check('the daily clean-up removes unused sign-ins whose browser never came back, and no other', async () => {
    const w = world()
    w.signIn('used', { seenAgo: 29 * DAY })
    w.signIn('unused', { seenAgo: 31 * DAY })
    w.signIn('odd', { lastSeen: 'not a time' })
    const { maybeRunScheduledEphemeralRetention } = w.load('lib/ephemeralRetention.ts')
    const result = await maybeRunScheduledEphemeralRetention(ENV, 'auth')
    assert.equal(result.deleted.user_sessions, 1)
    assert.deepEqual([Boolean(w.row('used')), Boolean(w.row('unused')), Boolean(w.row('odd'))], [true, false, true])
  })

  await check('control: without the check in lib/auth.ts an unused browser is still signed in after a year', async () => {
    const w = world((text, rel) => {
      if (rel !== 'lib/auth.ts') return text
      const broken = text.replace('if (nowMs - lastUsedMs >= SHORTEST_SESSION_IDLE_MS)', 'if (false)')
      assert.notEqual(broken, text)
      return broken
    })
    w.signIn('unused', { seenAgo: 365 * DAY })
    assert.equal((await w.call('unused')).status, 200)
  })

  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1) }
  console.log('test-session-idle-limit-pure.cjs: all checks passed')
})()
