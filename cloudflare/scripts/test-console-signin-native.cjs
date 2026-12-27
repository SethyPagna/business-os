// Console sign-in: password and code every time, a code and a recovery code once only, one
// answer and the same work for a known and an unknown name. Run: node scripts/test-console-signin-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { createConsole, suite } = require('../console/test/harness.cjs')

const { check, mutant, run } = suite()
const SIGNIN = 'console/src/signin.ts'

async function ready(options) {
  const t = createConsole(options)
  await t.setup()
  t.db.exec('DELETE FROM audit_log')
  return t
}
const noSession = (t) => assert.equal(t.rows('SELECT * FROM sessions').length, 0)

async function fullSignIn(options) {
  const t = await ready(options)
  const b = t.browser()
  const res = await t.signIn(b)
  assert.equal(res.status, 200, res.text)
  const cookie = res.cookies.find((c) => c.startsWith('__Host-flexos_console='))
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) assert.ok(cookie.includes(flag), `${flag} missing`)
  assert.ok(!/Domain=/i.test(cookie))
  const token = b.jar.get('__Host-flexos_console')
  const stored = t.rows('SELECT token_hash FROM sessions')
  assert.equal(stored.length, 1)
  assert.ok(stored[0].token_hash !== token && stored[0].token_hash.length === 64)
  const me = await b.get('/api/me')
  assert.equal(me.body.username, 'owner')
  assert.equal(me.body.token, res.body.token)
  assert.deepEqual(t.rows('SELECT event, detail FROM audit_log').map((r) => ({ ...r })), [{ event: 'signin_ok', detail: 'code' }])
}
check('password and code sign in, with the session cookie flags', fullSignIn)
mutant('the raw token is stored', { file: SIGNIN, find: 'params: { hash: await sha256Hex(token), now', replace: 'params: { hash: token, now' }, fullSignIn)

async function wrongPassword(options) {
  const t = await ready(options)
  const res = await t.signIn(t.browser(), { password: 'not-the-password-1' })
  assert.equal(res.status, 401)
  assert.equal(res.body.code, 'signin_failed')
  noSession(t)
  assert.deepEqual(t.rows('SELECT event FROM audit_log').map((r) => r.event), ['signin_fail'])
}
check('a wrong password is refused and audited', wrongPassword)
mutant('the password result is ignored', { file: SIGNIN, find: '|| !passwordOk || !secondOk', replace: '|| !secondOk' }, wrongPassword)

async function wrongCode(options) {
  const t = await ready(options)
  t.freshStep()
  const res = await t.signIn(t.browser(), { code: t.wrongCode() })
  assert.equal(res.status, 401)
  assert.equal(res.body.code, 'signin_failed')
  noSession(t)
}
check('a wrong code is refused', wrongCode)
mutant('the code result is ignored', [
  { file: SIGNIN, find: '|| !passwordOk || !secondOk', replace: '|| !passwordOk' },
  { file: SIGNIN, find: "sql: 'EXISTS (SELECT 1 FROM owner_account WHERE id = 1 AND last_totp_step < @proof)'", replace: "sql: '@proof IS @proof'" },
], wrongCode)

async function noPasswordOnly(options) {
  const t = await ready(options)
  for (const fields of [{ username: 'owner', password: t.owner.password }, { username: 'owner', password: t.owner.password, code: '' }]) {
    assert.equal((await t.browser().post('/api/signin', fields)).status, 400)
  }
  noSession(t)
}
check('there is no sign-in without a second factor', noPasswordOnly)
mutant('an empty code is accepted', [
  { file: SIGNIN, find: ': !/^\\d{6}$/.test(code))) {', replace: ': false)) {' },
  { file: SIGNIN, find: '|| !passwordOk || !secondOk', replace: '|| !passwordOk' },
  { file: SIGNIN, find: "sql: 'EXISTS (SELECT 1 FROM owner_account WHERE id = 1 AND last_totp_step < @proof)'", replace: "sql: '@proof IS @proof'" },
], noPasswordOnly)

async function replayedCode(options) {
  const t = await ready(options)
  t.freshStep()
  const code = t.totp()
  assert.equal((await t.signIn(t.browser(), { code })).status, 200)
  const again = await t.signIn(t.browser('198.51.100.9'), { code })
  assert.equal(again.status, 401)
  assert.equal(t.rows('SELECT * FROM sessions').length, 1)
}
check('a used code does not work twice', replayedCode)
mutant('used steps are not remembered', [
  { file: SIGNIN, find: 'step > owner.last_totp_step', replace: 'true' },
  { file: SIGNIN, find: 'AND last_totp_step < @proof)', replace: 'AND @proof IS @proof)' },
], replayedCode)

// The second request has passed every read before the first one's batch lands.
async function racingCode(options) {
  const t = await ready(options)
  t.freshStep()
  const code = t.totp()
  const results = await Promise.all([t.signIn(t.browser(), { code }), t.signIn(t.browser('198.51.100.9'), { code })])
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401])
  assert.equal(t.rows('SELECT * FROM sessions').length, 1)
}
check('two requests with one code give one session', racingCode)
mutant('the batch does not check that the code is unspent', { file: SIGNIN, find: 'AND last_totp_step < @proof)', replace: 'AND @proof IS @proof)' }, racingCode)

async function recoveryOnce(options) {
  const t = await ready(options)
  const recoveryCode = t.owner.recovery[0].toLowerCase().replace(/-/g, ' ')
  assert.equal((await t.signIn(t.browser(), { recoveryCode, password: 'not-the-password-1' })).status, 401, 'password still needed')
  assert.equal((await t.signIn(t.browser(), { recoveryCode })).status, 200)
  assert.equal((await t.signIn(t.browser('198.51.100.9'), { recoveryCode })).status, 401)
  assert.equal(t.rows('SELECT * FROM recovery_codes WHERE used_at IS NOT NULL').length, 1)
  assert.deepEqual(t.rows("SELECT event FROM audit_log WHERE event = 'recovery_used'").length, 1)
}
check('a recovery code works once, with the password', recoveryOnce)
mutant('a used recovery code stays valid', [
  { file: SIGNIN, find: 'WHERE code_hash = @hash AND used_at IS NULL', replace: 'WHERE code_hash = @hash' },
  { file: SIGNIN, find: "code_hash = @proof AND used_at IS NULL)'", replace: "code_hash = @proof)'" },
], recoveryOnce)

// Same answer, same database statements and same password-hash work for a name that does
// not exist, a wrong password and a wrong code.
async function noAccountOracle(options) {
  const work = []
  const realDerive = crypto.subtle.deriveBits.bind(crypto.subtle)
  let derived = 0
  crypto.subtle.deriveBits = (...args) => { derived += 1; return realDerive(...args) }
  try {
    for (const over of [{ username: 'nobody' }, { password: 'not-the-password-1' }, { code: 'wrong' }]) {
      const t = await ready(options)
      t.freshStep()
      t.log.length = 0
      derived = 0
      const fields = { ...over }
      if (fields.code) fields.code = t.wrongCode()
      const res = await t.signIn(t.browser(), fields)
      work.push({ status: res.status, code: res.body.code, keys: Object.keys(res.body).join(), statements: t.log.join('\n'), derived, cookies: res.cookies.length })
    }
  } finally {
    crypto.subtle.deriveBits = realDerive
  }
  assert.equal(work[0].derived, 1)
  assert.deepEqual(work[1], work[0])
  assert.deepEqual(work[2], work[0])
}
check('an unknown name gets the same answer and the same work', noAccountOracle)
mutant('an unknown name answers early', { file: SIGNIN, find: '  // Every check runs whether', replace: "  if (!owner || owner.username.toLowerCase() !== username) return refuse(c, 401, 'signin_failed')\n  // Every check runs whether" }, noAccountOracle)

// A new setup lands between a sign-in's checks and its batch: the old sign-in must get nothing.
async function resetDuringSignIn(options) {
  const t = await ready(options)
  const thief = t.browser('198.51.100.66')
  for (const useRecovery of [false, true]) {
    const stolen = { username: t.owner.username, password: t.owner.password }
    t.freshStep()
    const fields = useRecovery ? { ...stolen, recoveryCode: t.owner.recovery[0] } : { ...stolen, code: t.totp(1) }
    t.log.hold = {
      on: /INSERT INTO sessions/,
      fn: async () => {
        t.env.SETUP_CODE = useRecovery ? '5a0d9c3e71b48f26d9a3c70e1b8f4a52' : 'b37f10a9c6e24d85f1c0a7e39b2d6c48'
        t.owner.password = `replacement-password-${useRecovery ? 2 : 1}`
        await t.setup(t.browser('192.0.2.1'))
        t.db.exec('UPDATE owner_account SET last_totp_step = 0')
      },
    }
    const res = await thief.post('/api/signin', fields)
    assert.equal(t.log.hold, null, 'the sign-in reached its batch')
    assert.equal(res.status, 401, res.text)
    assert.equal(t.rows('SELECT * FROM sessions').length, 0)
  }
}
check('a sign-in that started before a reset gets no session', resetDuringSignIn)
mutant('the batch does not check it is still the same account', { file: SIGNIN, find: 'password_hash = @seen', replace: '@seen IS @seen' }, resetDuringSignIn)

async function wrongTriesAreShown(options) {
  const t = await ready(options)
  const b = t.browser()
  await t.signIn(b)
  assert.equal((await b.get('/api/me')).body.failedTries, 0)
  for (let i = 0; i < 3; i += 1) await t.signIn(t.browser(`198.51.100.${i}`), { password: 'not-the-password-1' })
  assert.equal((await b.get('/api/me')).body.failedTries, 3, 'tries during this session are shown')
  await t.signIn(t.browser('198.51.100.7'), { password: 'not-the-password-1' })
  await t.signIn(b)
  assert.equal((await b.get('/api/me')).body.failedTries, 4, 'the next sign-in shows what happened since the last one')
  await t.signIn(b)
  assert.equal((await b.get('/api/me')).body.failedTries, 0, 'and then starts again')
}
check('the owner is told the wrong tries since the last sign-in', wrongTriesAreShown)
mutant('wrong tries are not counted', { file: 'console/src/limits.ts', find: 'failed_tries = failed_tries + 1', replace: 'failed_tries = failed_tries' }, wrongTriesAreShown)

async function rotates(options) {
  const t = await ready(options)
  const b = t.browser()
  await t.signIn(b)
  const first = b.jar.get('__Host-flexos_console')
  await t.signIn(b)
  const second = b.jar.get('__Host-flexos_console')
  assert.notEqual(first, second)
  assert.equal(t.rows('SELECT * FROM sessions').length, 1)
  const old = await t.browser().get('/api/me', { rawCookie: `__Host-flexos_console=${first}` })
  assert.equal(old.status, 401)
}
check('signing in again replaces the session', rotates)
mutant('the old session is left alive', { file: SIGNIN, find: "old ? await sha256Hex(old) : ''", replace: "''" }, rotates)

run()
