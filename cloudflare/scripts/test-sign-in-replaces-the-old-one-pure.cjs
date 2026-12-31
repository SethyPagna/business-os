// Signing in again in the same browser replaced the cookie and left the sign-in it stood for open for up to its whole length, with
// nobody holding it any more. The real route: the old one ends with the new one, only after the new one succeeded, and a fault there
// never stops anybody from signing in.
// Run (from cloudflare/): node scripts/test-sign-in-replaces-the-old-one-pure.cjs
const assert = require('node:assert/strict')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')

const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const steps = []
let revokeFails = false
const h = createAuthHarness({ overrides: { '../lib/auth': {
  createSession: async () => { steps.push('new'); return { token: 't', expiresAt: '2099-01-01T00:00:00.000Z' } },
  revokeSession: async () => { steps.push('old ended'); if (revokeFails) throw new Error('D1_ERROR: Network connection lost.') },
  setSessionCookie: () => { steps.push('cookie') }, clearSessionCookie() {}, hasSessionCookie: () => true,
  getSessionUser: async () => null, revokeUserSessions: async () => {}, requireAuth: async (_c, next) => next(),
} } })
h.addUser({ id: 7, username: 'till', password: 'correct-horse' })
h.addUser({ id: 8, username: 'office', password: 'correct-horse', otpSecret: SECRET })
const signIn = (username, password = 'correct-horse') => { steps.length = 0; return h.request('/login', 'POST', { username, password }) }

let passed = 0
async function check(name, fn) {
  try { await fn(); passed += 1; console.log(`ok - ${name}`) } catch (error) { process.exitCode = 1; console.error(`not ok - ${name}\n${error.stack}`) }
}

;(async () => {
  await check('with a password', async () => {
    assert.equal((await signIn('till')).status, 200)
    assert.deepEqual(steps, ['new', 'old ended', 'cookie'])
  })
  await check('with a code: the password alone ends nothing', async () => {
    const asked = await signIn('office')
    assert.equal(asked.body.otpRequired, true)
    assert.deepEqual(steps, [])
    const done = await h.request('/otp/verify', 'POST', { userId: 8, token: await h.codeAt(SECRET), otpChallenge: asked.body.otpChallenge })
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.deepEqual(steps, ['new', 'old ended', 'cookie'])
  })
  await check('a wrong password ends nothing', async () => {
    assert.equal((await signIn('till', 'wrong')).status, 401)
    assert.deepEqual(steps, [])
  })
  await check('when the old one cannot be ended the person is signed in all the same', async () => {
    revokeFails = true
    assert.equal((await signIn('till')).status, 200)
    assert.deepEqual(steps, ['new', 'old ended', 'cookie'])
  })
  console.log(`${passed} checks passed`)
})()
