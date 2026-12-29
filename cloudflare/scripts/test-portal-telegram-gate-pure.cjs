// G38 S3c: the gate (lib/portalTelegramGate.ts). Tests T-C1 and T-C2 of AMEND-g38-lean-writes-1.2 section 11.3, and the
// pause on the last stage of the day's database allowance.
// No network, no D1 (a counting fake). PORTAL_LIB_ROOT points the test at a scratch copy of src/lib (mutant runs).
// Run: node scripts/test-portal-telegram-gate-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const cloudflareRoot = path.join(__dirname, '..')
const libRoot = process.env.PORTAL_LIB_ROOT || path.join(cloudflareRoot, 'src', 'lib')
const ts = require(path.join(cloudflareRoot, 'node_modules', 'typescript'))

// The governor's memory, as lib/readBudgetCount.ts exposes it. Its own tests prove the real one.
const governor = { mode: 'off', reading: null }
const governorCounter = { modeNow: () => governor.mode, reading: () => governor.reading }

const compiled = new Map([['readBudgetCount', { exports: { governorCounter } }]])
function loadLib(name) {
  if (compiled.has(name)) return compiled.get(name).exports
  const file = path.join(libRoot, `${name}.ts`)
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  })
  const mod = { exports: {} }
  compiled.set(name, mod)
  const localRequire = (request) => (request.startsWith('./') ? loadLib(request.slice(2)) : require(request))
  new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(mod.exports, localRequire, mod, file, libRoot)
  return mod.exports
}

const gateLib = loadLib('portalTelegramGate')
const { getPlanLimits, __resetPlanTierCacheForTests } = loadLib('planTier')
const { GOVERNOR_ZONES } = loadLib('readBudget')

const GOOD_ENV = () => ({
  PORTAL_ABUSE_HMAC_SECRET: 'NOT-A-REAL-portal-value-of-32-chars-or-more',
  PORTAL_TELEGRAM_BOT_TOKEN: '123456:TEST',
  PORTAL_TELEGRAM_WEBHOOK_SECRET: 'NOT-A-REAL-webhook-value-of-32-chars-or-more',
})
const BOT = '123456:example_test_bot'
const ON = { enabled: true, bot: BOT }

let passed = 0
const tests = []
function check(name, fn) { tests.push({ name, fn }) }

// ---------------------------------------------------------------- T-C1
check('T-C1 available when all six conditions hold, with the default address list or a list of its own', async () => {
  assert.equal(await gateLib.telegramSigninAvailable(GOOD_ENV(), ON), true)
  assert.equal(await gateLib.telegramSigninAvailable({ ...GOOD_ENV(), PORTAL_TELEGRAM_WEBHOOK_CIDRS: '149.154.160.0/20' }, ON), true)
})

check('T-C1 the switch off: false, and a fully set up shop is still reported as set up', async () => {
  assert.equal(await gateLib.telegramSigninAvailable(GOOD_ENV(), { ...ON, enabled: false }), false)
  assert.equal(await gateLib.telegramSigninConfigured(GOOD_ENV()), true)
})

check('T-C1 the switch on in a shop that set nothing up: false', async () => {
  assert.equal(await gateLib.telegramSigninAvailable({}, ON), false)
  assert.equal(await gateLib.telegramSigninConfigured({}), false)
})

check('T-C1 the webhook secret missing, short, or equal to the bot token: false', async () => {
  for (const value of [undefined, '', 'short-secret', '123456:TEST', 'has spaces in it but is long enough to pass length 32']) {
    assert.equal(await gateLib.telegramSigninAvailable({ ...GOOD_ENV(), PORTAL_TELEGRAM_WEBHOOK_SECRET: value }, ON), false, String(value))
  }
  const same = 'NOT-A-REAL-webhook-value-of-32-chars-or-more'
  assert.equal(await gateLib.telegramSigninAvailable({ ...GOOD_ENV(), PORTAL_TELEGRAM_WEBHOOK_SECRET: same, TELEGRAM_BOT_TOKEN: same }, ON), false)
})

check('T-C1 no bot connected, a name Telegram never gives, or the bot of another token: false (no default bot)', async () => {
  for (const bot of [undefined, null, '', ':', 'example_test_bot', ':example_test_bot', 'null:example_test_bot', '654321:example_test_bot', '123456', '123456:', '123456:abcd', '123456:1abcde', '123456:bad-name_bot', `123456:${'x'.repeat(33)}`]) {
    assert.equal(await gateLib.telegramSigninAvailable(GOOD_ENV(), { enabled: true, bot }), false, String(bot))
    assert.equal(gateLib.telegramBotName({}, bot), null, `${bot}, without a token`)
  }
  assert.equal(gateLib.telegramBotName(GOOD_ENV(), BOT), 'example_test_bot')
  assert.equal(gateLib.telegramBotName(GOOD_ENV(), gateLib.storedBot(GOOD_ENV(), 'Another_Bot')), 'Another_Bot', 'what Connect stores is what is read')
})

check('T-C1 a name in the settings file goes first, with or without a leading @; one that is no name counts for nothing', async () => {
  for (const value of ['file_name_bot', '@file_name_bot']) assert.equal(gateLib.telegramBotName({ ...GOOD_ENV(), PORTAL_TELEGRAM_BOT_USERNAME: value }, BOT), 'file_name_bot')
  for (const value of ['', '@', 'abcd', '@@file_name_bot']) assert.equal(gateLib.telegramBotName({ ...GOOD_ENV(), PORTAL_TELEGRAM_BOT_USERNAME: value }, BOT), 'example_test_bot', value)
})

check('T-C1 the abuse secret missing or under 32 characters: false (review 2.2)', async () => {
  for (const value of [undefined, '', 'x'.repeat(31)]) {
    assert.equal(await gateLib.telegramSigninAvailable({ ...GOOD_ENV(), PORTAL_ABUSE_HMAC_SECRET: value }, ON), false, String(value))
  }
})

check('T-C1 the bot token missing or without a usable id: false', async () => {
  for (const value of [undefined, '', 'nocolon', 'abc:TEST', '0123:TEST']) {
    assert.equal(await gateLib.telegramSigninAvailable({ ...GOOD_ENV(), PORTAL_TELEGRAM_BOT_TOKEN: value }, ON), false, String(value))
  }
})

check('T-C1 an address list that does not parse: false', async () => {
  for (const value of ['0.0.0.0/0', '149.154.160.0/20,bad', '10.0.0.1/24']) {
    assert.equal(await gateLib.telegramSigninAvailable({ ...GOOD_ENV(), PORTAL_TELEGRAM_WEBHOOK_CIDRS: value }, ON), false, value)
  }
})

// ---------------------------------------------------------------- the pause
check('the pause: only on the last stage, only while the governor enforces, only on a plan it enforces on; an unknown stage pauses nothing', async () => {
  const zonesPausing = (tier) => {
    __resetPlanTierCacheForTests()
    const env = { PLAN_TIER: tier }
    assert.equal(getPlanLimits(env).governorEnforces, tier === 'free', `the fixture really selects the ${tier} plan`)
    return GOVERNOR_ZONES.filter((zone) => { governor.reading = { zone }; return gateLib.telegramSigninPaused(env) })
  }
  try {
    governor.mode = 'on'
    assert.deepEqual(zonesPausing('paid'), [])
    assert.deepEqual(zonesPausing('free'), ['black'])
    governor.reading = null
    assert.equal(gateLib.telegramSigninPaused({}), false, 'nothing learned yet')
    for (const mode of ['off', 'shadow']) {
      governor.mode = mode
      assert.deepEqual(zonesPausing('free'), [], mode)
    }
  } finally {
    governor.mode = 'off'
    governor.reading = null
    __resetPlanTierCacheForTests()
  }
})

// ---------------------------------------------------------------- T-C2
function fakeDb(plan) {
  const state = { calls: 0, sql: [] }
  state.prepare = (sql) => ({
    async all() {
      state.calls += 1
      state.sql.push(sql)
      return plan(state.calls)
    },
  })
  return state
}
const PERIOD = getPlanLimits({}).portalTelegramGateMemoSeconds * 1000
const T0 = Date.UTC(2026, 10, 24, 8, 0, 0)
const SHOP = 'Example Shop'
const rows = (value) => [{ key: 'business_name', value: SHOP }, { key: gateLib.TELEGRAM_SIGNIN_BOT_KEY, value: BOT }, { key: gateLib.TELEGRAM_SIGNIN_SWITCH_KEY, value }]
const rowOn = () => rows('true')
const IS_ON = { enabled: true, everSet: true, shopName: SHOP, bot: BOT }

check('T-C2 the switch is on only for the text true; no row is off', async () => {
  for (const [value, enabled] of [['true', true], ['TRUE', false], ['True', false], [' true ', false], ['false', false], ['1', false], ['yes', false], ['', false], [null, false], [true, false]]) {
    gateLib.resetPortalTelegramGateMemo()
    assert.deepEqual(await gateLib.readPortalTelegramGate({}, fakeDb(() => rows(value)), T0), { enabled, everSet: true, shopName: SHOP, bot: BOT }, String(value))
  }
  gateLib.resetPortalTelegramGateMemo()
  assert.deepEqual(await gateLib.readPortalTelegramGate({}, fakeDb(() => []), T0), { enabled: false, everSet: false, shopName: '', bot: '' })
  gateLib.resetPortalTelegramGateMemo()
  assert.deepEqual(await gateLib.readPortalTelegramGate({}, fakeDb(() => [{ key: 'business_name', value: 'true' }]), T0), { enabled: false, everSet: false, shopName: 'true', bot: '' },'a shop called "true" does not switch it on')
})

check('T-C2 the memo: one S-G1 per period, a second one after it; it reads the switch and the shop name', async () => {
  gateLib.resetPortalTelegramGateMemo()
  const db = fakeDb(rowOn)
  const first = await gateLib.readPortalTelegramGate({}, db, T0)
  const again = await gateLib.readPortalTelegramGate({}, db, T0 + PERIOD - 1)
  assert.deepEqual(first, IS_ON)
  assert.deepEqual(again, first)
  assert.equal(db.calls, 1)
  await gateLib.readPortalTelegramGate({}, db, T0 + PERIOD)
  assert.equal(db.calls, 2)
  assert.equal(db.sql[0], `SELECT key, value FROM settings WHERE key IN ('${gateLib.TELEGRAM_SIGNIN_SWITCH_KEY}', '${gateLib.TELEGRAM_SIGNIN_BOT_KEY}', 'business_name')`)
})

check('A3 concurrent requests with an empty memo each run their own S-G1 (no read is shared while in flight)', async () => {
  gateLib.resetPortalTelegramGateMemo()
  const db = fakeDb(rowOn)
  const answers = await Promise.all([1, 2, 3].map(() => gateLib.readPortalTelegramGate({}, db, T0)))
  assert.equal(db.calls, 3)
  for (const answer of answers) assert.deepEqual(answer, IS_ON)
  await gateLib.readPortalTelegramGate({}, db, T0 + 1000)
  assert.equal(db.calls, 3, 'the resolved value is still shared through the memo')
})

const settlesWithin = (promise, ms) => Promise.race([promise.then(() => true, () => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))])

check('A3 a first read that never settles does not leave the second request waiting', async () => {
  gateLib.resetPortalTelegramGateMemo()
  const db = fakeDb((call) => (call === 1 ? new Promise(() => {}) : rowOn()))
  void gateLib.readPortalTelegramGate({}, db, T0)
  const second = gateLib.readPortalTelegramGate({}, db, T0)
  assert.equal(await settlesWithin(second, 500), true, 'the second request answered')
  assert.deepEqual(await second, IS_ON)
  assert.equal(db.calls, 2)
})

check('A3 a rejected first read does not change the second request answer', async () => {
  gateLib.resetPortalTelegramGateMemo()
  const db = fakeDb((call) => (call === 1 ? Promise.reject(new Error('D1 cancelled')) : rowOn()))
  const first = gateLib.readPortalTelegramGate({}, db, T0)
  const second = gateLib.readPortalTelegramGate({}, db, T0)
  assert.equal(await settlesWithin(second, 500), true)
  assert.deepEqual(await second, IS_ON)
  assert.equal(await settlesWithin(first, 500), true, 'the failed request also answers (off, or the value the second read just stored)')
})

check('T-C2 a failed first read counts as switch off, and that answer is memoised for the period', async () => {
  gateLib.resetPortalTelegramGateMemo()
  const db = fakeDb(() => { throw new Error('D1 down') })
  assert.equal((await gateLib.readPortalTelegramGate({}, db, T0)).enabled, false)
  await gateLib.readPortalTelegramGate({}, db, T0 + 1000)
  assert.equal(db.calls, 1)
})

check('T-C2 a failed refresh keeps the previous value for one more period, then goes off; a later success recovers', async () => {
  gateLib.resetPortalTelegramGateMemo()
  let fail = false
  const db = fakeDb(() => { if (fail) throw new Error('D1 down'); return rowOn() })
  assert.equal((await gateLib.readPortalTelegramGate({}, db, T0)).enabled, true)
  fail = true
  assert.equal((await gateLib.readPortalTelegramGate({}, db, T0 + PERIOD)).enabled, true, 'kept for one more period')
  assert.equal((await gateLib.readPortalTelegramGate({}, db, T0 + PERIOD + 1000)).enabled, true, 'still inside the extra period')
  assert.equal(db.calls, 2)
  assert.equal((await gateLib.readPortalTelegramGate({}, db, T0 + 2 * PERIOD)).enabled, false, 'second failure is off')
  fail = false
  assert.equal((await gateLib.readPortalTelegramGate({}, db, T0 + 3 * PERIOD)).enabled, true)
})

// R2-1 (review F1): the grace decision is made once per refresh outcome, against the memo as it is when the outcome lands.
check('R2-1 two concurrent failed refreshes use one grace: both answer on, and a request later in the period still does', async () => {
  for (const burst of [2, 3]) {
    gateLib.resetPortalTelegramGateMemo()
    let fail = false
    const db = fakeDb(() => { if (fail) return Promise.reject(new Error('D1 blip')); return rowOn() })
    assert.equal((await gateLib.readPortalTelegramGate({}, db, T0)).enabled, true)
    fail = true
    const t1 = T0 + PERIOD + 1
    const answers = await Promise.all(Array.from({ length: burst }, () => gateLib.readPortalTelegramGate({}, db, t1)))
    assert.deepEqual(answers.map((g) => g.enabled), Array(burst).fill(true), `burst of ${burst}`)
    fail = false
    assert.equal((await gateLib.readPortalTelegramGate({}, db, t1 + 1000)).enabled, true, 'inside the one grace period')
    assert.equal(db.calls, 1 + burst, 'the memo answered the later request')
  }
})

check('R2-1 a slow failure that settles after a newer success changes nothing; the later failure still gets its grace', async () => {
  gateLib.resetPortalTelegramGateMemo()
  let mode = 'ok'
  let rejectSlow
  const db = fakeDb(() => {
    if (mode === 'slow') return new Promise((_, reject) => { rejectSlow = reject })
    if (mode === 'fail') return Promise.reject(new Error('D1 blip'))
    return rowOn()
  })
  assert.equal((await gateLib.readPortalTelegramGate({}, db, T0)).enabled, true)
  mode = 'slow'
  const slow = gateLib.readPortalTelegramGate({}, db, T0 + PERIOD)
  mode = 'ok'
  const t1 = T0 + PERIOD + 5
  assert.equal((await gateLib.readPortalTelegramGate({}, db, t1)).enabled, true)
  rejectSlow(new Error('D1 slow failure'))
  assert.equal((await slow).enabled, true, 'the slow request answers with the newer success')
  mode = 'fail'
  const t2 = t1 + PERIOD
  assert.equal((await gateLib.readPortalTelegramGate({}, db, t2)).enabled, true, 'the success kept its unused grace')
})

check('T-C1 source: no shop, bot username, host or chat id literal in the S3c lib files', async () => {
  for (const name of ['portalTelegramGate', 'portalTelegramSignIn', 'portalTelegramText']) {
    const file = path.join(libRoot, `${name}.ts`)
    assert.ok(fs.existsSync(file), `${name}.ts is there to be read`)
    const text = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(text, /t\.me\/|https?:\/\/|leang|\bbot\d|_bot\b/i, name)
  }
})

;(async () => {
  for (const { name, fn } of tests) {
    try {
      await fn()
      passed += 1
    } catch (error) {
      console.error(`FAIL ${name}\n${error && error.stack ? error.stack : error}`)
      process.exitCode = 1
    }
  }
  console.log(`${passed}/${tests.length} portal telegram gate checks passed`)
})()
