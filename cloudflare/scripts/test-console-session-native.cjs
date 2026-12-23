// Console sessions and writes: age and idle limits, sign out, own-page writes only, the token
// header, GET changes nothing, and the fresh code later slices ask. Run: node scripts/test-console-session-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { Hono } = require('hono')
const { createConsole, suite } = require('../console/test/harness.cjs')

const { check, mutant, run } = suite()
const SESSION = 'console/src/session.ts'
const HOUR = 60 * 60 * 1000

async function signedIn(options) {
  const t = createConsole(options)
  await t.setup()
  const b = t.browser()
  const res = await t.signIn(b)
  assert.equal(res.status, 200, res.text)
  return { t, b, token: res.body.token, header: { headers: { 'X-Console-Token': res.body.token } } }
}
const age = (t, column, ms) => t.db.prepare(`UPDATE sessions SET ${column} = ?`).run(Date.now() - ms)

async function endsByAge(options) {
  const { t, b } = await signedIn(options)
  age(t, 'created_at', 12 * HOUR - 60000)
  assert.equal((await b.get('/api/me')).status, 200)
  age(t, 'created_at', 12 * HOUR + 1000)
  assert.equal((await b.get('/api/me')).status, 401)
}
check('a session ends after twelve hours', endsByAge)
mutant('age is not checked', { file: SESSION, find: 'now - row.created_at >= SESSION_MAX_MS || ', replace: '' }, endsByAge)

async function endsWhenUnused(options) {
  const { t, b, header } = await signedIn(options)
  age(t, 'last_used_at', HOUR - 60000)
  assert.equal((await b.post('/api/session/touch', {}, header)).status, 200)
  assert.ok(Date.now() - t.rows('SELECT last_used_at FROM sessions')[0].last_used_at < 5000, 'use renews it')
  age(t, 'last_used_at', HOUR + 1000)
  assert.equal((await b.get('/api/me')).status, 401)
  assert.equal((await b.post('/api/session/touch', {}, header)).status, 401, 'an ended session cannot be revived')
}
check('a session ends after one hour unused', endsWhenUnused)
mutant('idleness is not checked', { file: SESSION, find: ' || now - row.last_used_at >= SESSION_IDLE_MS', replace: '' }, endsWhenUnused)

async function signOut(options) {
  const { t, b, header } = await signedIn(options)
  const other = t.browser('198.51.100.4')
  await t.signIn(other)
  const cookie = `__Host-flexos_console=${b.jar.get('__Host-flexos_console')}`
  assert.equal((await b.post('/api/signout', {}, header)).status, 200)
  assert.equal((await t.browser().get('/api/me', { rawCookie: cookie })).status, 401, 'the old cookie is dead on the server')
  assert.equal((await other.get('/api/me')).status, 200, 'one sign-out leaves the others')
  assert.equal(t.rows("SELECT * FROM audit_log WHERE event = 'signout'").length, 1)
}
check('sign out ends this session only', signOut)
mutant('sign out only clears the cookie', { file: SESSION, find: "{ sql: 'DELETE FROM sessions WHERE id = @id', params: { id } }", replace: "{ sql: 'SELECT @id', params: { id } }" }, signOut)

async function signOutEverywhere(options) {
  const { t, b, header } = await signedIn(options)
  const other = t.browser('198.51.100.4')
  await t.signIn(other)
  assert.equal((await b.post('/api/signout-all', {}, header)).status, 200)
  assert.equal((await other.get('/api/me')).status, 401)
  assert.equal((await b.get('/api/me')).status, 401)
  assert.equal(t.rows('SELECT * FROM sessions').length, 0)
  assert.equal(t.rows("SELECT * FROM audit_log WHERE event = 'signout_everywhere'").length, 1)
}
check('sign out everywhere ends every session', signOutEverywhere)
mutant('everywhere means here', { file: SESSION, find: "everywhere ? { sql: 'DELETE FROM sessions' }", replace: "everywhere ? { sql: 'DELETE FROM sessions WHERE id = @id', params: { id } }" }, signOutEverywhere)

async function foreignWrites(options) {
  const { t, b, header } = await signedIn(options)
  const cases = [
    { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    { Origin: 'https://evil.example', 'Sec-Fetch-Site': null },
    { Origin: null, 'Sec-Fetch-Site': null },
    { Origin: 'null' },
    { 'Sec-Fetch-Site': 'same-site' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { 'Sec-Fetch-Site': 'none' },
  ]
  for (const headers of cases) {
    for (const url of ['/api/signout-all', '/api/signin', '/api/setup/start']) {
      const res = await b.post(url, {}, { headers: { ...header.headers, ...headers } })
      assert.equal(res.status, 403, `${url} ${JSON.stringify(headers)}`)
      assert.equal(res.body.code, 'cross_origin_write_refused')
    }
  }
  assert.equal(t.rows('SELECT * FROM sessions').length, 1)
}
check('a write from another origin or a sibling site is refused', foreignWrites)
mutant('same-site is trusted', { file: 'console/src/index.ts', find: "site !== 'same-origin')", replace: "site !== 'same-origin' && site !== 'same-site')" }, foreignWrites)
mutant('the Origin header is not compared', { file: 'console/src/index.ts', find: "c.req.header('origin') !== new URL(c.req.url).origin ||", replace: 'false ||' }, foreignWrites)

async function tokenHeader(options) {
  const { t, b, token } = await signedIn(options)
  for (const headers of [{}, { 'X-Console-Token': 'a'.repeat(64) }, { 'X-Console-Token': token.slice(1) }]) {
    for (const url of ['/api/signout', '/api/signout-all', '/api/session/touch']) {
      const res = await b.post(url, {}, { headers })
      assert.equal(res.status, 403)
      assert.equal(res.body.code, 'token_refused')
    }
  }
  assert.equal(t.rows('SELECT * FROM sessions').length, 1)
}
check('a signed-in write without the session token header is refused', tokenHeader)
mutant('the token is not compared', { file: SESSION, find: 'if (!constantTimeEqual(sent', replace: 'if (false && !constantTimeEqual(sent' }, tokenHeader)

async function getsChangeNothing(options) {
  const { t, b } = await signedIn(options)
  t.log.length = 0
  const before = JSON.stringify(t.rows('SELECT * FROM sessions'))
  for (const url of ['/', '/signin', '/home', '/setup', '/api/me', '/app.js', '/console-id.txt', '/api/signout', '/api/signout-all']) await b.get(url)
  assert.deepEqual(t.log.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)), [])
  assert.equal(JSON.stringify(t.rows('SELECT * FROM sessions')), before)
}
check('GET never changes anything', getsChangeNothing)
mutant('a read renews the session', { file: 'console/src/index.ts', find: "  const owner = await getDb(c.env).prepare('SELECT username", replace: "  await getDb(c.env).prepare('UPDATE sessions SET last_used_at = 1').run()\n  const owner = await getDb(c.env).prepare('SELECT username" }, getsChangeNothing)

async function freshCode(options) {
  const { t, b, header } = await signedIn(options)
  const { requireSession, requireRecentCode } = t.load(SESSION)
  const later = new Hono()
  later.post('/publish', requireSession, async (c) => (await requireRecentCode(c)) || c.json({ ok: true }))
  const publisher = t.browser('203.0.113.10', later)
  for (const [k, v] of b.jar) publisher.jar.set(k, v)
  // The same stolen session with the known-browser cookie left out, from another network.
  const bare = t.browser('198.51.100.200', later)
  bare.jar.set('__Host-flexos_console', b.jar.get('__Host-flexos_console'))
  const publish = (code, who = publisher) => who.post('/publish', {}, { headers: { ...header.headers, ...(code ? { 'X-Console-Code': code } : {}) } })
  t.freshStep()
  assert.equal((await publish()).body.code, 'code_required')
  assert.equal((await publish(t.wrongCode())).body.code, 'code_wrong')
  const code = t.totp()
  assert.equal((await publish(code)).status, 200)
  assert.equal((await publish(code)).body.code, 'code_wrong', 'a spent code does not publish twice')
  assert.equal((await publish(t.wrongCode(), bare)).body.code, 'code_wrong')
  assert.equal((await publish(t.wrongCode())).body.code, 'code_wrong')
  const fifth = await publish(t.wrongCode(), bare)
  assert.equal(fifth.status, 401, 'the fifth wrong code ends the session, with or without the cookie')
  t.freshStep()
  assert.equal((await publish(t.totp())).status, 401)
  assert.equal(t.rows('SELECT * FROM sessions').length, 0)
  assert.equal(t.rows("SELECT * FROM audit_log WHERE event = 'code_fail'").length, 5)
  assert.equal(t.rows("SELECT * FROM audit_log WHERE event = 'session_ended_wrong_codes'").length, 1)
}
check('requireRecentCode asks a fresh code, once, and ends the session at the fifth wrong one', freshCode)
mutant('a code is not spent', { file: SESSION, find: 'AND last_totp_step < @step', replace: '' }, freshCode)
mutant('code guesses are not counted', { file: SESSION, find: 'SET wrong_codes = wrong_codes + 1', replace: 'SET wrong_codes = wrong_codes' }, freshCode)

async function parallelCodes(options) {
  const { t, b, header } = await signedIn(options)
  const { requireSession, requireRecentCode } = t.load(SESSION)
  const later = new Hono()
  later.post('/publish', requireSession, async (c) => (await requireRecentCode(c)) || c.json({ ok: true }))
  const publisher = t.browser('203.0.113.10', later)
  for (const [k, v] of b.jar) publisher.jar.set(k, v)
  const answers = await Promise.all(Array.from({ length: 12 }, () => publisher.post('/publish', {}, { headers: { ...header.headers, 'X-Console-Code': t.wrongCode() } })))
  assert.ok(answers.filter((r) => r.body.code === 'code_wrong').length <= 5, 'no more than five guesses are answered')
  assert.equal(t.rows("SELECT * FROM audit_log WHERE event = 'code_fail'").length, 5)
}
check('parallel guesses cannot pass the fifth', parallelCodes)
mutant('the count is not limited', { file: SESSION, find: 'AND wrong_codes < @max', replace: 'AND @max IS @max' }, parallelCodes)

async function resetDuringFreshCode(options) {
  const { t, b, header } = await signedIn(options)
  const { requireSession, requireRecentCode } = t.load(SESSION)
  const later = new Hono()
  later.post('/publish', requireSession, async (c) => (await requireRecentCode(c)) || c.json({ ok: true }))
  const thief = t.browser('203.0.113.10', later)
  for (const [k, v] of b.jar) thief.jar.set(k, v)
  t.freshStep()
  const code = t.totp(1)
  t.log.hold = {
    on: /SET last_totp_step = \?/,
    fn: async () => {
      t.env.SETUP_CODE = 'a-new-setup-code-0123456789abcdef'
      await t.setup(t.browser('192.0.2.1'))
      t.db.exec('UPDATE owner_account SET last_totp_step = 0')
    },
  }
  const res = await thief.post('/publish', {}, { headers: { ...header.headers, 'X-Console-Code': code } })
  assert.equal(t.log.hold, null, 'the request reached its write')
  assert.notEqual(res.status, 200, res.text)
}
check('a fresh code checked before a reset is refused after it', resetDuringFreshCode)
mutant('the spend does not check it is still the same key', { file: SESSION, find: 'AND totp_secret = @seen', replace: 'AND @seen IS @seen' }, resetDuringFreshCode)

run()
