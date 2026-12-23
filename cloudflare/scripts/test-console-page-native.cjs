// The plan editor's page script against the real console: what a box shows is what is stored.
// Run: node scripts/test-console-page-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { createConsole, suite } = require('../console/test/harness.cjs')
const { openPlans } = require('../console/test/page.cjs')

const { check, run } = suite()

async function opened(options) {
  const t = createConsole(options)
  const b = t.browser()
  await t.setup(b)
  const res = await t.signIn(b)
  assert.equal(res.status, 200)
  const page = await openPlans(b, options)
  const view = async () => (await b.get('/api/plans')).body
  const stored = async (key, plan) => (await view()).limits.find((l) => l.key === key).values[plan]
  const apiSave = async (changes) => b.post('/api/plans/draft', { revision: (await view()).revision, changes }, { headers: { 'X-Console-Token': res.body.token } })
  const seed = t.load('src/lib/planDefinition.generated.ts').PLAN_DEFINITION
  const name = (list, key) => seed[list].find((row) => row.key === key).label.en
  const planName = (key) => seed.plans.find((p) => p.key === key).name.en
  const box = (key, plan) => page.control(`${name('limits', key)}, ${planName(plan)}`)
  const picker = (key) => page.control(name('features', key))
  return { t, b, page, view, stored, apiSave, box, picker }
}

check('two quick edits of one box: the box ends on the stored value, not on an older one', async (options) => {
  const { page, box, stored } = await opened(options)
  const staff = box('staff', 'basic')
  page.hold()
  await page.enter(staff, '5')
  await page.enter(staff, '0')
  await page.release()
  assert.equal(await stored('staff', 'basic'), 5)
  assert.equal(staff.value, '5', 'the refused 0 must not leave the box empty')
  assert.match(page.message(), /1 or more/)
})

check('a late answer for an older edit does not replace what was typed since', async () => {
  const { page, box, stored } = await opened()
  const staff = box('staff', 'basic')
  page.hold()
  await page.enter(staff, '5')
  await page.enter(staff, '7')
  await page.releaseOne()
  assert.equal(staff.value, '7')
  await page.release()
  assert.equal(await stored('staff', 'basic'), 7)
  assert.equal(staff.value, '7')
})

check('a refused second pick shows the stored plan', async () => {
  const { page, picker, view } = await opened()
  const ai = picker('ai')
  page.hold()
  await page.enter(ai, 'pro')
  await page.enter(ai, 'basic')
  await page.release()
  assert.equal((await view()).features.find((f) => f.key === 'ai').from, 'pro')
  assert.equal(ai.value, 'pro')
})

check('after another window saved, waiting edits are dropped and the stored values are shown', async () => {
  const { page, box, stored, apiSave } = await opened()
  assert.equal((await apiSave([{ kind: 'limit', key: 'staff', plan: 'basic', value: 3 }])).status, 200)
  page.hold()
  await page.enter(box('staff', 'basic'), '4')
  await page.enter(box('staff', 'basic'), '6')
  await page.release()
  assert.equal(page.saves().length, 1, 'the second edit is not sent over the other window\'s value')
  assert.equal(await stored('staff', 'basic'), 3)
  assert.equal(box('staff', 'basic').value, '3')
  assert.match(page.message(), /another window/)
})

run()
