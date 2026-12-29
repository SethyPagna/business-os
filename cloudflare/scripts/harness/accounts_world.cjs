'use strict'
// Three accounts on every migration, with the real routes/users.ts, auth.ts, devices.ts and lib/auth.ts, and real cookies: OWNER and SECOND are
// administrators, CASHIER is an employee; each is signed in on an approved phone. reset() starts over.
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const bcrypt = require('bcryptjs')
const { openDb } = require('./d1compat.cjs')
const { loadAll } = require('./load_migrations.cjs')
const { transpileOnce } = require('./transpile_once.cjs')

const OWNER = 901, SECOND = 902, CASHIER = 903, PASSWORD = 'owner-password-1', NEW = 'a-long-enough-pass-9', HASH = bcrypt.hashSync(PASSWORD, 4)
globalThis.fetch = async () => new Response('', { status: 404 }) // the list of leaked passwords
const loadRoutes = () => {
  const overrides = {
    '../lib/db': { getDb: () => db }, './db': { getDb: () => db },
    '../durable-objects/broadcastHub': { broadcast: async () => {}, endLiveConnections: async () => {} },
    '../lib/verification': { consumePasswordResetLink: async () => ({ ok: true, userId: CASHIER }), issuePasswordResetLink: async () => ({ issued: false }), normalizeEmail: String, isEmailConfigured: () => false },
  }
  const cache = new Map()
  const load = (rel) => {
    if (cache.has(rel)) return cache.get(rel).exports
    const mod = { exports: {} }, file = path.join(__dirname, '..', '..', 'src', rel)
    cache.set(rel, mod)
    new Function('require', 'module', 'exports', transpileOnce(fs.readFileSync(file, 'utf8'), file))((request) => {
      if (Object.hasOwn(overrides, request)) return overrides[request]
      if (!request.startsWith('.')) return require(request)
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
      return load(next.endsWith('.ts') ? next : `${next}.ts`)
    }, mod, mod.exports)
    return mod.exports
  }
  return { users: load('routes/users.ts').default, auth: load('routes/auth.ts').default, devices: load('routes/devices.ts').default }
}

let raw
// `world.meanwhile`: what somebody else saves in the moment before the next write. `world.answerLost`: the next batch is saved, its answer is lost and
// lib/db.ts sends it again.
const world = { meanwhile: null, get raw() { return raw } }
const between = () => { const sql = world.meanwhile; world.meanwhile = null; if (sql) raw.exec(sql) }
const db = {
  prepare: (sql) => {
    const s = raw.prepare(sql)
    return { get: async (p) => s.get(p), all: async (p) => s.all(p), run: async (p) => { between(); const r = s.run(p); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } } }
  },
  batch: async (items) => { between(); const again = world.answerLost; world.answerLost = false; if (again) await raw.batch(items); return raw.batch(items) }, exec: async (sql) => raw.exec(sql),
}
const { users, auth, devices } = loadRoutes()
const token = (id) => `always.${id}`
const get = (sql, params = {}) => raw.prepare(sql).get(params)
const row = (id) => get('SELECT * FROM users WHERE id = @id', { id })
const signedIn = (id) => Number(get('SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = @id AND revoked_at IS NULL', { id }).n)
async function send(app, method, url, body, actor = OWNER) {
  const later = []
  const res = await app.request(url, {
    method, headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'CF-Connecting-IP': '203.0.113.9', ...(actor ? { Cookie: `bos_session=${token(actor)}` } : {}) }, body: JSON.stringify(body || {}),
  }, { DB: raw, CACHE: { get: async () => null, put: async () => {}, delete: async () => {} }, APP_ENCRYPTION_KEY: 'd'.repeat(64) }, { waitUntil: (p) => later.push(p), passThroughOnException() {} })
  await Promise.allSettled(later)
  return { status: res.status, body: await res.json().catch(() => null) }
}
const edit = (id, changes) => {
  const { username, name, email, phone, role_id, is_active, permissions, updated_at } = row(id)
  return send(users, 'PUT', `/users/${id}`, { username, name, email, phone, role_id, is_active, permissions: JSON.parse(permissions || '{}'), expectedUpdatedAt: updated_at, ...changes })
}

function reset() {
  raw = openDb(loadAll()); world.meanwhile = null
  const role = (code) => get('SELECT id FROM roles WHERE code = @code', { code }).id
  raw.exec("INSERT OR IGNORE INTO roles(name,code,permissions,is_system) VALUES('Admin','admin','{\"all\":true}',1),('Employee','employee','{\"sales\":true}',0)")
  raw.exec("INSERT INTO roles(id,name,code,permissions,is_system) VALUES(77,'Team leader',NULL,'{\"sales\":true}',0),(78,'Owners',NULL,'{\"all\":true}',0)")
  for (const [id, username, roleId] of [[OWNER, 'owner', role('admin')], [SECOND, 'second', role('admin')], [CASHIER, 'cashier', role('employee')]]) {
    raw.prepare(`INSERT INTO users(id,username,name,password,role_id,permissions,is_active,otp_enabled,updated_at) VALUES(@id,@username,@username,@password,@roleId,'{}',1,1,'2026-12-01 08:00:00')`).run({ id, username, password: HASH, roleId })
    raw.prepare(`INSERT INTO trusted_devices(id,user_id,device_id,device_name,status) VALUES(@id,@id,@device,'Phone','approved')`).run({ id, device: `phone-${id}` })
    raw.prepare(`INSERT INTO user_sessions(user_id,token_hash,device_id,expires_at,last_seen_at) VALUES(@id,@hash,@device,'2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP)`)
      .run({ id, hash: createHash('sha256').update(token(id)).digest('hex'), device: `phone-${id}` })
  }
}

module.exports = Object.assign(world, { OWNER, SECOND, CASHIER, PASSWORD, NEW, HASH, users, auth, devices, get, row, signedIn, send, edit, reset })
