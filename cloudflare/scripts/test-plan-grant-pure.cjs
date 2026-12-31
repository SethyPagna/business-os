// A connected shop's stored grant: lib/planGrant.ts, how it is read
// (lib/planPrime.ts) and the fail-safe table of lib/productPlan.ts. The flags
// rows are real SQL over the real migrations.
//
// Run: node scripts/test-plan-grant-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')
const raw = openDb(loadAll())
const CONSOLE = 'https://console.example.test'
const OLD_SQL = 'SELECT key, value FROM system_flags WHERE key IN (@switches, @epoch)'
const EPOCH = 'a'.repeat(32)

// A fresh set of modules: one isolate.
function isolate() {
  const statements = []
  const state = { fail: false }
  const db = {
    prepare(sql) {
      statements.push(sql)
      const run = () => { if (state.fail) throw new Error('D1 down'); return raw.prepare(sql) }
      return { all: async (p) => { await state.hold; return run().all(p) }, get: async (p) => run().get(p) }
    },
  }
  const cache = new Map()
  const overrides = { './db': { getDb: () => db }, './analytics': { recordAnalytics() {} } }
  function load(rel) {
    if (cache.has(rel)) return cache.get(rel).exports
    const output = ts.transpileModule(fs.readFileSync(path.join(SRC, rel), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const mod = { exports: {} }
    cache.set(rel, mod)
    new Function('require', 'module', 'exports', output)((request) => {
      if (overrides[request]) return overrides[request]
      if (!request.startsWith('.')) return require(request)
      return load(`${path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))}.ts`)
    }, mod, mod.exports)
    return mod.exports
  }
  const prime = load('lib/planPrime.ts')
  let clock = 1000
  return {
    prime, statements, state,
    switches: load('lib/readSwitches.ts'),
    plan: load('lib/productPlan.ts'),
    guard: load('lib/planGuard.ts'),
    grants: load('lib/planGrant.ts'),
    // The next read after the memo period, as a later request would make it.
    async read(env) { clock += 60_000; await prime.loadPlanGrant(env, clock) },
    at: (env, ms) => prime.loadPlanGrant(env, ms),
  }
}

const flag = (key, value) => value === null
  ? raw.prepare('DELETE FROM system_flags WHERE key = @key').run({ key })
  : raw.prepare('INSERT OR REPLACE INTO system_flags (key, value) VALUES (@key, @value)').run({ key, value: typeof value === 'string' ? value : JSON.stringify(value) })
const reset = () => { for (const key of ['plan_grant', 'read_switches', 'data_epoch']) flag(key, null) }

const GRANT = {
  schema: 1, shop: 'bm', serial: 7, definition_version: 4, issued_at: '2026-12-22T09:00:00Z', full: false, enforcement: 'on',
  plan: { key: 'pro', name: { en: 'Pro', km: 'Pro' } },
  features: { ai: false, gdrive: true }, limits: { staff: 5, products: null }, comes_with: { ai: 'Max' },
}
const grant = (over = {}) => ({ ...GRANT, ...over })
const connected = (over = {}) => ({ PLAN_CONSOLE_URL: CONSOLE, PRODUCT_PLAN: 'max', ...over })
const has = (w, env) => ['backup_auto', 'gdrive', 'ai'].map((k) => w.plan.planHasFeature(env, k))

const tests = []
const check = (name, fn) => tests.push({ name, fn: async () => { reset(); await fn() } })

check('not connected: no statement, and a stored grant is never used', async () => {
  flag('plan_grant', grant({ features: { ai: false, gdrive: false, backup_auto: false } }))
  for (const env of [{}, { PLAN_CONSOLE_URL: '' }, { PLAN_CONSOLE_URL: '  ' }]) {
    const w = isolate()
    await w.read(env)
    assert.deepEqual(w.statements, [])
    assert.equal(w.grants.currentPlanGrant(), null)
    assert.deepEqual(has(w, env), [true, true, true])
    assert.deepEqual(w.plan.productPlanSummary(env), { name: 'ultra', explicit: false, invalid: false, features: { backup_auto: true, gdrive: true, ai: true } })
  }
  // Even with a good grant already held by the isolate, an unconnected env never asks it.
  const w = isolate()
  await w.read(connected())
  assert.equal(w.grants.currentPlanGrant().serial, 7)
  assert.deepEqual(has(w, { PRODUCT_PLAN: 'max' }), [true, true, true])
})

check('not connected: primePlan and loadPlanGrant run no statement at all', async () => {
  const w = isolate()
  let passed = 0
  await w.prime.primePlan({ env: {} }, async () => { passed += 1 })
  await w.prime.loadPlanGrant({ PRODUCT_PLAN: 'basic' })
  assert.equal(passed, 1)
  assert.deepEqual(w.statements, [])
  // The switch statement itself is the one it was.
  assert.equal(w.switches.SWITCH_ROWS_SQL, OLD_SQL)
})

check('only an https address connects a shop', async () => {
  flag('plan_grant', grant({ features: { ai: false, gdrive: false, backup_auto: false } }))
  for (const PLAN_CONSOLE_URL of ['off', 'false', '0', 'none', 'true', 'https', 'https://', 'http://console.example.test', 'console.example.test', 'https:console.example.test', 'https://two words', 0, false]) {
    const w = isolate()
    const env = { PLAN_CONSOLE_URL }
    await w.read(env)
    assert.equal(w.grants.planConnected(env), false, String(PLAN_CONSOLE_URL))
    assert.deepEqual(w.statements, [], String(PLAN_CONSOLE_URL))
    assert.deepEqual(has(w, env), [true, true, true], String(PLAN_CONSOLE_URL))
  }
  const { planConnected } = isolate().grants
  for (const PLAN_CONSOLE_URL of [CONSOLE, ' https://console.example.test/ ', 'HTTPS://console.example.test']) assert.equal(planConnected({ PLAN_CONSOLE_URL }), true, PLAN_CONSOLE_URL)
})

check('no Worker config in the repository connects a shop', async () => {
  for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
    assert.ok(!fs.readFileSync(path.join(__dirname, '..', file), 'utf8').includes('PLAN_CONSOLE_URL'), file)
  }
})

check('connected: one statement per memo period, of the one grant row', async () => {
  flag('plan_grant', grant())
  const w = isolate()
  let passed = 0
  await w.prime.primePlan({ env: connected() }, async () => { passed += 1 })
  assert.equal(passed, 1)
  assert.deepEqual(w.statements, [w.prime.PLAN_GRANT_SQL])
  assert.deepEqual(has(w, connected()), [true, true, false])
  for (const [env, period] of [[connected({ PLAN_TIER: 'free' }), 15000], [connected({ PLAN_TIER: 'paid' }), 5000]]) {
    const one = isolate()
    await one.at(env, 1000)
    await one.at(env, 1000 + period - 1)
    assert.equal(one.statements.length, 1, `${env.PLAN_TIER}: no statement while fresh`)
    await one.at(env, 1000 + period)
    assert.equal(one.statements.length, 2, `${env.PLAN_TIER}: read again after the period`)
  }
})

// Holds every read open until released.
function holdReads(w) {
  let release
  w.state.hold = new Promise((resolve) => { release = resolve })
  return () => { w.state.hold = undefined; release() }
}
const crowd = (w, env, now) => Array.from({ length: 10 }, () => w.at(env, now).then(() => has(w, env)))

check('requests arriving together share one read, cold and after the memo ends', async () => {
  flag('plan_grant', grant())
  const w = isolate()
  let release = holdReads(w)
  const cold = crowd(w, connected(), 1000)
  release()
  for (const answer of await Promise.all(cold)) assert.deepEqual(answer, [true, true, false], 'every waiter has the grant')
  assert.equal(w.statements.length, 1)
  flag('plan_grant', grant({ serial: 8, features: { ai: true } }))
  release = holdReads(w)
  const warm = crowd(w, connected(), 100_000)
  // All but the one reading answer at once from the grant in hand.
  for (const answer of await Promise.all(warm.slice(1))) assert.deepEqual(answer, [true, true, false])
  release()
  assert.deepEqual(await warm[0], [true, true, true])
  assert.equal(w.statements.length, 2)
})

check('requests arriving together share one failed read; the next one reads again', async () => {
  const w = isolate()
  const env = connected({ PRODUCT_PLAN: 'basic' })
  w.state.fail = true
  const release = holdReads(w)
  await quietly(async () => {
    const cold = crowd(w, env, 1000)
    release()
    for (const answer of await Promise.all(cold)) assert.deepEqual(answer, [true, true, true])
    assert.equal(w.statements.length, 1)
    await w.at(env, 1001)
  })
  assert.equal(w.statements.length, 2)
})

check('a read that never settles holds no other request for good', async () => {
  flag('plan_grant', grant())
  const w = isolate()
  w.state.hold = new Promise(() => {})
  w.at(connected(), 1000)
  w.state.hold = undefined
  let timer
  const waited = await Promise.race([w.at(connected(), 1001).then(() => true), new Promise((resolve) => { timer = setTimeout(resolve, 8000, false) })])
  clearTimeout(timer)
  assert.equal(waited, true)
  assert.deepEqual(has(w, connected()), [true, true, false])
})

check('connected, grant good: it decides, whatever PRODUCT_PLAN says', async () => {
  flag('plan_grant', grant())
  const w = isolate()
  const env = connected({ PRODUCT_PLAN: 'basic' })
  await w.read(env)
  assert.deepEqual(has(w, env), [true, true, false], 'a key the grant does not name is included')
  assert.deepEqual(w.plan.productPlanSummary(env), { name: 'pro', explicit: true, invalid: false, features: { backup_auto: true, gdrive: true, ai: false } })
  assert.deepEqual(w.plan.planLimit(env, 'staff'), { max: 5, mode: 'block', enforcement: 'on' })
  assert.equal(w.plan.planLimit(env, 'products').max, null)
  assert.equal(w.plan.planLimit(env, 'site_posts').max, null, 'a limit the grant does not name is no limit')
})

check('connected: full means every feature and no limit; off and watch refuse nothing', async () => {
  flag('plan_grant', grant({ full: true, features: { ai: false } }))
  const full = isolate()
  await full.read(connected())
  assert.deepEqual(has(full, connected()), [true, true, true])
  assert.equal(full.plan.planLimit(connected(), 'staff').max, null)
  for (const [enforcement, counted] of [['off', 0], ['watch', 1]]) {
    flag('plan_grant', grant({ enforcement }))
    const w = isolate()
    await w.read(connected())
    assert.equal(w.plan.planHasFeature(connected(), 'ai'), true, enforcement)
    assert.equal(w.guard.planGate({ env: connected(), json: () => 'refused' }, 'ai'), null, enforcement)
    assert.equal(w.guard.watchedPlanRefusals().ai || 0, counted, enforcement)
    assert.equal(await w.guard.limitGate({ env: connected(), json: () => 'refused' }, 'staff', 1, async () => 99), null, enforcement)
  }
})

check('a grant over 30 days old removes and adds nothing', async () => {
  flag('plan_grant', grant({ issued_at: '2025-01-01T00:00:00Z' }))
  const w = isolate()
  await w.read(connected())
  assert.deepEqual(has(w, connected()), [true, true, false])
})

check('database read fails: the last grant this isolate held stays', async () => {
  flag('plan_grant', grant())
  const w = isolate()
  await w.read(connected())
  w.state.fail = true
  const error = console.error
  console.error = () => {}
  try { await w.read(connected()) } finally { console.error = error }
  assert.equal(w.statements.length, 2)
  assert.deepEqual(has(w, connected()), [true, true, false])
})

check('row gone or unreadable: the last grant stays; a newer good one replaces it', async () => {
  flag('plan_grant', grant())
  const w = isolate()
  await w.read(connected())
  for (const bad of [null, 'not json', grant({ schema: 2, features: {} }), grant({ enforcement: 'maybe' })]) {
    flag('plan_grant', bad)
    await w.read(connected())
    assert.deepEqual(has(w, connected()), [true, true, false], String(JSON.stringify(bad)).slice(0, 40))
  }
  flag('plan_grant', grant({ serial: 8, features: { ai: true, gdrive: false } }))
  await w.read(connected())
  assert.deepEqual(has(w, connected()), [true, false, true])
})

const logged = async (fn) => {
  const lines = []
  const { error } = console
  console.error = (...a) => lines.push(a.join(' '))
  try { await fn() } finally { console.error = error }
  return lines.join('\n')
}

check('an older grant, or another shop\'s, never replaces the one held', async () => {
  const held = grant({ serial: 9 })
  flag('plan_grant', held)
  const w = isolate()
  await w.read(connected())
  const open = { ai: true, gdrive: false }
  const refused = [
    ['another shop', grant({ shop: 'someone-else', serial: 10, issued_at: '2026-12-23T09:00:00Z', features: open }), /another shop/],
    ['lower serial, same time', grant({ serial: 3, features: open }), /older/],
    ['issued earlier', grant({ serial: 3, issued_at: '2026-12-01T09:00:00Z', features: open }), /older/],
    ['issued earlier, higher serial', grant({ serial: 30, issued_at: '2026-12-01T09:00:00Z', features: open }), /older/],
    ['same serial and time, other content', grant({ serial: 9, features: open }), /older/],
  ]
  for (const [label, row, reason] of refused) {
    flag('plan_grant', row)
    const text = await logged(() => w.read(connected()))
    assert.deepEqual(has(w, connected()), [true, true, false], label)
    assert.match(text, reason, label)
    assert.ok(!text.includes('someone-else') && !text.includes('"'), `${label}: nothing from the row is logged`)
  }
  // The same row read again is not a refusal.
  flag('plan_grant', held)
  assert.equal(await logged(() => w.read(connected())), '')
  // Issued later wins, also when a new link started the serial again.
  flag('plan_grant', grant({ serial: 1, issued_at: '2026-12-24T09:00:00Z', features: open }))
  await w.read(connected())
  assert.deepEqual(has(w, connected()), [true, false, true])
})

check('PLAN_SHOP_ID: another shop\'s grant is refused even by an isolate that holds none', async () => {
  flag('plan_grant', grant({ shop: 'someone-else', features: { ai: false } }))
  const w = isolate()
  const env = connected({ PLAN_SHOP_ID: 'bm' })
  assert.match(await logged(() => w.read(env)), /another shop/)
  assert.equal(w.grants.currentPlanGrant(), null)
  assert.deepEqual(has(w, env), [true, true, true])
  flag('plan_grant', grant())
  await w.read(env)
  assert.deepEqual(has(w, env), [true, true, false])
})

const quietly = async (fn) => {
  const { error, warn } = console
  console.error = console.warn = () => {}
  try { return await fn() } finally { Object.assign(console, { error, warn }) }
}
const nothingRefused = async (w, env, label) => {
  assert.deepEqual(has(w, env), [true, true, true], label)
  assert.equal(w.plan.planEnforcement(env, 'ai'), 'off', label)
  assert.equal(w.guard.planGate({ env, json: () => 'refused' }, 'ai'), null, label)
  assert.equal(await w.guard.limitGate({ env, json: () => 'refused' }, 'staff', 1, async () => 1e9), null, label)
  assert.equal(w.plan.productPlanSummary(env).features.backup_auto, true, label)
}

check('first read fails, nothing held: nothing is refused and the next request reads again', async () => {
  flag('plan_grant', grant())
  for (const PRODUCT_PLAN of ['basic', 'max', '', 'platinum']) {
    const w = isolate()
    const env = connected({ PRODUCT_PLAN })
    w.state.fail = true
    await quietly(() => w.at(env, 1000))
    await quietly(() => nothingRefused(w, env, PRODUCT_PLAN))
    // No memo of a failure: the very next request, well inside the period, asks again and gets the grant.
    w.state.fail = false
    await w.at(env, 1001)
    assert.equal(w.statements.length, 2, PRODUCT_PLAN)
    assert.deepEqual(has(w, env), [true, true, false], PRODUCT_PLAN)
  }
})

check('first read finds an unusable row, nothing held: nothing is refused and it is read again after the period', async () => {
  for (const bad of ['not json', grant({ schema: 2 }), grant({ enforcement: 'maybe' })]) {
    flag('plan_grant', bad)
    const w = isolate()
    const env = connected({ PRODUCT_PLAN: 'basic' })
    await quietly(() => w.at(env, 1000))
    await quietly(() => nothingRefused(w, env, JSON.stringify(bad).slice(0, 40)))
    await quietly(() => w.at(env, 1001))
    assert.equal(w.statements.length, 1, 'remembered')
    await quietly(() => w.read(env))
    assert.equal(w.statements.length, 2)
  }
})

check('a grant that names no features is not a grant: reported, never "everything"', async () => {
  const empty = grant({ serial: 8, features: {} })
  flag('plan_grant', grant())
  const w = isolate()
  await w.read(connected())
  flag('plan_grant', empty)
  assert.match(await logged(() => w.read(connected())), /names no features/)
  assert.deepEqual(has(w, connected()), [true, true, false], 'the held one stays')
  assert.equal(w.grants.currentPlanGrant().serial, 7)
  const cold = isolate()
  const env = connected({ PRODUCT_PLAN: 'basic' })
  assert.match(await logged(() => cold.at(env, 1000)), /names no features/)
  assert.equal(cold.grants.currentPlanGrant(), null)
  await quietly(() => nothingRefused(cold, env, 'nothing held'))
  await quietly(() => cold.at(env, 1001))
  assert.equal(cold.statements.length, 1, 'remembered for the period')
  // "Everything" is said with full, which needs no list.
  flag('plan_grant', grant({ full: true, features: {} }))
  await cold.read(env)
  assert.equal(cold.grants.currentPlanGrant().full, true)
})

check('no grant at all: PRODUCT_PLAN with the built-in definition, enforced', async () => {
  for (const [plan, expected] of [['basic', [false, false, false]], ['pro', [true, false, false]], ['ultra', [true, true, true]]]) {
    const w = isolate()
    const env = connected({ PRODUCT_PLAN: plan })
    await w.read(env)
    assert.deepEqual(has(w, env), expected, plan)
    assert.equal(w.plan.planEnforcement(env, 'ai'), 'on')
    assert.equal(w.plan.planLimit(env, 'staff').enforcement, 'on')
  }
  const down = isolate()
  down.state.fail = true
  const error = console.error
  console.error = () => {}
  try { await down.read(connected({ PRODUCT_PLAN: 'ultra' })) } finally { console.error = error }
  assert.deepEqual(has(down, connected({ PRODUCT_PLAN: 'ultra' })), [true, true, true])
})

check('no grant and no valid PRODUCT_PLAN: the plan is not known, nothing is refused', async () => {
  for (const PRODUCT_PLAN of ['', 'platinum']) {
    const w = isolate()
    const env = connected({ PRODUCT_PLAN })
    await quietly(async () => {
      await w.read(env)
      await nothingRefused(w, env, PRODUCT_PLAN)
    })
  }
})

check('PRODUCT_PLAN without a console: the three are refused, a later feature only when told to enforce', async () => {
  const w = isolate()
  assert.deepEqual(has(w, { PRODUCT_PLAN: 'basic' }), [false, false, false])
  assert.equal(w.plan.planEnforcement({ PRODUCT_PLAN: 'basic' }, 'telegram'), 'off')
  assert.equal(w.plan.planEnforcement({ PRODUCT_PLAN: 'basic', PLAN_ENFORCEMENT: 'on' }, 'telegram'), 'on')
})

check('"row missing" is true for no row and false again once any row is read, usable or not', async () => {
  const env = connected({ PRODUCT_PLAN: 'basic' })
  for (const row of ['not json', grant({ schema: 2 }), grant({ shop: 'someone-else' }), grant()]) {
    flag('plan_grant', null)
    const w = isolate()
    const shop = { ...env, PLAN_SHOP_ID: 'bm' }
    await w.read(shop)
    assert.equal(w.grants.planRowMissing(), true, 'no row')
    assert.deepEqual(has(w, shop), [false, false, false], 'no row: PRODUCT_PLAN stands in')
    flag('plan_grant', row)
    await quietly(() => w.read(shop))
    assert.equal(w.grants.planRowMissing(), false, JSON.stringify(row).slice(0, 40))
    if (!w.grants.currentPlanGrant()) await nothingRefused(w, shop, JSON.stringify(row).slice(0, 40))
  }
})

check('grant shape: every field is checked, unknown fields are accepted', async () => {
  const { parsePlanGrant } = isolate().grants
  assert.equal(parsePlanGrant(JSON.stringify(grant({ later: 'field' }))).serial, 7)
  const bad = [
    { schema: '1' }, { shop: '' }, { shop: 5 }, { issued_at: null }, { issued_at: 'yesterday' }, { serial: -1 }, { serial: 1.5 }, { definition_version: '4' }, { full: 'yes' },
    { enforcement: 'ON' }, { plan: null }, { plan: { key: '', name: GRANT.plan.name } }, { plan: { key: 'pro' } }, { plan: { key: 'pro', name: { en: 'Pro' } } },
    { features: null }, { features: { ai: 'no' } }, { limits: { staff: -1 } }, { limits: { staff: '5' } }, { limits: [] }, { comes_with: { ai: 1 } },
  ]
  for (const over of bad) assert.equal(parsePlanGrant(JSON.stringify(grant(over))), null, JSON.stringify(over))
  for (const text of [null, undefined, '', '[]', '"x"']) assert.equal(parsePlanGrant(text), null, String(text))
})

check('old and new Worker on each other\'s rows', async () => {
  const w = isolate()
  flag('data_epoch', EPOCH)
  // A new database read by an older Worker: its statement returns its own two rows, the grant row is invisible to it.
  flag('plan_grant', grant())
  const actor = { epoch: 1, setAt: '2026-12-22T00:00:00Z', setBy: 1 }
  flag('read_switches', w.switches.serializeReadSwitches(null, { name: 'probe', entry: { state: 'on', rate: 0 } }, actor))
  const old = raw.prepare(OLD_SQL).all(w.switches.SWITCH_ROWS_PARAMS)
  assert.deepEqual(old.map((r) => r.key).sort(), ['data_epoch', 'read_switches'])
  // A flip writes its own row only: the grant survives it.
  const before = raw.prepare("SELECT value FROM system_flags WHERE key = 'plan_grant'").get({}).value
  const current = raw.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get({}).value
  const next = w.switches.serializeReadSwitches(current, { name: 'probe', entry: { state: 'off', rate: 0 } }, { ...actor, epoch: 2 })
  raw.prepare(w.switches.SWITCH_FLIP_UPSERT_SQL).run({ key: 'read_switches', value: next, expected: current, off: 1 })
  assert.equal(raw.prepare("SELECT value FROM system_flags WHERE key = 'plan_grant'").get({}).value, before)
  // An older database read by this Worker: the switches and epoch read as before, no grant.
  flag('plan_grant', null)
  const fresh = isolate()
  await fresh.read(connected())
  assert.equal(await fresh.switches.readDataEpoch(connected()), EPOCH)
  assert.equal(fresh.grants.currentPlanGrant(), null)
})

check('the request, queue and cron entry points load the grant', async () => {
  const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8').replace(/\r\n/g, '\n')
  const prime = index.indexOf("app.use('/api/*', primePlan)")
  assert.ok(prime > index.indexOf('isMaintenanceGatedRequest(c.req.method, c.req.path, maintenance.mode)'), 'after the maintenance gate')
  assert.ok(prime > 0 && prime < index.indexOf("late('/api/settings'"), 'before every route')
  const jobs = fs.readFileSync(path.join(SRC, 'jobs.ts'), 'utf8').replace(/\r\n/g, '\n')
  const queue = jobs.slice(jobs.indexOf('async queue('), jobs.indexOf('async scheduled('))
  assert.ok(queue.indexOf('await loadPlanGrant(env)') > 0 && queue.indexOf('await loadPlanGrant(env)') < queue.indexOf('batch.queue ==='))
  const scheduled = jobs.slice(jobs.indexOf('async scheduled('))
  assert.ok(scheduled.indexOf('await loadPlanGrant(env)') > 0 && scheduled.indexOf('await loadPlanGrant(env)') < scheduled.indexOf('dispatchCron('))
})

async function main() {
  // Node ends quietly with exit 0 when a check never settles, so the run counts as failed until the last check is done.
  process.exitCode = 1
  let failed = 0
  for (const t of tests) {
    try { await t.fn(); console.log(`PASS ${t.name}`) } catch (error) { failed += 1; console.log(`FAIL ${t.name}\n  ${String(error.stack || error.message).split('\n').slice(0, 8).join('\n  ')}`) }
  }
  if (failed) { console.log(`test-plan-grant-pure.cjs FAILED (${failed})`); process.exit(1) }
  process.exitCode = 0
  console.log(`test-plan-grant-pure.cjs: ${tests.length} checks passed`)
}
main()
