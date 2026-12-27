// Console first account: closed without the secret, the code once only, nothing stored until
// the authenticator is proven. Run: node scripts/test-console-setup-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { createConsole, suite } = require('../console/test/harness.cjs')

const { check, mutant, run } = suite()
const SETUP = 'console/src/setup.ts'

async function closedWithoutSecret(options) {
  for (const SETUP_CODE of [undefined, '', 'too-short-code']) {
    const t = createConsole({ ...options, env: { SETUP_CODE } })
    const b = t.browser()
    assert.equal((await b.get('/setup')).status, 404)
    const start = await b.post('/api/setup/start', { setupCode: SETUP_CODE || 'x', username: 'owner', password: 'a-long-password-1' })
    assert.equal(start.status, 404)
    assert.equal((await b.post('/api/setup/confirm', { setupCode: SETUP_CODE || 'x' })).status, 404)
    assert.equal(t.rows('SELECT * FROM owner_account').length, 0)
  }
}

async function wrongSetupCode(options) {
  const t = createConsole(options)
  const b = t.browser()
  assert.equal((await b.get('/setup')).status, 200)
  const start = await b.post('/api/setup/start', { setupCode: 'wrong-code-wrong-code', username: 'owner', password: 'a-long-password-1' })
  assert.equal(start.status, 401)
  assert.equal(start.body.code, 'setup_code_wrong')
  assert.equal(start.body.secret, undefined)
}

async function reusedSetupCode(options) {
  const t = createConsole(options)
  await t.setup()
  const b = t.browser('198.51.100.7')
  assert.equal((await b.get('/setup')).status, 404)
  const again = await b.post('/api/setup/start', { setupCode: t.env.SETUP_CODE, username: 'intruder', password: 'another-password-1' })
  assert.equal(again.status, 404)
  assert.equal(t.rows('SELECT username FROM owner_account')[0].username, 'owner')
}

async function newCodeReplacesSignIn(options) {
  const t = createConsole(options)
  await t.setup()
  const b = t.browser()
  assert.equal((await t.signIn(b)).status, 200)
  const oldPassword = t.owner.password
  const oldCodes = [...t.owner.recovery]
  t.env.SETUP_CODE = '9b1e4f70c2a8d5361f0e7a4c9d2b8e63'
  t.owner.password = 'replacement-password-9'
  await t.setup()
  assert.equal((await b.get('/api/me')).status, 401, 'old sessions ended')
  assert.equal(t.rows('SELECT * FROM owner_account').length, 1)
  assert.equal((await t.signIn(t.browser('198.51.100.1'), { password: oldPassword })).status, 401)
  assert.equal((await t.signIn(t.browser('198.51.100.2'), { recoveryCode: oldCodes[0] })).status, 401)
  assert.equal((await t.signIn(t.browser('198.51.100.3'))).status, 200)
}

// Once the write budget is spent a network cannot be locked, so the code itself must be unguessable.
async function guessableCodesStayClosed(options) {
  for (const SETUP_CODE of [
    'abcdefghij1234567890', 'my shop plans are the best plans in town', 'a'.repeat(40), 'abababababababababababababababab', '12345678123456781234567812345678',
    // Long, unspaced and varied, yet made up: a phrase, digits over again, a hex alphabet in order.
    'my-shop-plans-are-the-best-plans-in-town', '0123456789012345678901234567890123456789', '0123456789abcdef0123456789abcdef',
    '9f8e0123456789ab4c6d1a2b3c5e7f90', '9c3e7a1f5b2d9c3e7a1f5b2d9c3e7a1f5b2d', '11223131221332131221312213321312', 'Vx7#qLp2!mZr9@wKt4$nHc8%bYd3&gFs6', '3f9c1a7b5e2d8046c9a1b7f3e5d2048',
  ]) {
    const t = createConsole({ ...options, env: { SETUP_CODE } })
    assert.equal((await t.browser().get('/setup')).status, 404, SETUP_CODE)
  }
  for (const SETUP_CODE of ['3f9c1a7b5e2d8046c9a1b7f3e5d20486', '7D2B9E41F0A6C3B85D1E9A7C4F02B6D8', '550e8400e29b41d4a716446655440000']) {
    const t = createConsole({ ...options, env: { SETUP_CODE } })
    assert.equal((await t.browser().get('/setup')).status, 200, SETUP_CODE)
  }
}

check('setup is 404 without a usable SETUP_CODE', closedWithoutSecret)
check('setup stays closed for a short, spaced or repetitive code', guessableCodesStayClosed)
mutant('the secret length is not required', { file: SETUP, find: 'secret.length >= SETUP_CODE_MIN_LENGTH && ', replace: '' }, guessableCodesStayClosed)
mutant('any characters are accepted', { file: SETUP, find: '/^[0-9a-f]+$/i.test(secret) && ', replace: '' }, guessableCodesStayClosed)
mutant('repetitive codes are accepted', { file: SETUP, find: ' && new Set(secret).size >= SETUP_CODE_MIN_DISTINCT', replace: '' }, guessableCodesStayClosed)
mutant('a block repeated is accepted', { file: SETUP, find: ' && !repeatsOneBlock(secret)', replace: '' }, guessableCodesStayClosed)
mutant('a counted run is accepted', { file: SETUP, find: ' && !countsUpOrDown(secret)', replace: '' }, guessableCodesStayClosed)

check('a wrong setup code is refused', wrongSetupCode)
mutant('the code is not compared', { file: SETUP, find: 'if (!constantTimeEqual(', replace: 'if (false && !constantTimeEqual(' }, wrongSetupCode)

check('a used setup code never works again', reusedSetupCode)
mutant('the used mark is ignored', { file: SETUP, find: 'return used ? null : hash', replace: 'return hash' }, reusedSetupCode)

check('a new setup code replaces the sign-in and ends sessions', newCodeReplacesSignIn)
mutant('sessions survive setup', { file: SETUP, find: "{ sql: 'DELETE FROM sessions' },", replace: '' }, newCodeReplacesSignIn)

async function setupStoresOnlyHashes(options) {
  const t = createConsole(options)
  const { start, done } = await t.setup()
  assert.equal(done.body.recoveryCodes.length, 8)
  assert.equal(new Set(done.body.recoveryCodes).size, 8)
  const stored = JSON.stringify([t.rows('SELECT * FROM owner_account'), t.rows('SELECT * FROM recovery_codes'), t.rows('SELECT * FROM setup_marks'), t.rows('SELECT * FROM audit_log')])
  for (const secret of [t.owner.password, start.body.secret, t.env.SETUP_CODE, ...done.body.recoveryCodes]) {
    assert.ok(!stored.includes(secret), 'a secret is stored in the clear')
  }
  assert.deepEqual(t.rows('SELECT event FROM audit_log').map((r) => r.event), ['setup'])
  assert.equal((await t.signIn(t.browser())).status, 200)
}
check('setup stores no secret in the clear, audits once, then sign-in works', setupStoresOnlyHashes)
mutant('the authenticator key is stored in the clear', { file: SETUP, find: 'secret: await encryptSecret(pending.secret, c.env.APP_ENCRYPTION_KEY)', replace: 'secret: pending.secret' }, setupStoresOnlyHashes)

async function confirmNeedsCode(options) {
  const t = createConsole(options)
  const b = t.browser()
  const start = await b.post('/api/setup/start', { setupCode: t.env.SETUP_CODE, username: 'owner', password: t.owner.password })
  t.owner.secret = start.body.secret
  const bad = await b.post('/api/setup/confirm', { setupCode: t.env.SETUP_CODE, pending: start.body.pending, code: t.wrongCode() })
  assert.equal(bad.status, 401)
  const forged = await b.post('/api/setup/confirm', { setupCode: t.env.SETUP_CODE, pending: 'enc:v1:aaaa:bbbb:cccc', code: t.totp() })
  assert.equal(forged.status, 400)
  assert.equal(t.rows('SELECT * FROM owner_account').length, 0)
}
check('the account needs a right six-digit code', confirmNeedsCode)
mutant('the code at confirm is not checked', { file: SETUP, find: 'if (step === null) {', replace: 'if (false) {' }, confirmNeedsCode)

async function weakPassword(options) {
  const t = createConsole(options)
  const b = t.browser()
  for (const password of ['short1', ' padded-password', 'owner-name-as-password'.slice(0, 0) || 'ownerowner']) {
    const username = password === 'ownerowner' ? 'ownerowner' : 'owner'
    const res = await b.post('/api/setup/start', { setupCode: t.env.SETUP_CODE, username, password })
    assert.equal(res.status, 400, password)
  }
}
check('weak passwords are refused', weakPassword)
mutant('the password policy is skipped', { file: SETUP, find: 'if (problem) return', replace: 'if (false) return' }, weakPassword)

async function guessablePasswords(options) {
  const t = createConsole(options)
  const b = t.browser()
  const start = (password, username = 'owner') => b.post('/api/setup/start', { setupCode: t.env.SETUP_CODE, username, password })
  for (const password of ['password123', '1234567890', 'Zx9!mQ2#vB7k4', '12345678901234', 'password123456', 'Password!2026!!', 'qwertyuiop-qwerty-1', 'aaaaaaaaaaaaaaaaaaaa', 'adminadmin-123456', 'the-Owner-shop-4471', 'Sokha-shop-4471-x']) {
    const res = await start(password, password.startsWith('Sokha') ? 'sokha' : 'owner')
    assert.equal(res.status, 400, password)
    assert.match(res.body.code, /^password_(too_short|known_leaked)$/, password)
  }
  for (const password of ['river-lamp-ticket-92', 'ទឹកទន្លេ-ភ្លើង-៩២-ឆ្មា', 'Zx9!mQ2#vB7k4Lp', 'correct-horse-battery-staple']) {
    assert.equal((await start(password)).status, 200, password)
  }
}
check('a console password is 14 characters or more, not a common one, without the user name', guessablePasswords)
mutant('the console rules are skipped', { file: SETUP, find: 'if (weak) return', replace: 'if (false) return' }, guessablePasswords)

// Keyboard rows and columns, the alphabet, a common word with a letter or two left, and shop names.
async function patternPasswords(options) {
  const t = createConsole(options)
  const b = t.browser()
  for (const password of ['1qaz2wsx3edc4rfv', 'abcdefghijklmn', 'asdfghjkl12345', 'Password1234567a', 'passw0rd123456', '1q2w3e4r5t6y7u',
    'leangcosmetics1', 'khshopkhshop12', 'P@ssw0rd-2026!', 'zyxwvutsrqponm', 'mnbvcxz-123456']) {
    const res = await b.post('/api/setup/start', { setupCode: t.env.SETUP_CODE, username: 'owner', password })
    assert.equal(res.status, 400, password)
    assert.equal(res.body.code, 'password_known_leaked', password)
  }
}
check('keyboard walks, the alphabet, padded common words and shop names are refused', patternPasswords)
// What is refused is what is common or names the shop or the person, not the mix of characters.
async function listNotComposition(options) {
  const t = createConsole(options)
  const b = t.browser()
  const start = (password) => b.post('/api/setup/start', { setupCode: t.env.SETUP_CODE, username: 'owner', password })
  for (const password of ['Phnompenh123456', 'Samsung-2026-12', 'BMshop-BMshop-1', 'river-aaaa-ticket-92', 'my-flexos-ticket-92']) {
    const res = await start(password)
    assert.deepEqual([res.status, res.body.code], [400, 'password_known_leaked'], password)
  }
  for (const password of ['7#9$2k!8Q@4%1^x', '83#1!94@06$27%5']) assert.equal((await start(password)).status, 200, password)
}
check('a common or shop-named password is refused, a random one with few letters is not', listNotComposition)

const RULES = 'console/src/passwordRules.ts'
mutant('a repeated character passes', { file: RULES, find: 'if (REPEATED.test(lower)', replace: 'if (false' }, listNotComposition)
mutant('a few letters left over are enough', { file: RULES, find: '<= MAX_LEFTOVER_LETTERS', replace: '<= 0' }, patternPasswords)
mutant('keyboard rows are not seen', { file: RULES, find: 'let letters = withoutRuns(lower', replace: 'let letters = String(lower' }, patternPasswords)

async function needsMachineSecrets(options) {
  for (const env of [{ PASSWORD_PEPPER: undefined }, { APP_ENCRYPTION_KEY: undefined }]) {
    const t = createConsole({ ...options, env })
    const res = await t.browser().post('/api/setup/start', { setupCode: t.env.SETUP_CODE, username: 'owner', password: t.owner.password })
    assert.equal(res.status, 503)
    assert.equal(res.body.code, 'not_configured')
  }
}
check('nothing is accepted while a machine secret is missing', needsMachineSecrets)
mutant('a missing pepper is tolerated', { file: 'console/src/index.ts', find: '.trim().length < 32', replace: '.trim().length < 0' }, needsMachineSecrets)

run()
