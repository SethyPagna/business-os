// Locks the Part-77 HIGH fix (auth audit) on the OTP login flow: POST
// /auth/otp/verify used to be a standalone 6-digit login -- reachable with
// just a guessable numeric userId (never bound to the password / Google
// step), feeding no escalating lockout, and re-running no device-approval
// gate. Tests the REAL transpiled lib/otpChallenge.ts against a fake KV,
// plus ordering source locks on routes/auth.ts and the frontend senders.
//
// Run: node scripts/test-otp-verify-binding-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')

function transpile(relPath) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', relPath), 'utf8')
  return ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: path.basename(relPath),
  }).outputText
}

function loadModule(relPath) {
  const module = { exports: {} }
  new Function('exports', 'require', 'module', transpile(relPath))(module.exports, require, module)
  return module.exports
}

const { issueOtpChallenge, isLiveOtpChallenge, consumeOtpChallenge } = loadModule('lib/otpChallenge.ts')
const { verifyTotp } = loadModule('lib/totp.ts')

// Minimal KV: put/get/delete over a Map (TTL not simulated -- expiry is
// KV's own contract; what this suite pins is the binding logic around it).
function fakeKv() {
  const store = new Map()
  return {
    put: async (key, value) => { store.set(key, String(value)) },
    get: async (key) => (store.has(key) ? store.get(key) : null),
    delete: async (key) => { store.delete(key) },
  }
}

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

async function main() {

await check('a minted challenge is live for exactly its user, and for no one else', async () => {
  const env = { CACHE: fakeKv() }
  const token = await issueOtpChallenge(env, 7)
  assert.ok(token.length >= 32, 'token must be long random, not guessable')
  assert.strictEqual(await isLiveOtpChallenge(env, token, 7), true)
  assert.strictEqual(await isLiveOtpChallenge(env, token, 8), false, 'another userId must not ride a stolen challenge')
})

await check('absent, garbage, and oversized tokens are all dead', async () => {
  const env = { CACHE: fakeKv() }
  await issueOtpChallenge(env, 7)
  assert.strictEqual(await isLiveOtpChallenge(env, undefined, 7), false)
  assert.strictEqual(await isLiveOtpChallenge(env, '', 7), false)
  assert.strictEqual(await isLiveOtpChallenge(env, 'not-a-real-token', 7), false)
  assert.strictEqual(await isLiveOtpChallenge(env, 'x'.repeat(500), 7), false)
})

await check('consuming a challenge kills it; a wrong code before that does NOT (retry within the window)', async () => {
  const env = { CACHE: fakeKv() }
  const token = await issueOtpChallenge(env, 7)
  // A failed code attempt never calls consume -- the same challenge stays
  // usable for the retry.
  assert.strictEqual(await isLiveOtpChallenge(env, token, 7), true)
  await consumeOtpChallenge(env, token)
  assert.strictEqual(await isLiveOtpChallenge(env, token, 7), false)
})

await check('TOTP accepts RFC 6238 codes and the bounded two-step mobile-clock tolerance', async () => {
  // RFC 6238 SHA-1 test secret. At Unix second 59, its six-digit code is
  // 287082. A device one minute behind is still accepted by the default
  // two-step window, while a caller can explicitly retain the stricter
  // one-step policy where required.
  const realNow = Date.now
  try {
    Date.now = () => 59_000
    assert.strictEqual(await verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', '287082', 0), true)
    Date.now = () => 119_000
    assert.strictEqual(await verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', '287082'), true)
    assert.strictEqual(await verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', '287082', 1), false)
  } finally {
    Date.now = realNow
  }
})

await check('source lock: both first factors mint the challenge with their otpRequired answer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'auth.ts'), 'utf8')
  const mintSites = src.match(/otpRequired: true[^}]*otpChallenge: await issueOtpChallenge\(c\.env, /g) || []
  assert.strictEqual(mintSites.length, 2, `expected the /login AND oauth-callback otpRequired answers to mint (found ${mintSites.length})`)
})

await check('source lock: /otp/verify gates in the right order -- challenge, lockout, code+lockout-feed, device, then session', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'auth.ts'), 'utf8')
  const routeAt = src.indexOf("app.post('/otp/verify'")
  assert.ok(routeAt > -1)
  const body = src.slice(routeAt, src.indexOf("app.post('", routeAt + 20))
  const challengeAt = body.indexOf('isLiveOtpChallenge(c.env, body.otpChallenge, body.userId)')
  const userSelectAt = body.indexOf('FROM users u')
  const lockoutCheckAt = body.indexOf('getLoginLockoutState(c.env, usernameLockoutKey)')
  // verifyTotpStep (the step-returning form the replay guard needs) since P1-1.
  const verifyAt = body.search(/verifyTotp(?:Step)?\(otpSecret/)
  const failFeedAt = body.indexOf('recordFailedLogin(c.env, usernameLockoutKey)')
  const deviceAt = body.indexOf('checkDeviceTrust(c.env, user.id, deviceId')
  const clearAt = body.indexOf('clearLoginLockout(c.env, usernameLockoutKey)')
  const consumeAt = body.indexOf('consumeOtpChallenge(c.env, body.otpChallenge)')
  const sessionAt = body.indexOf('createSession(c.env, user.id')
  for (const [name, at] of [['challenge', challengeAt], ['user select', userSelectAt], ['lockout check', lockoutCheckAt], ['verify', verifyAt], ['fail feed', failFeedAt], ['device gate', deviceAt], ['lockout clear', clearAt], ['challenge consume', consumeAt], ['session', sessionAt]]) {
    assert.ok(at > -1, `expected the ${name} step in /otp/verify`)
  }
  assert.ok(challengeAt < userSelectAt, 'the challenge check must run before any DB read')
  // S-auth4d: the lockout keys are the account's, scoped to this network, and
  // the per-user allowance is spent only after the challenge check.
  assert.ok(body.includes('const countedAs = attemptSource(ip, await signedDeviceId(c))'), 'a known device counts for itself, anything else by its network')
  assert.ok(body.includes('const usernameLockoutKey = perNetworkLockoutKey(user.username, countedAs)'), 'the username lockout key is scoped to where the attempt came from')
  assert.ok(body.includes('const accountLockoutKey = perNetworkLockoutKey(userIdLockoutKey(user.id), countedAs)'), 'the account-id lockout key is scoped to where the attempt came from')
  const userLimitAt = body.indexOf("checkRateLimit(c.env, 'auth:otp', `user:${body.userId}`")
  assert.ok(userLimitAt > challengeAt, 'forged calls without a live challenge must not spend the per-user allowance')
  assert.ok(lockoutCheckAt < verifyAt, 'a locked account must not get a code compare')
  assert.ok(verifyAt < failFeedAt, 'failed codes must feed the escalating lockout')
  assert.ok(deviceAt < sessionAt, 'the device gate must run before the session is created')
  assert.ok(consumeAt < sessionAt && clearAt < sessionAt, 'consume + clear happen on success, before the session')
})

await check('source lock: the frontend sends the challenge and the persistent deviceId', () => {
  const login = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'auth', 'Login.tsx'), 'utf8')
  assert.ok(/otpChallenge: pendingOtpChallenge/.test(login), 'Login.tsx must send the minted challenge to /otp/verify')
  assert.ok(/setPendingOtpChallenge\((callbackResult|result)\.otpChallenge \|\| ''\)/.test(login), 'Login.tsx must capture the challenge from otpRequired answers')
  const transport = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'api', 'authTransport.ts'), 'utf8')
  const verifyAt = transport.indexOf('export async function otpVerify')
  assert.ok(verifyAt > -1 && /getOrCreatePersistentDeviceId\(\)/.test(transport.slice(verifyAt, verifyAt + 700)), 'otpVerify must carry the persistent deviceId for the re-run device gate')
})

await check('source lock: new OTP enrollment uses the Leang Cosmetics Admin authenticator label', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'auth.ts'), 'utf8')
  assert.ok(/const ADMIN_APP_NAME = 'Leang Cosmetics Admin'/.test(src))
  assert.ok(/generateTotpSecret\(target\.username, ADMIN_APP_NAME\)/.test(src))
})

await check('source lock: peer-admin 2FA recovery requires a password-confirmed, audited break-glass action', () => {
  const auth = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'auth.ts'), 'utf8')
  const frontendRoot = path.join(__dirname, '..', '..', 'frontend', 'src')
  const modal = fs.readFileSync(path.join(frontendRoot, 'components', 'utils-settings', 'OtpModal.tsx'), 'utf8')
  const users = fs.readFileSync(path.join(frontendRoot, 'components', 'users', 'Users.tsx'), 'utf8')
  const detail = fs.readFileSync(path.join(frontendRoot, 'components', 'users', 'UserDetailSheet.tsx'), 'utf8')
  const routeAt = auth.indexOf("app.post('/otp/recover'")
  assert.ok(routeAt > -1, 'expected an authenticated OTP recovery route')
  const body = auth.slice(routeAt, auth.indexOf("app.post('", routeAt + 20))
  assert.ok(body.includes('requireAuth'), 'recovery must require an existing administrator session')
  assert.ok(body.includes("String(body.confirmation || '').trim().toUpperCase() !== 'RESET 2FA'"), 'recovery needs an explicit confirmation phrase')
  assert.ok(body.includes('!(await verifyPassword(String(body.password || \'\'), actorRecord.password, c.env)).ok'), 'recovery must verify the acting administrator password')
  assert.ok(body.includes('revokeUserSessions(c.env, target.id)'), 'recovery must revoke the affected account sessions')
  assert.ok(body.includes("'otp_recovery_reset'"), 'recovery must be audited')
  assert.ok(/otpRecoveryReset/.test(modal), 'the shared OTP dialog must call the recovery transport')
  assert.ok(/mode="recover"/.test(users), 'Users must open the recovery dialog for another account')
  assert.ok(/Reset 2FA/.test(detail), 'the account detail must expose the recovery action')
})

}

main().then(() => {
  console.log(`\n${passed} check(s) passed.`)
}).catch((error) => {
  console.error(error)
  process.exit(1)
})
