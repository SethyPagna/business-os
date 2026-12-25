// Console guessing limits: per network and per account, recovery by waiting, a known browser
// that strangers cannot lock out, and refusals that write nothing. Run: node scripts/test-console-lockout-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { createConsole, suite } = require('../console/test/harness.cjs')

const { check, mutant, run } = suite()
const LIMITS = 'console/src/limits.ts'
const BAD = { password: 'not-the-password-1' }
const WRITES = /^\s*(INSERT|UPDATE|DELETE)/i

async function ready(options) {
  const t = createConsole(options)
  await t.setup()
  return t
}
async function fail(t, ip, over = BAD) {
  return t.signIn(t.browser(ip), over)
}

async function perNetwork(options) {
  const t = await ready(options)
  for (let i = 0; i < 6; i += 1) assert.equal((await fail(t, '203.0.113.50')).status, 401)
  const locked = await fail(t, '203.0.113.50', {})
  assert.equal(locked.status, 429, 'the right password waits too')
  // 30 s, rounded up across the database's clock and this one.
  assert.ok(locked.body.retryAfterSeconds > 0 && locked.body.retryAfterSeconds <= 31)
  assert.equal((await fail(t, '198.51.100.20', {})).status, 200, 'another network is not locked')
  assert.ok(t.rows("SELECT * FROM audit_log WHERE event = 'lockout'").length >= 1)
  t.wait(20)
  assert.equal((await fail(t, '203.0.113.50', {})).status, 200, 'the wait ends')
}
check('a network is made to wait after five failures, and recovers', perNetwork)
mutant('the escalating wait is skipped', { file: LIMITS, find: 'if (lock.locked) return', replace: 'if (false) return' }, perNetwork)

async function sharedRefusalAcrossFactors(options) {
  const t = await ready(options)
  t.freshStep()
  for (let i = 0; i < 6; i += 1) assert.equal((await fail(t, '203.0.113.51', { recoveryCode: 'AAAA-AAAA-AAAA-AAAA' })).status, 401)
  assert.equal((await fail(t, '203.0.113.51', { code: t.wrongCode() })).status, 429)
}
check('password, code and recovery guesses share the wait', sharedRefusalAcrossFactors)
mutant('failures are not recorded', { file: LIMITS, find: 'const state = await recordFailedLogin(shop, attempt.lockoutKey)', replace: 'const state = { locked: false }' }, sharedRefusalAcrossFactors)

async function perAccount(options) {
  const t = await ready(options)
  let refused = 0
  for (let i = 0; i < 30; i += 1) assert.equal((await fail(t, `198.51.100.${i}`)).status, 401)
  const res = await fail(t, '192.0.2.1', {})
  if (res.status === 429) refused += 1
  assert.equal(refused, 1, 'the account allowance is spent across networks')
  t.wait(16)
  assert.equal((await fail(t, '192.0.2.1', {})).status, 200, 'and returns after the window')
}
check('many networks share one allowance per account, and it comes back', perAccount)
mutant('there is no account allowance', { file: LIMITS, find: 'max: ACCOUNT_MAX,', replace: 'max: 1000000,' }, perAccount)

async function perNetworkManyNames(options) {
  const t = await ready(options)
  for (let i = 0; i < 20; i += 1) assert.equal((await fail(t, '203.0.113.60', { username: `name${i}` })).status, 401)
  assert.equal((await fail(t, '203.0.113.60', { username: 'fresh' })).status, 429)
}
check('one network cannot walk through names', perNetworkManyNames)
mutant('there is no network allowance', { file: LIMITS, find: 'max: NETWORK_MAX,', replace: 'max: 1000000,' }, perNetworkManyNames)

async function globalCeiling(options) {
  const t = await ready(options)
  t.db.prepare("INSERT INTO rate_counters (bucket, client_key, window_start, count) VALUES ('console:signin:global', 'all', ?, 60)").run(Date.now())
  assert.equal((await fail(t, '192.0.2.77', {})).status, 429)
}
check('one ceiling covers all unknown browsers', globalCeiling)
mutant('there is no global ceiling', { file: LIMITS, find: 'max: GLOBAL_MAX,', replace: 'max: 1000000,' }, globalCeiling)

async function knownBrowserIsNotLockedOut(options) {
  const t = createConsole(options)
  const mine = t.browser('203.0.113.70')
  await t.setup(mine)
  assert.ok(mine.jar.has('__Host-flexos_console_dev'))
  // A stranger on the owner's own network, then strangers everywhere.
  for (let i = 0; i < 8; i += 1) await fail(t, '203.0.113.70')
  for (let i = 0; i < 30; i += 1) await fail(t, `198.51.100.${i}`)
  assert.equal((await t.signIn(t.browser('203.0.113.70'))).status, 429)
  assert.equal((await t.signIn(mine)).status, 200)
  const forged = t.browser('203.0.113.70')
  forged.jar.set('__Host-flexos_console_dev', 'aaaaaaaaaaaaaaaa.AAAA')
  assert.equal((await t.signIn(forged)).status, 429, 'a made-up device cookie earns nothing')
}
check('a browser that has signed in cannot be locked out by strangers', knownBrowserIsNotLockedOut)
mutant('every browser shares the same buckets', { file: LIMITS, find: 'if (from.deviceId) {', replace: 'if (false) {' }, knownBrowserIsNotLockedOut)

async function refusalsAreCheap(options) {
  const t = await ready(options)
  for (let i = 0; i < 7; i += 1) await fail(t, '203.0.113.80')
  t.log.length = 0
  assert.equal((await fail(t, '203.0.113.80')).status, 429)
  assert.deepEqual(t.log.filter((sql) => WRITES.test(sql)), [])
  assert.ok(t.log.length <= 2, t.log.join('\n'))
  t.env.CONSOLE_LIMITER = { limit: async () => ({ success: false }) }
  t.log.length = 0
  for (const res of [await fail(t, '192.0.2.5'), await t.browser().get('/setup'), await t.browser().get('/api/me')]) assert.equal(res.status, 429)
  assert.equal(t.log.length, 0, 'the edge limit answers before the database')
}
check('a refused caller writes nothing, and a flood reads nothing', refusalsAreCheap)
mutant('the edge limit is not asked', { file: 'console/src/index.ts', find: 'if (!allowed) return', replace: 'if (false) return' }, refusalsAreCheap)
mutant('the slot is written before the lock is read', { file: LIMITS, find: '  const lock = await getLoginLockoutState', replace: "  for (const gate of attempt.gates) await takeSlot(env, { ...gate, max: 1000 })\n  const lock = await getLoginLockoutState" }, refusalsAreCheap)

// The rows a count over one bucket and key has to read, whichever table holds the counts.
function rowsBehind(t, bucket) {
  const table = t.rows("SELECT name FROM sqlite_master WHERE name IN ('rate_counters', 'rate_limit_events')")[0].name
  return t.rows(`SELECT COUNT(*) AS n FROM ${table} WHERE bucket = ?`, bucket)[0].n
}

async function fullCeilingIsCheapToRefuse(options) {
  const t = await ready(options)
  let at = 0
  for (const batch of [25, 25, 10]) {
    for (let i = 0; i < batch; i += 1) assert.equal((await fail(t, `198.51.100.${at += 1}`)).status, 401)
    t.wait(16)
  }
  assert.equal(rowsBehind(t, 'console:signin:global'), 1, 'one row holds the whole count')
  t.log.length = 0
  assert.equal((await fail(t, '192.0.2.99', {})).status, 429)
  assert.ok(t.log.length <= 5, t.log.join('\n'))
  assert.deepEqual(t.log.filter((sql) => WRITES.test(sql)), [])
  for (const sql of t.log) {
    const plan = t.rows(`EXPLAIN QUERY PLAN ${sql}`, ...Array((sql.match(/\?/g) || []).length).fill(1)).map((r) => r.detail).join('; ')
    assert.ok(!/^SCAN|; SCAN/.test(plan), `${sql} -> ${plan}`)
  }
}
check('the ceiling keeps one row per bucket and a refusal reads a handful', fullCeilingIsCheapToRefuse)

const DEVICE = '__Host-flexos_console_dev'

// A copy of the owner's known-browser cookie, then the owner withdraws it.
async function oldCookieEarnsNothing(options) {
  for (const withdraw of ['signout-all', 'setup']) {
    const t = createConsole(options)
    const mine = t.browser('203.0.113.72')
    await t.setup(mine)
    const signed = await t.signIn(mine)
    assert.equal(signed.status, 200)
    const cookie = signed.cookies.find((c) => c.startsWith(`${DEVICE}=`))
    assert.ok(cookie.includes(`Max-Age=${90 * 24 * 60 * 60}`), cookie)
    const stolen = () => {
      const b = t.browser('203.0.113.73')
      b.jar.set(DEVICE, cookie.slice(DEVICE.length + 1).split(';')[0])
      return b
    }
    const lockNetwork = async () => { for (let i = 0; i < 8; i += 1) await fail(t, '203.0.113.73') }
    await lockNetwork()
    assert.equal((await t.signIn(stolen())).status, 200, 'the copy works until withdrawn')
    if (withdraw === 'signout-all') {
      const again = await t.signIn(mine)
      assert.equal((await mine.post('/api/signout-all', {}, { headers: { 'X-Console-Token': again.body.token } })).status, 200)
    } else {
      t.env.SETUP_CODE = 'c4a19f3e7b2d860a5e1c9d47f6038b2a'
      await t.setup(t.browser('192.0.2.2'))
      await lockNetwork()
    }
    assert.equal((await t.signIn(stolen())).status, 429, `after ${withdraw} the copy is a stranger`)
  }
}
check('the known-browser cookie is withdrawn by sign out everywhere and by a new setup', oldCookieEarnsNothing)
mutant('the generation is not compared', { file: 'console/src/session.ts', find: 'Number(match[1]) !== owner.browser_generation', replace: 'false' }, oldCookieEarnsNothing)

async function perDay(options) {
  const t = createConsole(options)
  const mine = t.browser('203.0.113.71')
  await t.setup(mine)
  let at = 0
  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < 25; i += 1) assert.equal((await fail(t, `198.51.100.${at += 1}`)).status, 401)
    t.wait(61)
  }
  assert.equal((await fail(t, '192.0.2.88', {})).status, 429, 'an unknown browser waits, whatever the hour allows')
  assert.equal((await t.signIn(mine)).status, 200, 'the known browser does not')
  t.wait(24 * 60)
  assert.equal((await fail(t, '192.0.2.88', {})).status, 200, 'the next day opens again')
}
check('unknown browsers share about a hundred wrong tries a day', perDay)
mutant('there is no daily ceiling', { file: LIMITS, find: 'max: DAY_MAX,', replace: 'max: 1000000,' }, perDay)

async function successCostsNoAllowance(options) {
  const t = await ready(options)
  for (let i = 0; i < 25; i += 1) assert.equal((await t.signIn(t.browser('203.0.113.90'))).status, 200)
  assert.equal(t.rows('SELECT * FROM rate_counters WHERE count > 0').length, 0)
}
check('successful sign-ins spend nothing', successCostsNoAllowance)
mutant('slots are kept after success', { file: LIMITS, find: 'succeed: async () => {\n      await release()', replace: 'succeed: async () => {' }, successCostsNoAllowance)

// Strangers have used up every shared allowance: the hour, the day and the owner's name.
function fillShared(t) {
  const put = t.db.prepare(`INSERT INTO rate_counters (bucket, client_key, window_start, count) VALUES (?, ?, ?, ?)
    ON CONFLICT(bucket, client_key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`)
  for (const [bucket, key, count] of [['console:signin:global', 'all', 60], ['console:signin:day', 'all', 100], ['console:signin:account', 'owner', 30]]) {
    put.run(bucket, key, Date.now(), count)
  }
}
const sharedCounts = (t) => t.rows("SELECT bucket, count FROM rate_counters WHERE bucket IN ('console:signin:global', 'console:signin:day', 'console:signin:account') ORDER BY bucket")

async function recoveryPassesFullCeilings(options) {
  const t = createConsole(options)
  const mine = t.browser('203.0.113.60')
  await t.setup(mine)
  fillShared(t)
  assert.equal((await t.signIn(t.browser('192.0.2.10'))).status, 429, 'password and code still wait')
  const before = sharedCounts(t)
  assert.equal((await t.signIn(t.browser('192.0.2.11'), { recoveryCode: t.owner.recovery[0] })).status, 200)
  assert.deepEqual(sharedCounts(t), before, 'it takes nothing from the shared allowance')
  // Sign out everywhere makes the owner's own browser a stranger again.
  t.freshStep()
  const signed = await t.signIn(mine, { recoveryCode: t.owner.recovery[1] })
  assert.equal(signed.status, 200)
  assert.equal((await mine.post('/api/signout-all', {}, { headers: { 'X-Console-Token': signed.body.token } })).status, 200)
  assert.equal((await t.signIn(mine, { recoveryCode: t.owner.recovery[2] })).status, 200)
}
check('a right recovery code gets a new browser in while strangers hold every shared limit', recoveryPassesFullCeilings)
mutant('recovery waits with everyone else', { file: 'console/src/signin.ts', find: 'if (!admission.ok && useRecovery', replace: 'if (false && useRecovery' }, recoveryPassesFullCeilings)

async function recoveryWorksOnce(options) {
  const t = await ready(options)
  fillShared(t)
  const [code] = t.owner.recovery
  assert.equal((await t.signIn(t.browser('192.0.2.12'), { recoveryCode: code })).status, 200)
  assert.equal((await t.signIn(t.browser('192.0.2.13'), { recoveryCode: code })).status, 429)
  t.wait(24 * 60 + 1)
  assert.equal((await t.signIn(t.browser('192.0.2.14'), { recoveryCode: code })).status, 401)
}
check('a used recovery code is worth nothing', recoveryWorksOnce)

// A full ceiling must answer a right code with a wrong password exactly as it answers a made-up code.
async function fullCeilingTellsNothing(options) {
  const t = await ready(options)
  fillShared(t)
  const live = await t.signIn(t.browser('192.0.2.15'), { recoveryCode: t.owner.recovery[0], ...BAD })
  t.log.length = 0
  const made = await t.signIn(t.browser('192.0.2.16'), { recoveryCode: 'AAAA-AAAA-AAAA-AAAA' })
  assert.deepEqual(t.log.filter((sql) => WRITES.test(sql)), [], 'a made-up code writes nothing')
  assert.ok(t.log.length <= 6, t.log.join('\n'))
  for (const res of [live, made]) {
    assert.equal(res.status, 429)
    assert.deepEqual(Object.keys(res.body).sort(), ['code', 'requestId', 'retryAfterSeconds'])
    assert.equal(res.body.code, 'too_many_attempts')
  }
  assert.ok(Math.abs(live.body.retryAfterSeconds - made.body.retryAfterSeconds) <= 1)
  assert.deepEqual(t.rows("SELECT detail FROM audit_log WHERE event = 'signin_fail'").map((r) => r.detail), ['recovery'])
}
check('while the limits are full a right code with a wrong password looks like a made-up code', fullCeilingTellsNothing)
mutant('the difference is answered', { file: 'console/src/signin.ts', find: 'if (heldFor) return', replace: 'if (false) return' }, fullCeilingTellsNothing)

async function eachRecoveryCodeHasFewTries(options) {
  const t = await ready(options)
  fillShared(t)
  const [first, second] = t.owner.recovery
  for (let i = 0; i < 5; i += 1) assert.equal((await t.signIn(t.browser(`198.51.100.${i}`), { recoveryCode: first, ...BAD })).status, 429)
  t.log.length = 0
  assert.equal((await t.signIn(t.browser('192.0.2.17'), { recoveryCode: first })).status, 429, 'this code is spent for today')
  assert.deepEqual(t.log.filter((sql) => WRITES.test(sql)), [])
  assert.equal(t.rows("SELECT * FROM audit_log WHERE event = 'signin_fail' AND detail = 'recovery'").length, 5)
  assert.equal((await t.signIn(t.browser('192.0.2.18'), { recoveryCode: second })).status, 200, 'another code is not')
  assert.equal(t.rows("SELECT * FROM audit_log WHERE event = 'recovery_used'").length, 1)
  assert.equal(t.rows("SELECT * FROM audit_log WHERE event = 'signin_ok' AND detail = 'recovery'").length, 1)
  assert.ok(!t.rows('SELECT * FROM rate_counters').some((row) => row.client_key.includes(first.replace(/-/g, ''))), 'no code is stored in the clear')
}
check('each recovery code allows five tries a day past the shared limits, all audited', eachRecoveryCodeHasFewTries)
mutant('a code may be tried for ever', { file: LIMITS, find: 'max: RECOVERY_MAX,', replace: 'max: 1000000,' }, eachRecoveryCodeHasFewTries)

async function recoveryStillWaitsForItsNetwork(options) {
  const t = await ready(options)
  for (let i = 0; i < 6; i += 1) await fail(t, '203.0.113.61')
  assert.equal((await t.signIn(t.browser('203.0.113.61'), { recoveryCode: t.owner.recovery[0] })).status, 429)
  fillShared(t)
  assert.equal((await t.signIn(t.browser('203.0.113.61'), { recoveryCode: t.owner.recovery[0] })).status, 429)
}
check('a recovery code does not lift the wait on its own network', recoveryStillWaitsForItsNetwork)
// Twenty names and four real codes from one network, so neither a name's lock nor a code's count stops it.
async function recoveryPathHasNetworkLimit(options) {
  const t = createConsole(options)
  await t.setup()
  t.db.prepare("INSERT INTO rate_counters (bucket, client_key, window_start, count) VALUES ('console:signin:global', 'all', ?, 60)").run(Date.now())
  for (let i = 0; i < 20; i += 1) {
    const res = await t.signIn(t.browser('203.0.113.62'), { recoveryCode: t.owner.recovery[i % 4], username: `name${i}` })
    assert.equal(res.status, 429)
  }
  assert.equal((await t.signIn(t.browser('203.0.113.62'), { recoveryCode: t.owner.recovery[4] })).status, 429, 'the network has had its twenty')
  assert.equal((await t.signIn(t.browser('192.0.2.21'), { recoveryCode: t.owner.recovery[4] })).status, 200, 'another network is let in')
}
check('the recovery path has its own limit of twenty a network', recoveryPathHasNetworkLimit)
mutant('the recovery path has no network limit', { file: LIMITS, find: "      networkGate(from),\n      { bucket: 'console:signin:recovery'", replace: "      { bucket: 'console:signin:recovery'" }, recoveryPathHasNetworkLimit)

mutant('the recovery path has its own lock',{ file: LIMITS, find: 'lockoutKey: perNetworkLockoutKey(`signin:${name}`, from.ip),\n    gates: [\n      networkGate', replace: 'lockoutKey: `recovery:${codeHash}`,\n    gates: [\n      networkGate' }, recoveryStillWaitsForItsNetwork)

async function madeUpRecoveryCodesAreCapped(options) {
  const t = await ready(options)
  for (let i = 0; i < 30; i += 1) assert.equal((await t.signIn(t.browser(`198.51.100.${i}`), { recoveryCode: 'AAAA-AAAA-AAAA-AAAA' })).status, 401)
  assert.equal((await t.signIn(t.browser('192.0.2.19'), { recoveryCode: 'BBBB-BBBB-BBBB-BBBB' })).status, 429)
}
check('made-up recovery codes are stopped by the shared limits, as before', madeUpRecoveryCodesAreCapped)

async function setupGuessing(options) {
  const t = createConsole(options)
  const guess = (ip, setupCode) => t.browser(ip).post('/api/setup/start', { setupCode, username: 'owner', password: t.owner.password })
  for (let i = 0; i < 6; i += 1) assert.equal((await guess('203.0.113.95', 'wrong-code-wrong-code')).status, 401)
  assert.equal((await guess('203.0.113.95', t.env.SETUP_CODE)).status, 429)
  assert.equal((await guess('198.51.100.95', t.env.SETUP_CODE)).status, 200)
  t.wait(20)
  assert.equal((await guess('203.0.113.95', t.env.SETUP_CODE)).status, 200)
  // Past the write budget, strangers write nothing more and the right code still gets in.
  for (let i = 0; i < 60; i += 1) await guess(`192.0.2.${i}`, 'wrong-code-wrong-code')
  t.log.length = 0
  await guess('192.0.2.200', 'wrong-code-wrong-code')
  assert.deepEqual(t.log.filter((sql) => /^\s*INSERT INTO (login_lockouts|audit_log)/i.test(sql)), [])
  assert.equal((await guess('192.0.2.201', t.env.SETUP_CODE)).status, 200)
}
check('setup guesses lock the guessing network only, with a bounded number of writes', setupGuessing)
mutant('setup has no wait', { file: 'console/src/setup.ts', find: 'if (wait) return', replace: 'if (false) return' }, setupGuessing)
mutant('setup writes without a budget', { file: LIMITS, find: 'if (budget === null) return', replace: 'if (false) return' }, setupGuessing)

run()
