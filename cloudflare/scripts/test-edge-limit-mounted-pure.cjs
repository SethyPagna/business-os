'use strict'
// The flood limit in the whole Worker (src/index.ts over a real database; lib/edgeLimit.ts, the numbers of wrangler.toml). Every count below falls into one minute.
//   1. A refused request asks the database nothing, whatever it tries, also of a fresh copy of the Worker; the same request below the limit does.
//   2. One address, one minute: first a full website and used up customer sign-ins. Then forty tills go on, forty people sign in after fifteen wrong passwords.
//   3. A till whose session ended is told so by the app, with its old cookie and without one.
//   4. Telegram's and other machines' addresses have a count of their own that a shop never fills.
//   5. The secret PUBLIC_LIMIT_OFF takes the limit out.
//   6. The refusal is a clear answer, and the staff's pages have words for it in both languages.
//   7. Below the limit, a made-up cookie reads no settings at the start of a page.
// Run (from cloudflare/): node scripts/test-edge-limit-mounted-pure.cjs
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { bootBackendWorld, ORIGIN } = require('./harness/db_backend_world.cjs')

const ROOT = path.join(__dirname, '..')
const limitOf = (name) => Number(new RegExp(`name = "${name}"\\s+namespace_id = "\\d+"\\s+simple = \\{ limit = (\\d+)`).exec(fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8'))[1])
const LIMITS = { SIGN_IN_LIMITER: limitOf('SIGN_IN_LIMITER'), WEBSITE_LIMITER: limitOf('WEBSITE_LIMITER') }
const counter = (limit) => { const used = new Map(); return { async limit({ key }) { used.set(key, (used.get(key) ?? 0) + 1); return { success: used.get(key) <= limit } } } }
const spent = { limit: async () => ({ success: false }) }
const SHOP = '203.0.113.7', TELEGRAM = '149.154.167.220', WEBSITE = 'https://shop.example.test'

async function boot() {
  const world = await bootBackendWorld({ seed: true })
  const fresh = () => Object.assign(world.env, { SIGN_IN_LIMITER: counter(LIMITS.SIGN_IN_LIMITER), WEBSITE_LIMITER: counter(LIMITS.WEBSITE_LIMITER) })
  fresh()
  const ask = async (method, url, { body, cookie, ip = SHOP, host = ORIGIN } = {}) => {
    const response = await world.request(new Request(host + url, {
      method, headers: { 'CF-Connecting-IP': ip, 'content-type': 'application/json', origin: host, 'sec-fetch-site': 'same-origin', ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
    const text = await response.text()
    return { status: response.status, text, code: (() => { try { return JSON.parse(text).code } catch { return undefined } })(), retryAfter: response.headers.get('Retry-After'), setCookie: response.headers.get('set-cookie') }
  }
  const session = (name, expires = '2099-01-01T00:00:00.000Z') => {
    world.data.prepare("INSERT INTO user_sessions (user_id, token_hash, device_name, device_tz, expires_at, last_seen_at) VALUES (901, ?, 'Till', 'Asia/Phnom_Penh', ?, datetime('now'))")
      .run(crypto.createHash('sha256').update(name).digest('hex'), expires)
    return `bos_session=${name}`
  }
  const readsOf = async (run) => { const before = world.log.length; await run(); return world.log.length - before }
  return { world, fresh, ask, session, readsOf }
}

const refusedByLimit = (answer) => answer.status === 429 && answer.retryAfter === '60'
const LOGIN = (password, username = 'admin') => ['POST', '/api/auth/login', { body: { username, password } }]
const TRIES = [
  LOGIN('wrong'), ['POST', '/api/auth/otp/verify', { body: { userId: 1, token: '000000' } }], ['POST', '/api/auth/password-reset/email', { body: { identifier: 'admin' } }],
  ['POST', '/api/auth/password-reset/admin-request', { body: { identifier: 'admin' } }], ['POST', '/api/auth/password-reset/complete', { body: { token: 'x', password: 'y' } }],
  ['POST', '/api/auth/oauth/start', { body: { provider: 'google' } }], ['POST', '/api/portal/auth/signin', { body: { identifier: '012345678', password: 'wrong' } }], ['POST', '/api/portal/auth/signup', { body: {} }],
  ['GET', '/api/auth/bootstrap', {}], ['GET', '/api/auth/bootstrap', { cookie: 'bos_session=made-up' }], ['GET', '/api/organizations/bootstrap', {}], ['GET', '/api/organizations/search?q=a', { cookie: 'bos_session=made-up' }],
  ['GET', '/api/portal/bootstrap', {}], ['GET', '/api/portal/catalog/products/search?q=cream', {}], ['GET', '/api/products/search?q=cream', {}], ['POST', '/api/sales', { body: {} }],
  ['POST', '/api/telegram/webhook', { body: { update_id: 1 } }], ['POST', '/api/portal/telegram/webhook', { body: { update_id: 1 } }], ['POST', '/api/internal/database-copy/status', { body: {} }],
  ['HEAD', '/api/products/search?q=cream', {}], ['GET', '/api/products/search?q=cream', { cookie: 'theme=dark' }], ['POST', '/api/system/client-error', { body: { message: 'x' }, cookie: 'bos_session=made-up' }],
  ['POST', '/api/system/client-error', { body: { message: 'x' }, cookie: 'bos_session=made-up', host: WEBSITE }], ['GET', '/api/portal/bootstrap', { cookie: 'bos_session=made-up', host: WEBSITE }],
]
// What a page of the staff asks when it opens and while it sells.
const TILL = [['GET', '/api/auth/bootstrap'], ['GET', '/api/settings'], ['GET', '/api/branches'], ['GET', '/api/products/search?q=cream&page=1&pageSize=20'], ['GET', '/api/sales?page=1&pageSize=20'], ['GET', '/api/shifts/current'],
  ['GET', '/api/notifications/summary'], ['GET', '/api/runtime/version'], ['POST', '/api/sales', { body: {} }], ['POST', '/api/returns', { body: {} }]]

async function main() {
  const { world, fresh, ask, session, readsOf } = await boot()
  const silent = { error: console.error, warn: console.warn }
  console.error = () => {}; console.warn = () => {}

  Object.assign(world.env, { SIGN_IN_LIMITER: spent, WEBSITE_LIMITER: spent })
  const asked = world.fetched.length
  for (const [method, url, options] of TRIES) {
    await world.restart()
    let answer
    const reads = await readsOf(async () => { for (let i = 0; i < 20; i += 1) answer = await ask(method, url, options) })
    assert.ok(refusedByLimit(answer), `${method} ${url}: refused above the limit, got ${answer.status}`)
    assert.equal(reads, 0, `${method} ${url}: twenty refused requests asked the database ${reads} times`)
  }
  assert.equal(world.fetched.length, asked, 'and nobody outside')
  fresh()
  const admitted = await readsOf(() => ask(...LOGIN('wrong')))
  assert.ok(admitted > 0, 'control: a try below the limit asks the database')
  console.log(`ok  ${TRIES.length} kinds of tries: a refused one asks the database nothing (below the limit a wrong password asks it ${admitted} times)`)

  const visits = LIMITS.WEBSITE_LIMITER / 8
  for (let visitor = 0; visitor < visits; visitor += 1) for (let call = 0; call < 8; call += 1) {
    const answer = await ask('GET', '/api/portal/not-an-address')
    assert.notEqual(answer.status, 429, `visitor ${visitor + 1} behind one phone network`)
  }
  assert.ok(refusedByLimit(await ask('GET', '/api/portal/bootstrap')), 'control: now the website of this address is full')
  for (let i = 0; i <= LIMITS.SIGN_IN_LIMITER; i += 1) await ask('POST', '/api/portal/auth/signin', { body: {} })
  assert.ok(refusedByLimit(await ask('POST', '/api/portal/auth/signin', { body: {} })), "control: and so are the customers' sign-ins")
  const tills = Array.from({ length: 40 }, (_, i) => session(`till-${i + 1}`))
  for (const cookie of tills) for (const [method, url, options] of TILL) {
    const answer = await ask(method, url, { ...options, cookie })
    assert.ok(answer.status !== 429 && answer.status !== 401 && answer.status < 500, `${cookie}: ${method} ${url} answered ${answer.status} ${answer.text.slice(0, 120)}`)
  }
  for (let i = 0; i < 15; i += 1) assert.equal((await ask(...LOGIN('wrong', `staff-${i}`))).status, 401, 'a wrong password is still answered as one')
  for (let person = 0; person < 40; person += 1) {
    const page = await ask('GET', '/api/auth/bootstrap')
    assert.notEqual(page.status, 429, `the sign-in page of person ${person + 1}`)
    const answer = await ask(...LOGIN(world.adminPassword))
    assert.ok(answer.status === 200 && answer.setCookie, `person ${person + 1} signs in: ${answer.status} ${answer.text.slice(0, 160)}`)
  }
  console.log(`ok  one address in one minute: ${visits} visitors pass, then the website is full; forty tills sell on, forty people sign in after fifteen wrong passwords`)

  fresh()
  const ended = Array.from({ length: 40 }, (_, i) => session(`ended-${i + 1}`, '2020-01-01T00:00:00.000Z'))
  for (const cookie of [...ended, ...Array(40).fill(undefined)]) for (const [method, url, options] of TILL) {
    const answer = await ask(method, url, { ...options, cookie })
    assert.notEqual(answer.status, 429, `a till without a session: ${method} ${url}`)
    if (url.startsWith('/api/sales')) assert.equal(answer.status, 401, 'and it is told to sign in')
  }
  console.log('ok  eighty tills that lost their session at once are told to sign in, not to wait')

  fresh()
  for (let i = 0; i < 1_500; i += 1) assert.notEqual((await ask('POST', i % 2 ? '/api/telegram/webhook' : '/api/portal/telegram/webhook', { ip: TELEGRAM, body: { update_id: i } })).status, 429, 'an update of Telegram')
  for (let i = 0; i < LIMITS.WEBSITE_LIMITER + 5; i += 1) await ask('POST', '/api/telegram/webhook', { body: { update_id: i } })
  assert.ok(refusedByLimit(await ask('POST', '/api/telegram/webhook', { body: {} })), 'control: a stranger who floods that address is refused')
  assert.notEqual((await ask('POST', '/api/telegram/webhook', { ip: TELEGRAM, body: {} })).status, 429, 'and Telegram is not')
  console.log('ok  1,500 updates of one Telegram address in a minute pass, also while a stranger floods the same address')

  Object.assign(world.env, { SIGN_IN_LIMITER: spent, WEBSITE_LIMITER: spent })
  for (const text of ['1', 'off', '0', 'false']) {
    world.env.PUBLIC_LIMIT_OFF = text
    for (const [method, url, options] of TRIES) assert.ok(!refusedByLimit(await ask(method, url, options)), `${method} ${url}: the limit is off with "${text}"`)
  }
  delete world.env.PUBLIC_LIMIT_OFF
  assert.ok(refusedByLimit(await ask('GET', '/api/portal/bootstrap')), 'and on again')
  for (const name of ['SIGN_IN_LIMITER', 'WEBSITE_LIMITER']) delete world.env[name]
  for (const [method, url, options] of TRIES) assert.ok(!refusedByLimit(await ask(method, url, options)), `${method} ${url}: a client without the two limits works as before`)
  console.log('ok  the secret PUBLIC_LIMIT_OFF takes the limit out')

  Object.assign(world.env, { SIGN_IN_LIMITER: spent, WEBSITE_LIMITER: spent })
  for (const [method, url, options] of TRIES) if (method !== 'HEAD') assert.equal((await ask(method, url, options)).code, 'request_rate_limited', `${method} ${url}`)
  for (const pack of ['en', 'km']) {
    const words = JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'frontend', 'src', 'lang', `${pack}.json`), 'utf8'))
    assert.ok(words.request_rate_limited, `${pack} has the words`)
  }
  console.log('ok  every refusal carries the code the pages have words for, in both languages')

  fresh()
  const start = async (cookie) => { const from = world.log.length; const answer = await ask('GET', '/api/auth/bootstrap', { cookie }); await new Promise((done) => setTimeout(done, 100)) /* a 401 does not wait for the other read */; return { answer, read: world.log.slice(from).filter((entry) => /\bsettings\b/.test(entry.sql ?? '')) } }
  const stranger = await start('bos_session=made-up'), till = await start(tills[0])
  assert.equal(stranger.answer.status, 401)
  assert.equal(till.answer.status, 200)
  assert.ok(Object.keys(JSON.parse(till.answer.text).settings).length > 3, 'a till still gets its settings')
  assert.deepEqual([stranger.read.length, till.read.length], [1, 1], 'one statement each')
  const rowsOf = ({ sql, values }) => world.data.prepare(sql).all(...values).length
  assert.equal(rowsOf(stranger.read[0]), 0, 'the settings a made-up cookie reads')
  assert.equal(rowsOf(till.read[0]), world.data.prepare('SELECT COUNT(*) AS n FROM settings').get().n, 'a till reads each of them once')
  const plan = world.data.prepare(`EXPLAIN QUERY PLAN ${stranger.read[0].sql}`).all(...stranger.read[0].values).map((row) => row.detail)
  assert.match(plan[0], /^SEARCH s USING .*INDEX \S*token_hash/, `the session comes first: ${plan.join(' | ')}`)
  console.log('ok  below the limit, a made-up cookie reads no settings at the start of a page')
  Object.assign(console, silent)
  world.close()
  console.log('PASS test-edge-limit-mounted-pure')
}

main().catch((error) => { process.stderr.write(`${error?.stack || error}\n`); process.exitCode = 1 })
