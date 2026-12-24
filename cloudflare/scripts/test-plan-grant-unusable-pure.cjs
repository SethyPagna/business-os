// A stored grant this build cannot use (lib/planGrant.ts): how often it is read
// again (lib/planPrime.ts), what it refuses (lib/productPlan.ts) and what cron
// health says (routes/runtime.ts). Real SQL over the real migrations.
//
// Run: node scripts/test-plan-grant-unusable-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')
const raw = openDb(loadAll())
const CONSOLE = 'https://console.example.test'
const HEALTH_SQL = 'SELECT value FROM settings WHERE key = @key'
const HEALTH_KEYS = ['success', 'healthy', 'problems', 'stateUpdatedAt', 'stale', 'pending', 'steps', 'heavy']

// A fresh set of modules: one isolate. `edit` changes a source file in memory, for the mutants.
function isolate(edit) {
  const statements = []
  const state = { fail: false }
  const db = {
    prepare(sql) {
      statements.push(sql.trim())
      const run = () => { if (state.fail) throw new Error('D1 down'); return raw.prepare(sql) }
      return { all: async (p) => run().all(p), get: async (p) => run().get(p) }
    },
  }
  const overrides = {
    'lib/db': { getDb: () => db },
    'lib/analytics': { recordAnalytics() {} },
    'lib/auth': { requireAuth: async (c, next) => { c.set('user', { id: 1, permissions: JSON.stringify({ settings: true }) }); return next() } },
    'lib/audit': { buildAuditStatement: () => ({}), changedFields: () => null },
    'lib/maintenance': { getMaintenance: async () => null },
    'lib/buildStamp': { getBuildStamp: () => ({ builtAt: new Date(0).toISOString() }) },
  }
  const cache = new Map()
  function load(rel) {
    if (cache.has(rel)) return cache.get(rel).exports
    let text = fs.readFileSync(path.join(SRC, rel), 'utf8')
    if (edit && edit.file === rel) {
      assert.ok(text.includes(edit.from), `mutant: ${rel} no longer contains ${edit.from}`)
      text = text.replace(edit.from, edit.to)
    }
    const output = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const mod = { exports: {} }
    cache.set(rel, mod)
    new Function('require', 'module', 'exports', output)((request) => {
      if (!request.startsWith('.')) return require(request)
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
      return overrides[target] || load(`${target}.ts`)
    }, mod, mod.exports)
    return mod.exports
  }
  const prime = load('lib/planPrime.ts')
  const runtime = load('routes/runtime.ts').default
  return {
    prime, statements, state,
    plan: load('lib/productPlan.ts'),
    guard: load('lib/planGuard.ts'),
    grants: load('lib/planGrant.ts'),
    at: (env, ms) => prime.loadPlanGrant(env, ms),
    grantReads: () => statements.filter((sql) => sql === prime.PLAN_GRANT_SQL).length,
    health: async (env) => (await runtime.request('/cron-health', {}, env)).json(),
  }
}

const flag = (value) => value === null
  ? raw.prepare("DELETE FROM system_flags WHERE key = 'plan_grant'").run({})
  : raw.prepare("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('plan_grant', @value)").run({ value: typeof value === 'string' ? value : JSON.stringify(value) })

const GRANT = {
  schema: 1, shop: 'bm', serial: 7, definition_version: 4, issued_at: '2026-12-22T09:00:00Z', full: false, enforcement: 'on',
  plan: { key: 'pro', name: { en: 'Pro', km: 'Pro' } },
  features: { ai: false, gdrive: true }, limits: { staff: 5 }, comes_with: {},
}
const grant = (over = {}) => ({ ...GRANT, ...over })
const connected = (over = {}) => ({ PLAN_CONSOLE_URL: CONSOLE, PRODUCT_PLAN: 'basic', PLAN_SHOP_ID: 'bm', ...over })
const has = (w, env) => ['backup_auto', 'gdrive', 'ai'].map((k) => w.plan.planHasFeature(env, k))
const UNUSABLE = [['not json', 'not json'], ['newer schema', grant({ schema: 2 })], ['another shop', grant({ shop: 'someone-else' })], ['no features', grant({ features: {} })]]
const TIERS = [['free', 15000], ['paid', 5000]]

const quietly = async (fn) => {
  const { error, warn } = console
  console.error = console.warn = () => {}
  try { return await fn() } finally { Object.assign(console, { error, warn }) }
}

const checks = {
  async remembered(make) {
    for (const [label, row] of UNUSABLE) {
      for (const [PLAN_TIER, period] of TIERS) {
        flag(row)
        const w = make()
        const env = connected({ PLAN_TIER })
        await w.at(env, 1000)
        await w.at(env, 1001)
        await w.at(env, 1000 + period - 1)
        assert.equal(w.grantReads(), 1, `${label} ${PLAN_TIER}: one read in the period`)
        await w.at(env, 1000 + period)
        assert.equal(w.grantReads(), 2, `${label} ${PLAN_TIER}: read again after it`)
        await w.at(env, 1000 + period + 1)
        assert.equal(w.grantReads(), 2, `${label} ${PLAN_TIER}: remembered again`)
      }
    }
  },

  async refusesNothing(make) {
    for (const [label, row] of UNUSABLE) {
      flag(row)
      const w = make()
      const env = connected()
      const refused = { env, json: () => 'refused' }
      for (const now of [1000, 1001]) {
        await w.at(env, now)
        assert.deepEqual(has(w, env), [true, true, true], label)
        assert.equal(w.plan.planEnforcement(env, 'ai'), 'off', label)
        assert.equal(w.guard.planGate(refused, 'ai'), null, label)
        assert.equal(await w.guard.limitGate(refused, 'staff', 1, async () => 1e9), null, label)
        assert.equal(w.plan.planLimit(env, 'staff').max, null, label)
      }
    }
  },

  async failedReadRetried(make) {
    flag(grant())
    const w = make()
    w.state.fail = true
    await w.at(connected(), 1000)
    await w.at(connected(), 1001)
    assert.equal(w.grantReads(), 2, 'nothing known: the next request reads again')
    flag('not json')
    const after = make()
    await after.at(connected(), 1000)
    after.state.fail = true
    await after.at(connected(), 100_000)
    await after.at(connected(), 100_001)
    assert.equal(after.grantReads(), 3, 'a failure after an unusable row is retried too')
    after.state.fail = false
    flag(grant())
    await after.at(connected(), 100_002)
    assert.deepEqual(has(after, connected()), [true, true, false], 'and the good grant is then followed')
  },

  async shopIdIgnoresCase(make) {
    flag(grant({ shop: 'shop-a' }))
    const w = make()
    const env = connected({ PLAN_SHOP_ID: 'Shop-A' })
    await w.at(env, 1000)
    assert.equal(w.grants.currentPlanGrant()?.serial, 7, 'PLAN_SHOP_ID in other case')
    flag(grant({ shop: 'SHOP-A', serial: 8 }))
    await w.at(env, 100_000)
    assert.equal(w.grants.currentPlanGrant().serial, 8, 'held grant in other case')
    flag(grant({ shop: 'shop-b', serial: 9 }))
    await w.at(env, 200_000)
    assert.equal(w.grants.currentPlanGrant().serial, 8, 'another shop is still refused')
  },

  async healthSaysUnreadable(make) {
    const env = connected()
    const after = async (w, row, now) => {
      flag(row)
      await w.at(env, now)
      return w.health(env)
    }
    for (const [label, row] of UNUSABLE) assert.equal((await after(make(), row, 1000)).planUnreadable, true, label)
    assert.equal('planUnreadable' in await after(make(), null, 1000), false, 'no row')
    const w = make()
    assert.equal('planUnreadable' in await after(w, grant(), 1000), false, 'good grant')
    assert.equal((await after(w, 'not json', 100_000)).planUnreadable, true, 'a held grant, then an unusable row')
    assert.equal('planUnreadable' in await after(w, grant(), 200_000), false, 'and a good one again')
    const down = make()
    down.state.fail = true
    flag('not json')
    await down.at(env, 1000)
    down.state.fail = false
    assert.equal('planUnreadable' in await down.health(env), false, 'a failed read is not an unusable row')
  },

  // Holds before and after the change: these counts and keys are the ones an unconnected shop had.
  async settingsAbsentUnchanged(make) {
    flag('not json')
    for (const env of [{}, { PRODUCT_PLAN: 'basic' }, { PLAN_SHOP_ID: 'bm' }]) {
      const w = make()
      await w.prime.primePlan({ env }, async () => {})
      await w.at(env, 1000)
      await w.at(env, 100_000)
      assert.deepEqual(w.statements, [], 'the request, queue and cron path runs no statement')
      const body = await w.health(env)
      assert.deepEqual(w.statements, [HEALTH_SQL, HEALTH_SQL], 'cron health reads its two rows only')
      assert.deepEqual(Object.keys(body), HEALTH_KEYS)
    }
  },
}

// Each mutant is one way to get this wrong; the named check must fail on it.
const MUTANTS = [
  ['an unusable row is not remembered', 'remembered', { file: 'lib/planPrime.ts', from: 'if (read || ', to: 'if (' }],
  ['remembered, but refusing', 'refusesNothing', { file: 'lib/productPlan.ts', from: 'planConnected(env) && !currentPlanGrant() && !(', to: 'planConnected(env) && !planGrantUnreadable() && !currentPlanGrant() && !(' }],
  ['a failed read is remembered', 'failedReadRetried', { file: 'lib/planPrime.ts', from: 'if (read || currentPlanGrant() || planRowMissing()) readAt', to: 'readAt' }],
  ['shop ids matched by case', 'shopIdIgnoresCase', { file: 'lib/planGrant.ts', from: 'a.toLowerCase() === b.toLowerCase()', to: 'a === b' }],
  ['a missing row shown as unreadable', 'healthSaysUnreadable', { file: 'lib/planGrant.ts', from: '(): boolean => unreadable', to: '(): boolean => unreadable || rowMissing' }],
]

const tests = [
  ...Object.entries(checks).map(([name, fn]) => ({ name, fn: () => fn(() => isolate()) })),
  ...MUTANTS.map(([label, name, edit]) => ({
    name: `red when ${label}`,
    fn: async () => {
      // Built once outside the expected failure, so a mutant that no longer applies is not counted as caught.
      isolate(edit)
      await assert.rejects(() => checks[name](() => isolate(edit)), assert.AssertionError)
    },
  })),
]

async function main() {
  // Node ends quietly with exit 0 when a check never settles, so the run counts as failed until the last check is done.
  process.exitCode = 1
  let failed = 0
  for (const t of tests) {
    try { await quietly(t.fn); console.log(`PASS ${t.name}`) } catch (error) { failed += 1; console.log(`FAIL ${t.name}\n  ${String(error.stack || error.message).split('\n').slice(0, 6).join('\n  ')}`) }
  }
  if (failed) { console.log(`test-plan-grant-unusable-pure.cjs FAILED (${failed})`); process.exit(1) }
  process.exitCode = 0
  console.log(`test-plan-grant-unusable-pure.cjs: ${tests.length} checks passed`)
}
main()
