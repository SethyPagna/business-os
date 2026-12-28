'use strict'
// The whole Worker with Telegram sign-in set up, on in-memory SQLite with every migration. The test plays both people: browsers with
// their own cookies on the shop's host, and Telegram calling the webhook on the staff host. Nothing leaves this process.
const { DatabaseSync } = require('node:sqlite')
const { loadAll } = require('./load_migrations.cjs')
const { workerScript, d1, memoryKv, memoryR2, memoryCaches, durableObject } = require('./inventory-check-whole-worker.cjs')

const SHOP_URL = 'https://shop.example.test'
const STAFF_URL = 'https://admin.example.test'
const WEBHOOK = '/api/portal/telegram/webhook'
const TELEGRAM_IP = '149.154.167.220'
const SETUP = {
  PORTAL_ABUSE_HMAC_SECRET: 'NOT-A-REAL-portal-value-of-32-chars-or-more',
  PORTAL_TELEGRAM_BOT_TOKEN: '123456:TEST',
  PORTAL_TELEGRAM_WEBHOOK_SECRET: 'NOT-A-REAL-webhook-value-of-32-chars-or-more',
  PORTAL_TELEGRAM_BOT_USERNAME: 'example_test_bot',
}
const SWITCH = 'customer_portal_telegram_signin_enabled'

let template = null
let seeded = false
function openDatabase() {
  if (template) return template
  template = new DatabaseSync(':memory:')
  template.exec('PRAGMA foreign_keys = OFF')
  for (const sql of loadAll()) template.exec(sql)
  template.exec('PRAGMA foreign_keys = ON')
  template.limits.exprDepth = 100
  return template
}

// `edits` plants a fault in the source ({ 'lib/x.ts': [[from, to]] }), so a test can show that it turns red.
// `sourceRoot` runs another checkout's Worker (its cloudflare folder) in this world.
async function createSigninWorld(edits = {}, sourceRoot = undefined) {
  const script = await workerScript(edits, sourceRoot)
  const raw = openDatabase()

  function start({ setup = SETUP, switchValue = 'true', settings = {} } = {}) {
    const put = raw.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    put.run('business_name', 'Example Shop')
    if (switchValue !== null) put.run(SWITCH, switchValue)
    for (const [key, value] of Object.entries(settings)) put.run(key, value)

    const logs = []
    const keep = (...parts) => logs.push(parts.map((part) => (part && part.stack) || String(part)).join(' '))
    const mod = { exports: {} }
    const noNetwork = async () => { throw new TypeError('fetch failed: this world has no network') }
    script.runInThisContext()(mod.exports, require, mod, (fn, ms, ...args) => setTimeout(fn, ms > 1000 ? ms : 0, ...args), memoryCaches(), noNetwork,
      { log: keep, info: keep, debug: keep, warn: keep, error: keep })
    const calls = []
    const world = { raw, calls, logs, failNext: null } // failNext: the next call holding this text fails, as if the database were gone
    const database = countCalls(d1(raw), calls, world)
    const env = {
      DB: database, CACHE: memoryKv(), ASSETS: memoryR2(), BROADCAST_HUB: durableObject(), SYNC_UPLOADS: durableObject(),
      PLAN_TIER: 'paid', BUSINESS_OS_PUBLIC_URL: SHOP_URL, BUSINESS_OS_ADMIN_URL: STAFF_URL,
      BUSINESS_OS_ADMIN_PASSWORD: 'NOT-A-REAL-first-password-1', EPOCH_SETTLE_MS: '0', ...setup,
    }
    world.env = env

    world.send = async (url, { method = 'GET', headers = {}, body } = {}) => {
      const waits = []
      const response = await mod.exports.default.fetch(new Request(url, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }),
        env, { waitUntil: (p) => { waits.push(Promise.resolve(p).catch(() => {})) }, passThroughOnException() {} })
      const text = await response.text()
      while (waits.length) await waits.shift()
      let json = null
      try { json = JSON.parse(text) } catch { /* not JSON */ }
      return { status: response.status, text, json, headers: [...response.headers].sort(), cookies: response.headers.getSetCookie(), header: (name) => response.headers.get(name) }
    }
    world.browser = () => browser(world)
    world.telegram = (update, { ip = TELEGRAM_IP, secret = SETUP.PORTAL_TELEGRAM_WEBHOOK_SECRET, host = STAFF_URL, method = 'POST', headers = {} } = {}) => world.send(`${host}${WEBHOOK}`, {
      method, body: method === 'GET' ? undefined : update,
      headers: { 'content-type': 'application/json', ...(ip ? { 'cf-connecting-ip': ip } : {}), ...(secret === null ? {} : { 'x-telegram-bot-api-secret-token': secret }), ...headers },
    })
    world.rows = (sql, ...bind) => raw.prepare(sql).all(...bind).map((row) => ({ ...row }))
    /** What `fn` asked the database: its calls with their statements, and the rows it changed in any table. */
    world.measure = async (fn) => {
      const from = calls.length
      const written = raw.prepare('SELECT total_changes() AS n').get().n
      const value = await fn()
      return { value, calls: calls.slice(from), written: raw.prepare('SELECT total_changes() AS n').get().n - written }
    }
    return world
  }

  // A new shop's first request writes its organization, branches and first administrator; done once, so later runs count only their own rows.
  if (!seeded) { await start({ switchValue: null }).send(`${SHOP_URL}/api/portal/config`); seeded = true }

  /** Everything `fn` does is taken back afterwards; every run is a fresh Worker with empty memory. */
  return {
    async run(fn, options) {
      raw.exec('BEGIN')
      const realNow = Date.now
      try {
        const world = start(options)
        world.later = (seconds) => { const at = Date.now; Date.now = () => at() + seconds * 1000 }
        return await fn(world)
      } finally {
        Date.now = realNow
        if (raw.isTransaction) raw.exec('ROLLBACK')
      }
    },
  }
}

// One entry per call to the database: the statements it carried.
function countCalls(database, calls, world) {
  const own = new Map()
  const fails = (statements) => {
    if (!world.failNext || !statements.some((sql) => sql.includes(world.failNext))) return
    world.failNext = null
    throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.') // lib/db.ts does not try this one again
  }
  const wrap = (statement, sql) => {
    const once = (method) => async (...args) => { calls.push([sql]); fails([sql]); return statement[method](...args) }
    const wrapped = { bind: (...values) => wrap(statement.bind(...values), sql), all: once('all'), run: once('run'), first: once('first'), raw: once('raw') }
    own.set(wrapped, { statement, sql })
    return wrapped
  }
  const counted = {
    prepare: (sql) => wrap(database.prepare(sql), sql),
    async batch(statements) {
      const inner = statements.map((each) => own.get(each))
      calls.push(inner.map((each) => each.sql))
      fails(inner.map((each) => each.sql))
      return database.batch(inner.map((each) => each.statement))
    },
    exec: (sql) => { calls.push([sql]); return database.exec(sql) },
    withSession: () => counted,
  }
  return counted
}

// A customer's browser on the shop's website: keeps cookies as a browser does (a path, an end), and marks its requests as its own site's.
function browser(world) {
  const jar = new Map()
  const cookieFor = (path) => [...jar].filter(([, cookie]) => path.startsWith(cookie.path)).map(([name, cookie]) => `${name}=${cookie.value}`).join('; ')
  const request = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const cookie = cookieFor(path)
    const answer = await world.send(`${SHOP_URL}${path}`, {
      method, body, headers: { origin: SHOP_URL, 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': '203.0.113.7', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers },
    })
    for (const line of answer.cookies) {
      const [pair, ...attributes] = line.split('; ')
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]
      const path = (attributes.find((each) => /^path=/i.test(each)) || 'Path=/').slice(5)
      if (!value || attributes.some((each) => /^max-age=0$/i.test(each))) jar.delete(name)
      else jar.set(name, { value, path })
    }
    return answer
  }
  const self = {
    jar, request,
    get: (path) => request(path),
    post: (path, body = {}, options = {}) => request(path, { method: 'POST', body, ...options }),
    start: async (fields = {}) => { self.started = (await self.post('/api/portal/auth/telegram/start', { acceptTerms: true, ageConfirmed: true, locale: 'en', ...fields })).json; return self.started },
    poll: async (token = self.started.token, attempt = 0) => (await self.post('/api/portal/auth/telegram/poll', { token, attempt })).json,
    me: async () => (await self.get('/api/portal/auth/me')).json,
  }
  return self
}

// What Telegram sends for one person. `from` is their Telegram number.
function person(id, { first_name = 'Test', last_name, language_code = 'en' } = {}) {
  const from = { id, is_bot: false, first_name, ...(last_name ? { last_name } : {}), language_code }
  const chat = { id, type: 'private', first_name }
  let update = 1000
  const message = (fields) => ({ update_id: (update += 1), message: { message_id: update, date: 1, from, chat, ...fields } })
  return {
    id, message,
    presses: (token) => message({ text: `/start ${token}` }),
    writes: (text) => message({ text }),
    shares: (phone, userId = id) => message({ contact: { phone_number: phone, first_name, ...(userId === null ? {} : { user_id: userId }) } }),
    taps: (data) => ({ update_id: (update += 1), callback_query: { id: `cb-${update}`, from, chat_instance: '1', data, message: { message_id: 5, date: 1, chat, text: 'asked' } } }),
  }
}

module.exports = { createSigninWorld, person, SETUP, SWITCH, SHOP_URL, STAFF_URL, WEBHOOK, TELEGRAM_IP }
