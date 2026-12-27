// lib/productPlan.ts -- the sellable plan (basic < pro < max < ultra).
//
// The property that matters most: an UNSET PRODUCT_PLAN (the first shop) is
// ultra with nothing explicit, every enforced feature available, so no
// response that carries the plan changes behaviour. Also pinned: the catalog
// shape, the enforced list, the resolve rules (an unknown word never shrinks
// a shop), the plan x feature matrix and the exact refusal body.
//
// Run: node scripts/test-product-plan-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const cloudflareRoot = path.join(__dirname, '..')
const ts = require(path.join(cloudflareRoot, 'node_modules', 'typescript'))

function loadLib(name) {
  const sourcePath = path.join(cloudflareRoot, 'src', 'lib', `${name}.ts`)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: `${name}.ts`,
  })
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', outputText)((request) => (request.startsWith('./') ? loadLib(request.slice(2)) : require(request)), mod, mod.exports)
  return mod.exports
}

const P = loadLib('productPlan')
const DEFINITION = JSON.parse(fs.readFileSync(path.join(cloudflareRoot, '..', 'plans', 'definition.json'), 'utf8'))
const tests = []
function check(name, fn) { tests.push({ name, fn }) }

const EXPECTED = {
  website: ['pro', 'built'], site_editor: ['pro', 'built'], reports_core: ['basic', 'built'], roles_builtin: ['basic', 'built'],
  accounts: ['pro', 'planned'], loyalty: ['pro', 'partly'], telegram: ['pro', 'built'], inv_check: ['pro', 'built'],
  roles_custom: ['pro', 'built'], import: ['pro', 'built'], backup_auto: ['pro', 'built'],
  online_orders: ['max', 'planned'], branch2: ['max', 'built'], ai: ['max', 'built'], gdrive: ['max', 'built'],
  reports_all: ['max', 'built'], import_history: ['max', 'built'],
  branches_more: ['ultra', 'planned'], own_brand: ['ultra', 'planned'], instalments: ['ultra', 'planned'],
  online_pay: ['ultra', 'planned'], migration_service: ['ultra', 'built'],
}
const ENFORCED = ['backup_auto', 'gdrive', 'ai']

check('plans are the four, in rank order', () => {
  assert.deepEqual([...P.PRODUCT_PLANS], ['basic', 'pro', 'max', 'ultra'])
})

check('catalog: exactly the 22 keys, valid plans and statuses, nothing else', () => {
  const keys = Object.keys(P.PRODUCT_FEATURES)
  assert.equal(new Set(keys).size, keys.length)
  assert.equal(keys.length, 22)
  assert.deepEqual([...keys].sort(), Object.keys(EXPECTED).sort())
  for (const [key, feature] of Object.entries(P.PRODUCT_FEATURES)) {
    assert.ok(P.PRODUCT_PLANS.includes(feature.plan), `${key} plan`)
    assert.ok(['built', 'partly', 'planned'].includes(feature.status), `${key} status`)
    assert.deepEqual([feature.plan, feature.status], EXPECTED[key], key)
  }
})

check('catalog is the one in plans/definition.json: keys in order, start plan, status', () => {
  const lowest = (feature) => DEFINITION.plans.map((p) => p.key).find((p) => feature.in.includes(p))
  assert.deepEqual(Object.entries(P.PRODUCT_FEATURES), DEFINITION.features.map((f) => [f.key, { plan: lowest(f), status: f.status }]))
  assert.deepEqual([...P.PRODUCT_PLANS], DEFINITION.plans.map((p) => p.key))
})

check('enforced list is exactly the three and a subset of the catalog', () => {
  assert.deepEqual([...P.ENFORCED_FEATURES], ENFORCED)
  for (const key of P.ENFORCED_FEATURES) assert.ok(key in P.PRODUCT_FEATURES)
})

check('resolve: unset, empty, spaces -> ultra, not explicit, not invalid', () => {
  for (const env of [{}, { PRODUCT_PLAN: '' }, { PRODUCT_PLAN: '   ' }, { PRODUCT_PLAN: undefined }, null, undefined]) {
    P.__resetProductPlanCacheForTests()
    assert.deepEqual(P.resolveProductPlan(env), { plan: 'ultra', explicit: false, invalid: false })
  }
})

check('resolve: each plan, trimmed and any case, is explicit', () => {
  for (const [raw, plan] of [['basic', 'basic'], ['Pro', 'pro'], [' MAX ', 'max'], ['ultra', 'ultra'], ['  Basic\n', 'basic']]) {
    P.__resetProductPlanCacheForTests()
    assert.deepEqual(P.resolveProductPlan({ PRODUCT_PLAN: raw }), { plan, explicit: true, invalid: false }, raw)
  }
})

check('resolve: a wrong word is ultra, invalid, warns once naming the value', () => {
  P.__resetProductPlanCacheForTests()
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    assert.deepEqual(P.resolveProductPlan({ PRODUCT_PLAN: 'Platinum' }), { plan: 'ultra', explicit: false, invalid: true })
    P.resolveProductPlan({ PRODUCT_PLAN: 'platinum' })
  } finally { console.warn = original }
  assert.equal(warnings.length, 1, 'one warning per isolate')
  assert.match(warnings[0], /platinum/)
  assert.equal(P.planHasFeature({ PRODUCT_PLAN: 'platinum' }, 'ai'), true, 'an unknown value never shrinks a shop')
})

check('resolve reads once per isolate', () => {
  P.__resetProductPlanCacheForTests()
  assert.equal(P.resolveProductPlan({ PRODUCT_PLAN: 'basic' }).plan, 'basic')
  assert.equal(P.resolveProductPlan({ PRODUCT_PLAN: 'max' }).plan, 'basic')
})

check('matrix: every plan x every enforced feature', () => {
  const rank = (p) => P.PRODUCT_PLANS.indexOf(p)
  for (const plan of P.PRODUCT_PLANS) {
    for (const key of ENFORCED) {
      P.__resetProductPlanCacheForTests()
      assert.equal(P.planHasFeature({ PRODUCT_PLAN: plan }, key), rank(plan) >= rank(EXPECTED[key][0]), `${plan} ${key}`)
    }
  }
  const spot = { basic: [false, false, false], pro: [true, false, false], max: [true, true, true], ultra: [true, true, true] }
  for (const [plan, [b, g, a]] of Object.entries(spot)) {
    P.__resetProductPlanCacheForTests()
    assert.deepEqual(P.productPlanSummary({ PRODUCT_PLAN: plan }).features, { backup_auto: b, gdrive: g, ai: a }, plan)
  }
})

check('not-enforced and unknown keys are available on every plan', () => {
  for (const plan of P.PRODUCT_PLANS) {
    P.__resetProductPlanCacheForTests()
    for (const key of Object.keys(EXPECTED).filter((k) => !ENFORCED.includes(k)).concat(['no_such_key'])) {
      assert.equal(P.planHasFeature({ PRODUCT_PLAN: plan }, key), true, `${plan} ${key}`)
    }
  }
})

check('summary: exact shape for unset and for basic', () => {
  P.__resetProductPlanCacheForTests()
  assert.deepEqual(P.productPlanSummary({}), { name: 'ultra', explicit: false, invalid: false, features: { backup_auto: true, gdrive: true, ai: true } })
  P.__resetProductPlanCacheForTests()
  assert.deepEqual(P.productPlanSummary({ PRODUCT_PLAN: 'basic' }), { name: 'basic', explicit: true, invalid: false, features: { backup_auto: false, gdrive: false, ai: false } })
})

check('refusal body is exact', () => {
  assert.deepEqual(P.planRefusalBody('gdrive'), { success: false, error: 'This feature is not part of your plan.', code: 'plan_feature_unavailable', feature: 'gdrive' })
})

check('module imports only types and the generated definition, which imports only a type', () => {
  const imports = (name) => fs.readFileSync(path.join(cloudflareRoot, 'src', 'lib', name), 'utf8').split(/\r?\n/).filter((line) => /^import\s/.test(line))
  assert.deepEqual(imports('productPlan.ts'), ["import type { Env } from '../index'", "import { PLAN_DEFINITION } from './planDefinition.generated'", "import { PLAN_GUARD_MAP, type PlanGuardEntry } from './planGuardMap'", "import { currentPlanGrant, planConnected, planGrantUnreadable, planRowMissing, type PlanGrant } from './planGrant'"])
  assert.deepEqual(imports('planGrant.ts'), ["import type { Env } from '../index'"])
  assert.deepEqual(imports('planDefinition.generated.ts'), ["import type { PlanDefinition } from './planDefinition'"])
  assert.deepEqual(imports('planGuardMap.ts'), [])
})

async function main() {
  let failed = 0
  for (const t of tests) {
    try { await t.fn(); console.log(`PASS ${t.name}`) } catch (error) { failed += 1; console.log(`FAIL ${t.name}\n  ${error.message}`) }
  }
  if (failed) { console.log(`test-product-plan-pure.cjs FAILED (${failed})`); process.exit(1) }
  console.log(`test-product-plan-pure.cjs: ${tests.length} checks passed`)
}
main()
