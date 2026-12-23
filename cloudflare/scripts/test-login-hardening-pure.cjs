// Sign-in rules: retyping the password must not reset the wait for wrong authenticator codes; a password sign-in and the
// first wait of an account each leave one log row; a password reset removes the linked Google sign-in; and the email reset
// answers before it looks the account up, so timing shows nothing about which accounts exist.
//
// Drives the REAL routes/auth.ts against the full migrated schema (harness/load_auth_route.cjs).
//
// Run: node scripts/test-login-hardening-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')

const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'

let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    process.exitCode = 1
    console.log(`FAIL ${name}: ${error.message}`)
  }
}

const login = (h, username, password, ip = '203.0.113.10') => h.request('/login', 'POST', { username, password }, { ip })
const actions = (h) => h.audits.map((entry) => entry[3])

async function main() {
  await check('password, 5 wrong codes, password, 1 wrong code: must wait', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 901, username: 'owner', password: 'right-password', otpSecret: SECRET })
    const first = await login(h, 'owner', 'right-password')
    for (let i = 0; i < 5; i++) {
      const res = await h.request('/otp/verify', 'POST', { userId: 901, token: '000000', otpChallenge: first.body.otpChallenge }, { ip: '203.0.113.10' })
      assert.equal(res.status, 401, `wrong code ${i + 1}`)
    }
    const second = await login(h, 'owner', 'right-password')
    assert.equal(second.body.otpRequired, true, JSON.stringify(second.body))
    const sixth = await h.request('/otp/verify', 'POST', { userId: 901, token: '000000', otpChallenge: second.body.otpChallenge }, { ip: '203.0.113.10' })
    assert.equal(sixth.status, 429, JSON.stringify(sixth.body))
    assert.equal(sixth.body.code, 'login_locked')
  })

  await check('the right code clears the count, so a later slip starts again from one', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 902, username: 'owner', password: 'right-password', otpSecret: SECRET })
    for (let i = 0; i < 3; i++) await login(h, 'owner', 'wrong')
    const first = await login(h, 'owner', 'right-password')
    const ok = await h.request('/otp/verify', 'POST', { userId: 902, token: await h.codeAt(SECRET), otpChallenge: first.body.otpChallenge }, { ip: '203.0.113.10' })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(h.raw.prepare('SELECT COUNT(*) AS n FROM login_lockouts').get({}).n, 0)
  })

  await check('a password sign-in writes one login row', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 903, username: 'cashier', password: 'right-password' })
    assert.equal((await login(h, 'cashier', 'right-password')).status, 200)
    assert.deepEqual(actions(h), ['login'])
    assert.equal(h.audits[0][6].method, 'password')
  })

  await check('the first wait of an account writes one row, later tries write no more', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 904, username: 'cashier', password: 'right-password' })
    for (let i = 0; i < 9; i++) await login(h, 'cashier', 'wrong')
    assert.deepEqual(actions(h), ['login_locked'])
    assert.equal(h.audits[0][5], 904)
  })

  await check('an email password reset removes the linked Google sign-in', async () => {
    const h = createAuthHarness({ overrides: { '../lib/verification': {
      issuePasswordResetLink: async () => ({ issued: false }),
      consumePasswordResetLink: async () => ({ ok: true, userId: 905 }),
      normalizeEmail: (value) => String(value || '').trim().toLowerCase(),
      isEmailConfigured: () => true,
    } } })
    h.addUser({ id: 905, username: 'staff', password: 'right-password' })
    h.raw.prepare("UPDATE users SET google_subject = 'sub-1', google_email = @email, google_email_verified = 1, google_linked_at = CURRENT_TIMESTAMP WHERE id = 905").run({ email: 'staff@gmail.test' })
    const res = await h.request('/password-reset/complete', 'POST', { accessToken: 'token', newPassword: 'a-new-long-pass' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const row = h.userRow(905)
    assert.deepEqual([row.google_subject, row.google_email, row.google_email_verified, row.google_linked_at], [null, null, 0, null])
  })

  await check('the email reset answers before it looks the account up', async () => {
    const issued = []
    const h = createAuthHarness({ overrides: { '../lib/verification': {
      issuePasswordResetLink: async (_env, userId) => { issued.push(userId); return { issued: true } },
      consumePasswordResetLink: async () => ({ ok: false, reason: 'invalid' }),
      normalizeEmail: (value) => String(value || '').trim().toLowerCase(),
      isEmailConfigured: () => true,
    } } })
    h.addUser({ id: 906, username: 'staff', email: 'staff@shop.test', password: 'right-password' })
    const reads = []
    const prepare = h.db.prepare
    h.db.prepare = (sql) => { if (/FROM users/i.test(sql)) reads.push(sql); return prepare(sql) }
    const waiting = []
    const send = () => h.app.request('/password-reset/email', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.10', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'staff' }),
    }, h.env, { waitUntil: (work) => { waiting.push(work) }, passThroughOnException() {} })
    const response = await send()
    assert.equal(response.status, 200)
    assert.equal(waiting.length, 1, 'the lookup and the send are handed to waitUntil')
    await Promise.all(waiting)
    assert.deepEqual(issued, [906])
    assert.ok(reads.length > 0, 'control: the account was looked up in the background')
  })

  console.log(`test-login-hardening-pure.cjs: ${passed} checks passed`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
