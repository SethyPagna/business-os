// lib/planDefinition.ts (the rules a plan definition must pass) and
// ops/scripts/plans-build.mjs (the two generated copies of plans/definition.json).
// Each rule has a case that changes the real definition in one way and must be refused.
//
// Run: node scripts/test-plan-definition-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')

const cloudflareRoot = path.join(__dirname, '..')
const repoRoot = path.join(cloudflareRoot, '..')
const ts = require(path.join(cloudflareRoot, 'node_modules', 'typescript'))

function loadValidator() {
  const source = fs.readFileSync(path.join(cloudflareRoot, 'src', 'lib', 'planDefinition.ts'), 'utf8')
  assert.ok(!/^import\s/m.test(source), 'the validator has no imports')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const mod = { exports: {} }
  new Function('module', 'exports', outputText)(mod, mod.exports)
  return mod.exports
}

const { validatePlanDefinition: validate } = loadValidator()
const seed = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plans', 'definition.json'), 'utf8'))
const tests = []
const check = (name, fn) => tests.push({ name, fn })
const feature = (d, key) => d.features.find((f) => f.key === key)
const limit = (d, key) => d.limits.find((l) => l.key === key)

// [name, change, words the refusal must contain]
const refused = (name, change, words) => check(`refuses: ${name}`, () => {
  const d = structuredClone(seed)
  change(d)
  const problems = validate(d)
  assert.ok(problems.some((p) => p.includes(words)), `wanted "${words}", got ${JSON.stringify(problems)}`)
})

check('the seed passes, also against itself as the published one', () => {
  assert.deepEqual(validate(seed), [])
  assert.deepEqual(validate(seed, seed), [])
})

check('the seed has 22 features and limits with no numbers', () => {
  assert.equal(seed.features.length, 22)
  assert.ok(seed.limits.length > 0)
  for (const l of seed.limits) assert.deepEqual(Object.values(l.values), [null, null, null, null], l.key)
})

refused('unknown schema', (d) => { d.schema = 2 }, 'unknown schema')
refused('missing key', (d) => { delete d.features[0].key }, 'a key is missing')
refused('repeated key', (d) => { d.features[1].key = d.features[0].key }, 'is repeated')
for (const name of ['plans', 'groups', 'every_plan', 'features', 'ladders', 'limits']) {
  check(`refuses: a published key that is gone from ${name}`, () => {
    const published = structuredClone(seed)
    published[name].push({ ...published[name][published[name].length - 1], key: 'was_there' })
    assert.ok(validate(seed, published).some((p) => p === `${name}: published key was_there is gone`))
  })
}
refused('English missing', (d) => { d.features[0].label.en = ' ' }, 'is missing en')
refused('Khmer missing', (d) => { delete d.plans[0].summary.km }, 'is missing km')
refused('no text object', (d) => { d.groups[0].label = 'Selling' }, 'needs English and Khmer')
refused('long label', (d) => { d.features[0].label.en = 'x'.repeat(61) }, 'over 60 characters')
refused('markup in a text', (d) => { d.features[0].note.en = 'see <b>this</b>' }, 'markup characters')
refused('feature in a lower plan but not a higher one', (d) => { feature(d, 'telegram').in = ['pro', 'ultra'] }, 'but not in max')
refused('limit smaller in a higher plan', (d) => { limit(d, 'staff').values = { basic: 5, pro: 3, max: null, ultra: null } }, 'smaller in the higher plan pro')
refused('a number above an unlimited plan', (d) => { limit(d, 'staff').values.pro = null; limit(d, 'staff').values.basic = null; limit(d, 'staff').values.max = 5; limit(d, 'staff').values.ultra = null }, 'smaller in the higher plan max')
refused('a needed feature missing from a plan', (d) => { feature(d, 'ai').needs = ['branches_more'] }, 'which max lacks')
refused('an unknown needed feature', (d) => { feature(d, 'ai').needs = ['nothing'] }, 'needs an unknown feature')
refused('an earlier ladder step missing', (d) => { feature(d, 'backup_auto').in = ['ultra'] }, 'without the step before it')
refused('a base feature not in every plan', (d) => { feature(d, 'reports_core').in = ['pro', 'max', 'ultra'] }, 'must be in every plan')
refused('a planned feature named in a summary by its words', (d) => { d.plans[3].summary.en += ' Online payment.' }, 'names the planned feature online_pay')
refused('a planned feature named in a Khmer summary', (d) => { d.plans[3].summary.km += ' ' + feature(d, 'instalments').label.km }, 'names the planned feature instalments')
refused('a limit that is not a whole number', (d) => { limit(d, 'storage_mb').values.pro = 1.5 }, 'whole number of 0 or more')
refused('a negative limit', (d) => { limit(d, 'site_posts').values.basic = -1 }, 'whole number of 0 or more')
refused('staff below 1', (d) => { limit(d, 'staff').values.basic = 0 }, 'must be 1 or more')
refused('products below 1', (d) => { limit(d, 'products').values.basic = 0 }, 'must be 1 or more')
refused('sales a month that blocks', (d) => { limit(d, 'sales_month').mode = 'block' }, 'can only tell')
refused('more than 64 KB', (d) => { d.plans[0].summary.en = 'x'.repeat(70000) }, 'more than 64 KB')
refused('seven plans', (d) => { for (let i = 0; i < 3; i += 1) d.plans.push({ ...d.plans[0], key: `extra${i}` }) }, '1 to 6 plans')
refused('a price of zero', (d) => { d.plans[0].price_month = 0 }, 'positive number')
refused('an unknown plan in "in"', (d) => { feature(d, 'ai').in = ['max', 'ultra', 'mega'] }, 'must name known plans')
refused('a feature in no plan', (d) => { feature(d, 'ai').in = [] }, 'must name known plans')

refused('version below 1', (d) => { d.version = 0 }, 'version must be')
refused('published_at that is not a time', (d) => { d.published_at = 'yesterday' }, 'published_at')
refused('no currency', (d) => { d.currency = '' }, 'currency is missing')
refused('show_planned not true or false', (d) => { d.show_planned = 'yes' }, 'show_planned')
refused('a section that is not a list', (d) => { d.ladders = {} }, 'ladders must be a list')
refused('listed not true or false', (d) => { delete d.plans[0].listed }, 'listed must be')
refused('a group with no icon', (d) => { delete d.groups[0].icon }, 'has no icon')
refused('an unknown group', (d) => { d.features[0].group = 'other' }, 'no known group')
refused('a key that is both a feature and an every_plan item', (d) => { d.every_plan[0].key = 'website' }, 'also an every_plan item')
refused('an unknown status', (d) => { d.features[0].status = 'soon' }, 'unknown status')
refused('an unknown kind', (d) => { d.features[0].kind = 'other' }, 'unknown kind')
refused('needs that is not a list', (d) => { d.features[0].needs = null }, 'needs must be a list')
refused('a ladder of one step', (d) => { d.ladders[0].steps = ['reports_core'] }, 'two or more')
refused('a size with a figure', (d) => { d.sizes[2].values.basic.en = 'Up to 500' }, 'holds a figure')
refused('a size with a Khmer figure', (d) => { d.sizes[2].values.basic.km = '៥០០' }, 'holds a figure')
refused('a size missing for a plan', (d) => { delete d.sizes[0].values.max }, 'needs English and Khmer text')
refused('a limit with no unit', (d) => { d.limits[0].unit = '' }, 'has no unit')
refused('a limit with an unknown mode', (d) => { d.limits[0].mode = 'warn' }, 'mode must be')
refused('a limit value for an unknown plan', (d) => { d.limits[0].values.mega = 1 }, 'listed by plan')

check('the two committed copies are what the build writes', async () => {
  const build = await import(pathToFileURL(path.join(repoRoot, 'ops', 'scripts', 'plans-build.mjs')).href)
  const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8')
  assert.deepEqual(build.staleCopies(seed, read), [])
  const changed = structuredClone(seed)
  changed.plans[0].price_month = 9
  assert.deepEqual(build.staleCopies(changed, read), ['cloudflare/src/lib/planDefinition.generated.ts', 'site/plans.json'])
  assert.deepEqual(build.staleCopies(seed, (file) => (file === 'site/plans.json' ? read(file).replace('"pro"', '"max"') : read(file))), ['site/plans.json'])
  const run = spawnSync(process.execPath, [path.join(repoRoot, 'ops', 'scripts', 'plans-build.mjs'), '--check'], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
})

check('the page copy: listed plans only, "from" is the lowest of them, sizes in words, never a limit', async () => {
  const build = await import(pathToFileURL(path.join(repoRoot, 'ops', 'scripts', 'plans-build.mjs')).href)
  const d = structuredClone(seed)
  d.plans[1].listed = false
  limit(d, 'staff').values.basic = 3
  const page = JSON.parse(build.pageCopy(d))
  assert.deepEqual(page.plans.map((p) => p.key), ['basic', 'max', 'ultra'])
  assert.equal(page.features.find((f) => f.key === 'telegram').from, 'max')
  assert.deepEqual(page.sizes.map((s) => Object.keys(s.values)), seed.sizes.map(() => ['basic', 'max', 'ultra']))
  assert.ok(!('limits' in page))
})

async function main() {
  let failed = 0
  for (const t of tests) {
    try { await t.fn(); console.log(`PASS ${t.name}`) } catch (error) { failed += 1; console.log(`FAIL ${t.name}\n  ${error.message}`) }
  }
  if (failed) { console.log(`test-plan-definition-pure.cjs FAILED (${failed})`); process.exit(1) }
  console.log(`test-plan-definition-pure.cjs: ${tests.length} checks passed`)
}
main()
