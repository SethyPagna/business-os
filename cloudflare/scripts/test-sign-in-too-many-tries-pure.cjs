// Every signed-out "too many tries" answer says how long to wait (retryAfterSeconds) under a code the screen translates.
// Staff answers go through the real frontend/src/utils/authErrorText.ts with the Khmer pack; storefront answers are
// worded by components/catalog/portalAccount.ts (frontend/tests/portalConsentRenewal.test.ts).
//
// Drives the REAL routes/auth.ts and routes/portal.ts over the full migrated schema.
//
// Run: node scripts/test-sign-in-too-many-tries-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')
const { createPortalHarness } = require('./harness/load_portal_auth_route.cjs')

const frontend = path.join(__dirname, '..', '..', 'frontend', 'src')
const km = JSON.parse(fs.readFileSync(path.join(frontend, 'lang', 'km.json'), 'utf8'))
const en = JSON.parse(fs.readFileSync(path.join(frontend, 'lang', 'en.json'), 'utf8'))
const helper = { exports: {} }
new Function('module', 'exports', ts.transpileModule(fs.readFileSync(path.join(frontend, 'utils', 'authErrorText.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(helper, helper.exports)
const { localizeAuthError } = helper.exports

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}: ${error.message}`) }
}

// The answer is limited, states its wait, and the screen says it in Khmer with that wait.
function assertWait(res, code, seconds) {
  assert.equal(res.status, 429, JSON.stringify(res.body))
  assert.equal(res.body.code, code, JSON.stringify(res.body))
  assert.equal(res.body.retryAfterSeconds, seconds, `the wait travels with the code: ${JSON.stringify(res.body)}`)
  const shown = localizeAuthError(res.body, (key, fallback) => km[key] || fallback, 'fallback')
  const minutes = Math.ceil(seconds / 60)
  const key = minutes <= 1 ? 'auth_error_too_many_minute' : 'auth_error_too_many_minutes'
  assert.equal(shown, String(km[key]).split('{minutes}').join(String(minutes)))
}

const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const now = () => new Date().toISOString().replace('T', ' ').replace('Z', '')
function seed(h, bucket, clientKey, count) {
  const insert = h.raw.prepare('INSERT INTO rate_limit_events (bucket, client_key, created_at) VALUES (@bucket, @clientKey, @createdAt)')
  for (let i = 0; i < count; i += 1) insert.run({ bucket, clientKey, createdAt: now() })
}
function staff() {
  const h = createAuthHarness()
  h.addUser({ id: 901, username: 'dara', password: 'right-password' })
  h.addUser({ id: 902, username: 'owner', password: 'owner-password', otpSecret: SECRET })
  return h
}
const refuseAll = { limit: async () => ({ success: false }) }
const login = (h, ip, username = 'dara', password = 'right-password') => h.request('/login', 'POST', { username, password }, { ip })

;(async () => {
  await check('edge limiter, every signed-out staff route: 1 minute', async () => {
    const h = staff()
    h.env.AUTH_LIMITER = refuseAll
    for (const route of ['/login', '/otp/verify', '/oauth/start', '/password-reset/email', '/password-reset/admin-request', '/password-reset/complete']) {
      assertWait(await h.request(route, 'POST', {}), 'login_rate_limited_network', 60)
    }
  })

  await check('/login network and account limits state their 15 minute window', async () => {
    let h = staff()
    seed(h, 'auth:login_ip', '192.0.2.1', 20)
    assertWait(await login(h, '192.0.2.1'), 'login_rate_limited_network', 900)
    h = staff()
    seed(h, 'auth:login_user', 'user:nobody@192.0.2.2', 8)
    assertWait(await login(h, '192.0.2.2', 'nobody', 'wrong'), 'login_rate_limited_account', 900)
    h = staff()
    seed(h, 'auth:login_user', 'uid:901@192.0.2.3', 8)
    assertWait(await login(h, '192.0.2.3', 'dara', 'wrong'), 'login_rate_limited_account', 900)
    h = staff()
    seed(h, 'auth:login_account', 'uid:901', 40)
    assertWait(await login(h, '192.0.2.4', 'dara', 'wrong'), 'login_rate_limited_account', 900)
  })

  await check('/otp/verify limits state their window', async () => {
    let h = staff()
    seed(h, 'auth:otp_ip', '192.0.2.5', 25)
    let res = await h.request('/otp/verify', 'POST', { userId: 902, token: '123456', otpChallenge: 'x' }, { ip: '192.0.2.5' })
    assert.ok(res.body.retryAfterSeconds > 0, JSON.stringify(res.body))
    assertWait(res, 'otp_rate_limited_network', res.body.retryAfterSeconds)
    h = staff()
    const first = await login(h, '192.0.2.6', 'owner', 'owner-password')
    seed(h, 'auth:otp', 'user:902', 10)
    res = await h.request('/otp/verify', 'POST', { userId: 902, token: '123456', otpChallenge: first.body.otpChallenge }, { ip: '192.0.2.6' })
    assert.ok(res.body.retryAfterSeconds > 0, JSON.stringify(res.body))
    assertWait(res, 'otp_rate_limited_account', res.body.retryAfterSeconds)
  })

  await check('both staff packs hold both sentences with the same placeholders', () => {
    for (const [key, holes] of [['auth_error_too_many_minute', []], ['auth_error_too_many_minutes', ['{minutes}']]]) {
      assert.deepEqual(String(en[key]).match(/\{\w+\}/g) || [], holes, `en ${key}`)
      assert.deepEqual(String(km[key]).match(/\{\w+\}/g) || [], holes, `km ${key}`)
      assert.match(km[key], /[ក-៿]/, `km ${key} is Khmer`)
    }
  })

  const OPEN = { customer_portal_signup_enabled: 'true' }
  const person = (n) => ({ name: 'Visitor', identifier: 'Visitor', phone: `012 700 ${100 + n}`, password: 'visitor-pass', consent: true, ageConfirmed: true })
  const assertPortalWait = (res, code) => {
    assert.equal(res.status, 429, JSON.stringify(res.body))
    assert.equal(res.body.code, code, JSON.stringify(res.body))
    assert.ok(res.body.retryAfterSeconds > 0, `the wait travels with the code: ${JSON.stringify(res.body)}`)
  }
  async function firstLimited(h, route, body, max) {
    for (let i = 0; i <= max; i += 1) {
      const res = await h.request(route, 'POST', body(i))
      if (res.status === 429) return res
    }
    throw new Error(`${route}: never limited`)
  }

  await check('storefront: edge limiter states 1 minute', async () => {
    const h = createPortalHarness({ settings: OPEN, env: { AUTH_LIMITER: refuseAll } })
    for (const route of ['/auth/signup', '/auth/signin']) {
      const res = await h.request(route, 'POST', person(0))
      assertPortalWait(res, 'rate_limited')
      assert.equal(res.body.retryAfterSeconds, 60)
    }
  })

  await check('storefront: network windows and lockouts state their wait', async () => {
    assertPortalWait(await firstLimited(createPortalHarness({ settings: OPEN }), '/auth/signin', person, 41), 'rate_limited')
    assertPortalWait(await firstLimited(createPortalHarness({}), '/auth/signup', person, 31), 'rate_limited')
    assertPortalWait(await firstLimited(createPortalHarness({ settings: OPEN }), '/auth/signin', () => person(0), 12), 'locked')
    assertPortalWait(await firstLimited(createPortalHarness({ settings: OPEN }), '/auth/signup', () => ({ ...person(0), membershipId: 'NOPE-1' }), 12), 'locked')
    assertPortalWait(await firstLimited(createPortalHarness({}), '/account/consent/renew', () => ({}), 13), 'rate_limited')
  })

  if (failures) { console.error(`${failures} failing`); process.exit(1) }
  console.log('all ok')
})()
