// Console plan editor: a draft of what each plan includes, behind the owner session. Every write is
// checked by the plan definition's own rules, audited with before and after, safe to send twice, and
// published nowhere. Run: node scripts/test-console-plans-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { createConsole, suite } = require('../console/test/harness.cjs')

const { check, mutant, run } = suite()
const PLANS = 'console/src/plans.ts'
const WRITES = /^\s*(INSERT|UPDATE|DELETE)/i

async function signedIn(options) {
  const t = createConsole(options)
  const b = t.browser()
  await t.setup(b)
  const res = await t.signIn(b)
  assert.equal(res.status, 200)
  const save = (revision, changes, extra = {}) => b.post('/api/plans/draft', { revision, changes }, { headers: { 'X-Console-Token': res.body.token, ...extra } })
  const view = async () => (await b.get('/api/plans')).body
  return { t, b, save, view }
}
const limit = (key, plan, value) => ({ kind: 'limit', key, plan, value })
const from = (key, plan) => ({ kind: 'feature', key, from: plan })
const auditRows = (t) => t.rows("SELECT * FROM audit_log WHERE event = 'plan_draft_changed'")
const draftRows = (t) => t.rows('SELECT * FROM plan_draft')
const untouched = (t) => assert.deepEqual([draftRows(t), auditRows(t)], [[], []])
const limitsOf = (body, key) => body.limits.find((l) => l.key === key).values
const fromOf = (body, key) => body.features.find((f) => f.key === key).from

async function startsAsTheDefinition(options) {
  const { t, view } = await signedIn(options)
  const body = await view()
  const seed = t.load('src/lib/planDefinition.generated.ts').PLAN_DEFINITION
  assert.equal(body.revision, 0)
  assert.deepEqual(body.plans.map((p) => p.key), seed.plans.map((p) => p.key))
  assert.deepEqual(body.features.map((f) => f.key), seed.features.map((f) => f.key))
  assert.deepEqual(body.limits.map((l) => l.key), seed.limits.map((l) => l.key))
  assert.equal(fromOf(body, 'ai'), 'max')
  assert.equal(fromOf(body, 'reports_core'), 'basic')
  untouched(t)
}
check('the editor starts from the built-in definition and reading writes nothing', startsAsTheDefinition)

async function signedOutOrForeignWritesNothing(options) {
  const { t, b, save } = await signedIn(options)
  const stranger = t.browser('198.51.100.9')
  assert.equal((await stranger.get('/api/plans')).status, 401)
  assert.equal((await stranger.post('/api/plans/draft', { revision: 0, changes: [limit('staff', 'basic', 3)] })).status, 401)
  assert.equal((await b.post('/api/plans/draft', { revision: 0, changes: [limit('staff', 'basic', 3)] })).status, 403, 'no token')
  assert.equal((await save(0, [limit('staff', 'basic', 3)], { 'X-Console-Token': 'f'.repeat(64) })).status, 403, 'wrong token')
  assert.equal((await save(0, [limit('staff', 'basic', 3)], { Origin: 'https://evil.example' })).status, 403, 'other site')
  assert.equal((await save(0, [limit('staff', 'basic', 3)], { 'Content-Type': 'text/plain' })).status, 415)
  untouched(t)
}
check('plans need the owner session, the token and the console\'s own page', signedOutOrForeignWritesNothing)
mutant('the routes are open', [
  { file: 'console/src/index.ts', find: "app.post('/api/plans/draft', requireSession, ", replace: "app.post('/api/plans/draft', " },
], signedOutOrForeignWritesNothing)

async function savedAndAudited(options) {
  const { t, save, view } = await signedIn(options)
  const res = await save(0, [limit('staff', 'basic', 3)])
  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.revision, 1)
  assert.equal(limitsOf(res.body, 'staff').basic, 3)
  assert.deepEqual(await view(), res.body)
  const next = await save(1, [from('ai', 'pro')])
  assert.equal(next.body.revision, 2)
  assert.equal(fromOf(next.body, 'ai'), 'pro')
  // Only what the owner changed is stored; the rest comes from the version that reads it.
  assert.deepEqual(JSON.parse(draftRows(t)[0].content), { set: { 'limit.staff.basic': 3, 'feature.ai.from': 'pro' }, stale: {} })
  const [first, second] = auditRows(t)
  assert.equal(first.actor, 'owner')
  assert.ok(!Number.isNaN(Date.parse(first.at)))
  assert.ok(first.network)
  assert.deepEqual([JSON.parse(first.before_value), JSON.parse(first.after_value)], [{ 'limit.staff.basic': null }, { 'limit.staff.basic': 3 }])
  assert.deepEqual([JSON.parse(second.before_value), JSON.parse(second.after_value)], [{ 'feature.ai.from': 'max' }, { 'feature.ai.from': 'pro' }])
}
check('a change is kept in the draft and audited with who, when, before and after', savedAndAudited)
mutant('no audit row is written', { file: PLANS, find: '    planChangeStatement(', replace: '    false && planChangeStatement(' }, savedAndAudited)

async function twiceIsOnce(options) {
  const { t, save } = await signedIn(options)
  assert.equal((await save(0, [limit('staff', 'basic', null)])).body.revision, 0, 'what is already so writes nothing')
  untouched(t)
  const first = await save(0, [limit('staff', 'basic', 3)])
  // The same request again, as a browser that lost the answer would send it.
  t.log.length = 0
  const again = await save(0, [limit('staff', 'basic', 3)])
  assert.equal(again.status, 200)
  assert.deepEqual(again.body, first.body)
  assert.deepEqual(t.log.filter((sql) => WRITES.test(sql)), [])
  assert.equal(auditRows(t).length, 1)
}
check('the same write sent twice changes and audits once', twiceIsOnce)
mutant('an unchanged write is saved again', { file: PLANS, find: 'if (!Object.keys(after).length) return', replace: 'if (false) return' }, twiceIsOnce)

async function staleEditorIsRefused(options) {
  const { t, save, view } = await signedIn(options)
  await save(0, [limit('staff', 'basic', 3)])
  const stale = await save(0, [limit('staff', 'basic', 9)])
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'draft_changed')
  assert.equal(limitsOf(await view(), 'staff').basic, 3)
  assert.equal(auditRows(t).length, 1)
}
check('a second tab with an old draft cannot overwrite', staleEditorIsRefused)

// Two writes from the same revision, the second landing while the first is about to commit.
async function racingWrites(options) {
  for (const started of [0, 1]) {
    const { t, save, view } = await signedIn(options)
    for (let i = 0; i < started; i += 1) await save(0, [limit('site_posts', 'basic', 1)])
    let other
    t.log.hold = { on: /INSERT INTO audit_log/, fn: async () => { other = await save(started, [limit('staff', 'basic', 9)]) } }
    const held = await save(started, [limit('products', 'basic', 500)])
    assert.equal(other.status, 200, other.text)
    assert.equal(held.status, 409, held.text)
    const body = await view()
    assert.equal(body.revision, started + 1)
    assert.deepEqual([limitsOf(body, 'staff').basic, limitsOf(body, 'products').basic], [9, null])
    assert.equal(auditRows(t).length, started + 1)
  }
}
check('of two writes racing from one revision, one wins and only it is audited', racingWrites)
mutant('the revision is not compared at the write', { file: PLANS, find: 'AND revision = @revision', replace: 'AND @revision >= 0' }, racingWrites)

async function rulesAreEnforced(options) {
  const { t, save } = await signedIn(options)
  const refused = async (changes, reason) => {
    const res = await save(0, changes)
    assert.equal(res.status, 422, `${JSON.stringify(changes)}: ${res.text}`)
    assert.equal(res.body.code, 'change_refused')
    assert.equal(res.body.problem.reason, reason, res.text)
  }
  await refused([limit('staff', 'basic', 0)], 'limit_min')
  await refused([limit('products', 'ultra', 100)], 'limit_order')
  await refused([from('ai', 'basic')], 'needs')
  await refused([from('website', 'max')], 'needs')
  await refused([from('gdrive', 'pro'), from('backup_auto', 'max')], 'needs')
  await refused([from('reports_core', 'pro')], 'base')
  untouched(t)
}
check('a change the definition\'s rules refuse writes nothing', rulesAreEnforced)
mutant('the validator is not asked', { file: PLANS, find: 'if (problems.length) return', replace: 'if (false) return' }, rulesAreEnforced)

async function badInputIsRefused(options) {
  const { t, b, save } = await signedIn(options)
  const good = limit('staff', 'basic', 3)
  const bad = [
    [], [good, good], Array.from({ length: 51 }, () => good), 'x', [null], [[]],
    [{ ...good, extra: 1 }], [{ kind: 'price', key: 'basic', value: 1 }], [{ kind: 'limit', key: 'staff', plan: 'basic' }],
    [limit('nothing', 'basic', 1)], [limit('staff', 'mega', 1)], [limit('staff', '__proto__', 1)], [limit('staff', 'constructor', 1)],
    [limit('staff', 'basic', -1)], [limit('staff', 'basic', 1.5)], [limit('staff', 'basic', '5')], [limit('staff', 'basic', 1e12)],
    [from('nothing', 'pro')], [from('ai', 'mega')], [from('ai', '')], [{ kind: 'feature', key: 'ai', from: ['pro'] }],
  ]
  for (const changes of bad) assert.equal((await save(0, changes)).status, 400, JSON.stringify(changes).slice(0, 80))
  for (const revision of [-1, 1.5, '0', null, undefined]) assert.equal((await save(revision, [good])).status, 400, String(revision))
  const token = (await b.get('/api/me')).body.token
  const extra = await b.post('/api/plans/draft', { revision: 0, changes: [good], publish: true }, { headers: { 'X-Console-Token': token } })
  assert.equal(extra.status, 400, 'no other field is read')
  untouched(t)
}
check('anything but a listed change to a known row is refused', badInputIsRefused)

const SEED = 'src/lib/planDefinition.generated.ts'
const NEW_FEATURE = '{"key":"zz_new","group":"selling","in":["max","ultra"],"status":"built","kind":"switch","needs":[],"label":{"en":"New thing","km":"ថ្មី"},"note":null},'
// A later version whose rules want five staff accounts or more.
const STRICTER = { file: 'src/lib/planDefinition.ts', find: '&& (v as number) < 1) bad', replace: "&& (v as number) < (key === 'staff' ? 5 : 1)) bad" }

async function laterFeaturesArrive(options) {
  const { t, save, view } = await signedIn(options)
  await save(0, [limit('staff', 'basic', 3)])
  t.release({ file: SEED, find: '"features": [', replace: `"features": [${NEW_FEATURE}` })
  const body = await view()
  assert.equal(body.features.find((f) => f.key === 'zz_new')?.from, 'max', 'a feature added later is in the draft')
  assert.equal(limitsOf(body, 'staff').basic, 3, 'the owner\'s choice stays')
  assert.deepEqual(body.stale, [])
  const moved = await save(1, [from('zz_new', 'pro')])
  assert.equal(moved.status, 200, moved.text)
}
check('a feature added to the built-in definition after a save appears in the draft', laterFeaturesArrive)

async function stricterRuleBlocksNothingElse(options) {
  const { t, save, view } = await signedIn(options)
  await save(0, [limit('staff', 'basic', 3)])
  t.release(STRICTER)
  const body = await view()
  assert.deepEqual(body.stale, ['limit.staff.basic'], 'the refused choice is marked')
  assert.equal(limitsOf(body, 'staff').basic, null, 'and does not apply')
  const other = await save(1, [limit('products', 'basic', 500)])
  assert.equal(other.status, 200, other.text)
  assert.deepEqual(other.body.stale, ['limit.staff.basic'])
  assert.equal(JSON.parse(draftRows(t)[0].content).stale['limit.staff.basic'], 3, 'kept until chosen again')
  // Choosing what is already shown is a new choice too.
  const again = await save(2, [limit('staff', 'basic', null)])
  assert.equal(again.status, 200, again.text)
  assert.deepEqual([again.body.revision, again.body.stale], [3, []])
  const last = auditRows(t).at(-1)
  assert.deepEqual([JSON.parse(last.before_value), JSON.parse(last.after_value)], [{ 'limit.staff.basic': 3 }, { 'limit.staff.basic': null }])
}
check('a choice a stricter rule refuses is marked and blocks no other save', stricterRuleBlocksNothingElse)
mutant('a refused choice is not set aside', { file: PLANS, find: '    delete set[id]\n    definition', replace: '    break\n    definition' }, stricterRuleBlocksNothingElse)

const summaryOf = (body, key) => body.plans.find((p) => p.key === key).summary

async function summariesFollowThePicker(options) {
  const { t, save, view } = await signedIn(options)
  const seed = t.load('src/lib/planDefinition.generated.ts').PLAN_DEFINITION
  const built = await view()
  assert.deepEqual(built.plans.map((p) => p.summary), seed.plans.map((p) => p.summary), 'the written text while nothing moved')
  const moved = await save(0, [from('telegram', 'max')])
  assert.equal(moved.status, 200, moved.text)
  for (const lang of ['en', 'km']) {
    assert.doesNotMatch(summaryOf(moved.body, 'pro')[lang], /Telegram/, 'the lower plan no longer promises it')
    assert.match(summaryOf(moved.body, 'max')[lang], /Telegram/)
    assert.deepEqual(summaryOf(moved.body, 'basic'), summaryOf(built, 'basic'), 'an untouched plan keeps its text')
  }
  assert.match(summaryOf(moved.body, 'pro').en, /^Adds: .*Public website/)
  assert.deepEqual(await view(), moved.body)
  const back = await save(1, [from('telegram', 'pro')])
  assert.deepEqual(back.body.plans, built.plans)
}
check('a plan summary never promises a feature the picker moved away', summariesFollowThePicker)

// A later version with enough rows for 51 different changes.
const MANY = Array.from({ length: 51 }, (_, i) => `{"key":"zz_${i}","group":"selling","in":["max","ultra"],"status":"built","kind":"switch","needs":[],"label":{"en":"N${i}","km":"ថ្មី${i}"},"note":null},`).join('')

async function fiftyChangesAtMost(options) {
  const { t, save } = await signedIn(options)
  t.release({ file: SEED, find: '"features": [', replace: `"features": [${MANY}` })
  const changes = Array.from({ length: 51 }, (_, i) => from(`zz_${i}`, 'pro'))
  assert.equal((await save(0, changes)).status, 400, '51 different changes')
  untouched(t)
  const res = await save(0, changes.slice(1))
  assert.equal(res.status, 200, res.text)
}
check('fifty changes are saved at once, fifty-one are not', fiftyChangesAtMost)
mutant('there is no limit on the changes', { file: PLANS, find: ' || changes.length > MAX_CHANGES', replace: '' }, fiftyChangesAtMost)

async function publishedNowhere(options) {
  const { b, save } = await signedIn(options)
  await save(0, [limit('staff', 'basic', 3)])
  for (const url of ['/public/plans.json', '/plans.json', '/api/public/plans', '/api/plans/publish']) {
    assert.equal((await b.get(url)).status, 404, url)
  }
}
check('no route publishes the draft', publishedNowhere)

run()
