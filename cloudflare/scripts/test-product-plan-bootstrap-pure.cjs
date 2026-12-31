// GET /api/auth/bootstrap carries system.plan (the product plan summary).
//
// Drives the REAL routes/auth.ts (harness/load_auth_route.cjs) over a migrated
// SQLite database. The baseline is the same handler with the one added line
// cut out, i.e. origin/main: the payload must equal it except for the new
// system.plan key, and the handler must not spend one more D1 statement.
//
// Run: node scripts/test-product-plan-bootstrap-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')

const PLAN_LINE = /^ *plan: productPlanSummary\(c\.env\),\r?\n/m
const authSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'auth.ts'), 'utf8')
assert.ok(PLAN_LINE.test(authSource), 'the bootstrap plan line moved: update this test')

function world({ plan, baseline = false }) {
  let current = null
  const h = createAuthHarness({
    overrides: {
      '../lib/auth': {
        hasSessionCookie: () => true,
        settingsThroughSession: async () => h.raw.prepare('SELECT key, value FROM settings').all(),
        getSessionUser: async () => current,
        requireAuth: async (c, next) => { c.set('user', current); return next() },
      },
    },
    mutate: baseline ? (text, rel) => (rel === 'routes/auth.ts' ? text.replace(PLAN_LINE, '') : text) : undefined,
  })
  if (plan !== undefined) h.env.PRODUCT_PLAN = plan
  current = h.addUser({ id: 7, username: 'dara', roleCode: 'admin' })
  let statements = 0
  const prepare = h.raw.prepare.bind(h.raw)
  h.raw.prepare = (sql) => { statements += 1; return prepare(sql) }
  return {
    async bootstrap() {
      statements = 0
      const res = await h.request('/bootstrap', 'GET', undefined, { actorId: 7 })
      // The data epoch tag is minted per database; it is the one value that differs between two worlds.
      if (res.body?.system?.runtime) delete res.body.system.runtime.dataEpoch
      // The user row carries a salted password hash and creation stamps, which differ between two databases.
      if (res.body?.user) res.body.user = { id: res.body.user.id, username: res.body.user.username, role_code: res.body.user.role_code }
      return { res, statements }
    },
  }
}

const tests = []
function check(name, fn) { tests.push({ name, fn }) }

check('unset: system.plan is exact, nothing else in the payload changes, no extra statement', async () => {
  const base = await world({ baseline: true }).bootstrap()
  const got = await world({}).bootstrap()
  assert.equal(base.res.status, 200, JSON.stringify(base.res.body))
  assert.equal(got.res.status, 200)
  assert.deepEqual(got.res.body.system.plan, { name: 'ultra', explicit: false, invalid: false, features: { backup_auto: true, gdrive: true, ai: true } })
  const { plan, ...systemWithoutPlan } = got.res.body.system
  const comparable = { ...got.res.body, system: systemWithoutPlan }
  for (const key of Object.keys(base.res.body)) assert.deepEqual(comparable[key], base.res.body[key], `payload key ${key}`)
  assert.deepEqual(Object.keys(comparable).sort(), Object.keys(base.res.body).sort())
  assert.equal(base.res.body.system.plan, undefined, 'control: the baseline has no plan key')
  assert.ok(base.statements > 0, 'control: the handler does read the database')
  assert.equal(got.statements, base.statements, 'zero extra D1 statements')
})

check('basic: system.plan is exact and the cost is the same', async () => {
  const base = await world({ baseline: true }).bootstrap()
  const got = await world({ plan: 'basic' }).bootstrap()
  assert.deepEqual(got.res.body.system.plan, { name: 'basic', explicit: true, invalid: false, features: { backup_auto: false, gdrive: false, ai: false } })
  assert.equal(got.statements, base.statements)
  assert.deepEqual(got.res.body.system.runtime, base.res.body.system.runtime, 'the Cloudflare plan readout is untouched')
})

check('an unknown PRODUCT_PLAN reads as ultra and flags itself', async () => {
  const original = console.warn
  console.warn = () => {}
  try {
    const got = await world({ plan: 'gold' }).bootstrap()
    assert.deepEqual(got.res.body.system.plan, { name: 'ultra', explicit: false, invalid: true, features: { backup_auto: true, gdrive: true, ai: true } })
  } finally { console.warn = original }
})

check('discrimination: the unset-equals-baseline assertion fails if the payload gains a key', async () => {
  const base = await world({ baseline: true }).bootstrap()
  const got = await world({}).bootstrap()
  assert.notDeepEqual(got.res.body, base.res.body, 'with the plan key left in, the payloads differ')
})

async function main() {
  let failed = 0
  for (const t of tests) {
    try { await t.fn(); console.log(`PASS ${t.name}`) } catch (error) { failed += 1; console.log(`FAIL ${t.name}\n  ${String(error.stack || error.message).split('\n').slice(0, 6).join('\n  ')}`) }
  }
  if (failed) { console.log(`test-product-plan-bootstrap-pure.cjs FAILED (${failed})`); process.exit(1) }
  console.log(`test-product-plan-bootstrap-pure.cjs: ${tests.length} checks passed`)
}
main()
