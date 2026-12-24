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

check('a choice a later rule refuses is marked "needs a new choice" until chosen again', async () => {
  const t = createConsole()
  const b = t.browser()
  await t.setup(b)
  const token = (await t.signIn(b)).body.token
  const first = await b.post('/api/plans/draft', { revision: 0, changes: [{ kind: 'limit', key: 'staff', plan: 'basic', value: 3 }] }, { headers: { 'X-Console-Token': token } })
  assert.equal(first.status, 200)
  t.release({ file: 'src/lib/planDefinition.ts', find: '&& (v as number) < 1) bad', replace: "&& (v as number) < (key === 'staff' ? 5 : 1)) bad" })
  const page = await openPlans(b)
  const staff = page.control('Staff accounts, Basic')
  const marks = () => page.nodes().filter((node) => node.className === 'tag warn' && !node.hidden).map((node) => node.textContent)
  assert.deepEqual(marks(), ['Needs a new choice'])
  assert.equal(staff.className, 'stale')
  await page.enter(staff, '7')
  assert.deepEqual(marks(), [])
  assert.equal(staff.className, '')
})

const SIGNED_OUT = { en: /Signed out\. Sign in, then save again\./, km: /បានចាកចេញ។ សូមចូលគណនី រួចរក្សាទុកម្ដងទៀត។/ }

check('a read that fails for another reason than signed out shows an error and stays', async () => {
  for (const url of ['/api/me', '/api/plans']) {
    const { page } = await opened({ failing: { [url]: 500 } })
    assert.deepEqual(page.redirects, [], url)
    assert.match(page.message(), /It did not work/, url)
  }
  const stranger = createConsole()
  const page = await openPlans(stranger.browser())
  assert.deepEqual(page.redirects, ['/signin'])
})

check('an expired session keeps the unsaved value on screen; sign in, press Save', async () => {
  for (const language of ['en', 'km']) {
    const { t, b, page, box, stored } = await opened({ language })
    const staff = language === 'en' ? box('staff', 'basic') : page.nodes().filter((node) => node.tag === 'input')[4]
    t.db.exec('DELETE FROM sessions')
    page.age(6 * 60 * 1000)
    await page.enter(staff, '7')
    assert.deepEqual(page.redirects, [], 'the page is not left')
    assert.equal(staff.value, '7')
    assert.match(page.message(), SIGNED_OUT[language])
    await page.toggleLanguage()
    const redrawn = page.nodes().filter((node) => node.tag === 'input' && node.value === '7')
    assert.equal(redrawn.length, 1, 'a redraw keeps it too')
    await page.toggleLanguage()
    assert.equal((await t.signIn(b)).status, 200)
    await page.press(language === 'en' ? 'Save' : 'រក្សាទុក')
    assert.doesNotMatch(page.message(), SIGNED_OUT[language])
    const plans = (await b.get('/api/plans')).body
    assert.equal(plans.revision, 1)
    assert.ok(plans.limits.some((limit) => limit.values.basic === 7))
  }
})

check('thirty quick keystrokes make one save, after a short pause or on leaving the box', async () => {
  const { page, box, stored } = await opened()
  const products = box('products', 'basic')
  for (let i = 0; i < 30; i += 1) page.type(products, String(1000 + i))
  await page.settle()
  assert.equal(page.saves().length, 0, 'nothing while typing')
  await page.pass(600)
  assert.equal(page.saves().length, 1)
  await page.leave(products)
  assert.equal(page.saves().length, 1, 'leaving sends nothing twice')
  assert.equal(await stored('products', 'basic'), 1029)
  page.type(products, '2000')
  await page.leave(products)
  await page.pass(600)
  assert.equal(page.saves().length, 2, 'leaving sends at once, the pause adds no call')
  assert.equal(await stored('products', 'basic'), 2000)
})

check('grouped, huge and Khmer numbers get the right words', async () => {
  const { page, box, stored } = await opened()
  const products = box('products', 'basic')
  for (const [typed, words] of [['1,000', /Numbers only/], ['1 000', /Numbers only/], ['-1', /Numbers only/], ['1000000001', /too large/], ['10000000000', /too large/]]) {
    await page.enter(products, typed)
    assert.match(page.message(), words, typed)
    assert.equal(products.value, '', typed)
  }
  assert.equal(page.saves().length, 0)
  assert.ok(products.maxLength >= 11, 'a too long number can be typed and answered')
  await page.enter(products, '1000000000')
  assert.equal(await stored('products', 'basic'), 1000000000)
  await page.enter(products, '០០៥០')
  assert.equal(await stored('products', 'basic'), 50)
  assert.equal(products.value, '50', 'the stored number is shown')
})

check('locked rows say why, limits say where to start, and the labels are plain', async () => {
  const { page } = await opened()
  const texts = () => page.nodes().filter((node) => ['small', 'h2', 'p'].includes(node.tag) && !node.hidden).map((node) => node.textContent)
  for (const [words, gone] of [
    [['Starts from plan', 'Fill from Basic upward.', 'In every plan', 'Warns only'], ['Only tells', 'Feature, from plan']],
    [['ចាប់ពីកញ្ចប់', 'បំពេញចាប់ពី Basic ឡើងទៅ។', 'មាននៅគ្រប់កញ្ចប់', 'គ្រាន់តែព្រមាន'], ['គ្រាន់តែប្រាប់', 'មុខងារ ចាប់ពីកញ្ចប់']],
  ]) {
    for (const word of words) assert.ok(texts().includes(word), `${word} is shown`)
    for (const word of gone) assert.ok(!texts().includes(word), `${word} is gone`)
    await page.toggleLanguage()
  }
})

check('closed setup is a sentence, not not_found', async () => {
  const t = createConsole({ env: { SETUP_CODE: 'too-short' } })
  const b = t.browser()
  const res = await b.get('/setup')
  assert.equal(res.status, 404)
  assert.match(res.text, /<p data-t="setup_closed">Setup is closed\. Make a new setup code in Cloudflare\.<\/p>/)
  const post = await b.post('/api/setup/start', { setupCode: 'too-short', username: 'owner', password: t.owner.password })
  assert.deepEqual([post.status, post.body.code], [404, 'setup_closed'])
  const script = (await b.get('/app.js')).text
  assert.equal(script.match(/setup_closed: '/g)?.length, 2, 'the page knows the code in both languages')
})

check('a computer uses its width: plans side by side, features as rows in columns; 360px unchanged', async () => {
  const { page } = await opened()
  const columns = page.nodes().filter((node) => node.className === 'rows')
  assert.ok(columns.length >= 5 && columns.every((node) => node.children.every((row) => row.className === 'row')))
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'console', 'public', 'app.css'), 'utf8').replace(/\r\n/g, '\n')
  const at = css.indexOf('@media (min-width: 48rem)')
  assert.ok(at > 0, 'a computer width rule')
  const wide = css.slice(at, css.indexOf('\n}', at))
  assert.match(wide, /body\[data-page="plans"\] main \{ max-width: 64rem; \}/)
  assert.match(wide, /\.rows \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(wide, /\.limit \{ display: grid; grid-template-columns: minmax\(0, 1fr\) minmax\(0, 30rem\)/)
  assert.doesNotMatch(css.slice(0, at), /data-page="plans"|\.rows \{/, 'nothing changes below that width')
})

run()
