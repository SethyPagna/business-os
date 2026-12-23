// A stranger on the shop's network must not be able to stop the tills signing in. A browser this shop has signed in
// before carries a signed device cookie, so its attempts are counted against that device instead of the shared network
// address. A forged cookie counts as no cookie, and a known device keeps its own ceilings.
//
// Drives the REAL routes/auth.ts against the full migrated schema (harness/load_auth_route.cjs).
//
// Run: node scripts/test-login-known-device-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')

function loadCookieLib() {
  const sourcePath = path.join(__dirname, '..', 'src', 'lib', 'deviceCookie.ts')
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)((request) => (request === './db' ? { getDb: () => null } : require(request)), mod, mod.exports)
  return mod.exports
}
const cookieLib = loadCookieLib()

const SHOP = '203.0.113.10'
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

async function cookieFor(h, deviceId) {
  const value = await cookieLib.signDeviceCookieValue(h.env, deviceId)
  assert.ok(value, 'the harness signs a device cookie')
  return { Cookie: `${cookieLib.DEVICE_COOKIE_NAME}=${value}` }
}

const login = (h, username, password, ip, headers) => h.request('/login', 'POST', { username, password }, { ip, headers })

async function main() {
  await check('20 wrong tries from the shop address: the known till still signs in, an unknown browser waits', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 801, username: 'cashier', password: 'right-password' })
    for (let i = 0; i < 20; i++) await login(h, `stranger-${i}`, 'wrong', SHOP)
    const unknown = await login(h, 'cashier', 'right-password', SHOP)
    assert.equal(unknown.status, 429, 'control: the shop address is spent')
    assert.equal(unknown.body.code, 'login_rate_limited_network')
    const till = await login(h, 'cashier', 'right-password', SHOP, await cookieFor(h, 'till-device-1'))
    assert.equal(till.status, 200, JSON.stringify(till.body))
  })

  await check('a stranger locking the till account on the shop network does not lock the known till', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 802, username: 'cashier', password: 'right-password' })
    for (let i = 0; i < 8; i++) await login(h, 'cashier', 'wrong', SHOP)
    assert.equal((await login(h, 'cashier', 'right-password', SHOP)).status, 429, 'control: the network is locked')
    const till = await login(h, 'cashier', 'right-password', SHOP, await cookieFor(h, 'till-device-2'))
    assert.equal(till.status, 200, JSON.stringify(till.body))
  })

  await check('a forged cookie counts as no cookie', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 803, username: 'cashier', password: 'right-password' })
    for (let i = 0; i < 20; i++) await login(h, `stranger-${i}`, 'wrong', SHOP)
    const forged = await login(h, 'cashier', 'right-password', SHOP, { Cookie: `${cookieLib.DEVICE_COOKIE_NAME}=till-device-3.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` })
    assert.equal(forged.status, 429)
  })

  await check('a known device keeps its own wait, on every network', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 804, username: 'cashier', password: 'right-password' })
    const headers = await cookieFor(h, 'till-device-4')
    const answers = []
    for (let i = 0; i < 6; i++) answers.push(await login(h, 'cashier', 'wrong', `192.0.2.${i + 1}`, headers))
    assert.equal(answers[5].status, 429, 'the 6th wrong password on one device waits')
    assert.equal(answers[5].body.locked, true)
    assert.equal((await login(h, 'cashier', 'right-password', '192.0.2.99', headers)).status, 429)
  })

  await check('spread across networks cannot use up the known till\'s account ceiling, and known devices have their own', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 805, username: 'owner', password: 'right-password' })
    for (let i = 0; i < 40; i++) await login(h, 'owner', 'wrong', `192.0.2.${Math.floor(i / 4) + 1}`)
    assert.equal((await login(h, 'owner', 'right-password', '192.0.2.200')).status, 429, 'control: the account ceiling is full')
    assert.equal((await login(h, 'owner', 'right-password', SHOP, await cookieFor(h, 'till-device-5'))).status, 200)
    let refusedAt = 0
    for (let i = 0; i < 80; i++) {
      const res = await login(h, 'owner', 'wrong', '192.0.2.201', await cookieFor(h, `farm-device-${Math.floor(i / 4)}`))
      if (res.status === 429) { refusedAt = i + 1; break }
      assert.equal(res.status, 401)
    }
    assert.ok(refusedAt > 0 && refusedAt <= 41, `guessing from many signed devices is bounded (refused at ${refusedAt})`)
  })

  await check('forged authenticator calls from the shop address do not stop the known till', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 806, username: 'owner', password: 'right-password', otpSecret: SECRET })
    for (let i = 0; i < 25; i++) await h.request('/otp/verify', 'POST', { userId: 806, token: '000000', otpChallenge: `forged-${i}` }, { ip: SHOP })
    const headers = await cookieFor(h, 'till-device-6')
    const first = await login(h, 'owner', 'right-password', SHOP, headers)
    assert.equal(first.body.otpRequired, true, JSON.stringify(first.body))
    const verified = await h.request('/otp/verify', 'POST', { userId: 806, token: await h.codeAt(SECRET), otpChallenge: first.body.otpChallenge }, { ip: SHOP, headers })
    assert.equal(verified.status, 200, JSON.stringify(verified.body))
  })

  console.log(`test-login-known-device-pure.cjs: ${passed} checks passed`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
