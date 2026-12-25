// The plan editor's page script against the real console: what a box shows is what is stored.
// Run: node scripts/test-console-page-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { createConsole, suite } = require('../console/test/harness.cjs')
const { openPlans, openForms } = require('../console/test/page.cjs')
const fs = require('node:fs')
const path = require('node:path')

const { check, run } = suite()
const publicFile = (name) => fs.readFileSync(path.join(__dirname, '..', 'console', 'public', name), 'utf8').replace(/\r\n/g, '\n')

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

// The shared text rule, over a document that only keeps what it is given.
function textRule() {
  const node = () => ({
    tag: '', children: [], className: '', own: '',
    set textContent(text) { this.own = String(text); this.children = [] },
    get textContent() { return this.own + this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('') },
    append(...nodes) { this.children.push(...nodes) },
    replaceChildren(...nodes) { this.own = ''; this.children = nodes },
  })
  const document = { createElement: (tag) => Object.assign(node(), { tag }) }
  const { writeText, plainDigits } = new Function('document', `${publicFile('text.js')}; return { writeText, plainDigits }`)(document)
  const written = (...args) => { const target = node(); writeText(target, ...args); return target }
  const rows = (target) => (target.children[0]?.tag === 'ol' ? target.children[0].children.filter((c) => typeof c !== 'string').map((c) => [c.tag, c.textContent]) : null)
  return { written, rows, plainDigits }
}

check('a text of two sentences is a numbered row each; one sentence is plain text', () => {
  const { written, rows, plainDigits } = textRule()
  assert.equal(rows(written('Wrong code.')), null)
  for (const [text, parts] of [
    ['List not loaded. Reload.', ['List not loaded.', 'Reload.']],
    ['Is it sent? Yes! Wait.', ['Is it sent?', 'Yes!', 'Wait.']],
    ['ព្យាយាមច្រើនពេក។ រង់ចាំ រួចសាកម្ដងទៀត។', ['ព្យាយាមច្រើនពេក។', 'រង់ចាំ រួចសាកម្ដងទៀត។']],
    ['3 to 30 of a-z, 0-9 and single hyphens. Starts with a letter.', ['3 to 30 of a-z, 0-9 and single hyphens.', 'Starts with a letter.']],
  ]) {
    const target = written(text)
    assert.deepEqual(rows(target), parts.map((part) => ['li', part]), text)
    assert.equal(target.textContent, text, 'the whole text is still read out')
  }
  // A shop's name is not a sentence, whatever dots it holds.
  const named = written('Result unknown. Reload.', 'A Co. Ltd. Shop: ')
  assert.deepEqual(rows(named), [['li', 'A Co. Ltd. Shop: Result unknown.'], ['li', 'Reload.']])
  assert.equal(rows(written('Approved', '', ': A Co. Ltd. Shop')), null)
  assert.equal(written('Approved', '', ': A Co. Ltd. Shop').textContent, 'Approved: A Co. Ltd. Shop')
  assert.equal(plainDigits('១២៣ 45'), '123 45')
})

check('no script uses a look-behind, which older Safari cannot read', () => {
  for (const name of ['app.js', 'shops.js', 'text.js']) assert.doesNotMatch(publicFile(name), /\(\?<[=!]/, name)
})

check('the rule stands once, in text.js, and every page loads it first', async () => {
  for (const name of ['app.js', 'shops.js']) assert.ok(!/17e0|<ol|'ol'|។ *[|)\]]/.test(publicFile(name)), name)
  for (const name of ['closed.html', 'home.html', 'plans.html', 'setup.html', 'shops.html', 'signin.html']) {
    const html = publicFile(name)
    const at = html.indexOf('src="/text.js"')
    assert.ok(at > 0 && at < html.search(/src="\/(app|shops)\.js"/), name)
  }
  assert.match((await createConsole().browser().get('/text.js')).text, /function writeText/)
})

check('the plans page says Loading until answered, "Limits" is a heading and its note stands under it', async () => {
  assert.match(publicFile('plans.html'), /<p id="loading" data-t="loading">/)
  const { page } = await opened()
  assert.equal(page.loading.hidden, true)
  const texts = (tag) => page.nodes().filter((node) => node.tag === tag).map((node) => node.textContent)
  for (const [heading, note] of [['Limits', 'Empty = no limit.'], ['ចំនួនកំណត់', 'ទទេ = គ្មានកំណត់។']]) {
    assert.ok(texts('h2').includes(heading), heading)
    assert.ok(texts('p').includes(note), note)
    assert.ok(!texts('h2').some((text) => text.includes(note)))
    await page.toggleLanguage()
  }
})

check('from 80rem the plans stand beside the features, each in its own section', async () => {
  const { page } = await opened()
  const sections = page.nodes()[0].children
  assert.deepEqual(sections.map((node) => node.tag), ['section', 'section'])
  assert.ok(sections[0].all().some((node) => node.className === 'rows') && sections[1].all().some((node) => node.className === 'limit'))
  const css = publicFile('app.css')
  const at = css.indexOf('@media (min-width: 80rem)')
  assert.ok(at > css.indexOf('@media (min-width: 48rem)'), 'after the computer rules')
  const wide = css.slice(at, css.indexOf('\n}', at))
  assert.match(wide, /body\[data-page="plans"\] main \{ max-width: none; \}/)
  assert.match(wide, /#editor \{ display: grid; grid-template-columns: minmax\(0, 1fr\) 30rem/)
  assert.match(wide, /\.limit \{ display: block; \}/)
})

check('links, buttons, boxes and lists are at least 40px to press', () => {
  const css = publicFile('app.css')
  assert.match(css, /button \{[^}]*min-height: 2\.5rem/)
  assert.match(css, /(^|\n)input \{[^}]*min-height: 2\.5rem/)
  assert.match(css, /\nselect \{[^}]*height: 2\.5rem/)
  assert.match(css, /\.cells input \{[^}]*height: 2\.5rem/)
  assert.match(css, /main a, header a \{[^}]*min-height: 2\.5rem/)
})

async function signedUp() {
  const t = createConsole()
  await t.setup()
  return t
}
const khmer = (digits) => digits.replace(/\d/g, (d) => String.fromCharCode(0x17e0 + Number(d)))

check('sign in: an empty box says "Empty.", a short code "Six digits.", and nothing is sent', async () => {
  const t = await signedUp()
  const page = await openForms(t.browser(), 'signin')
  await page.submit('signin')
  assert.deepEqual(['username', 'password', 'code', 'recoveryCode'].map(page.error), ['Empty.', 'Empty.', 'Empty.', ''])
  assert.equal(page.focused(), page.box('signin', 'username'))
  assert.equal(page.box('signin', 'username').getAttribute('aria-invalid'), 'true')
  await page.submit('signin', { username: 'owner', password: 'x', code: '12345' })
  assert.deepEqual(['username', 'password', 'code'].map(page.error), ['', '', 'Six digits.'])
  assert.equal(page.box('signin', 'username').getAttribute('aria-invalid'), null)
  assert.equal(page.focused(), page.box('signin', 'code'))
  await page.language()
  assert.equal(page.error('code'), 'ត្រូវមាន ៦ ខ្ទង់។')
  assert.deepEqual(page.calls, [])
  await page.press('use-recovery')
  await page.submit('signin', { username: 'owner', password: 'x', code: '' })
  assert.deepEqual(['code', 'recoveryCode'].map(page.error), ['', 'សូមបំពេញ។'])
})

check('sign in takes Khmer digits in the code', async () => {
  const t = await signedUp()
  const page = await openForms(t.browser(), 'signin')
  t.freshStep()
  await page.submit('signin', { username: t.owner.username, password: t.owner.password, code: khmer(t.totp()) })
  assert.deepEqual(page.redirects, ['/home'])
})

check('setup: the boxes are checked, and Khmer digits finish it', async () => {
  const t = createConsole()
  const page = await openForms(t.browser(), 'setup')
  await page.submit('start')
  assert.deepEqual(['setupCode', 'username', 'password'].map(page.error), ['Empty.', 'Empty.', 'Empty.'])
  assert.deepEqual(page.calls, [])
  await page.submit('start', { setupCode: t.env.SETUP_CODE, username: t.owner.username, password: t.owner.password })
  await page.submit('confirm')
  assert.equal(page.error('code'), 'Empty.')
  const secret = page.ids.secret.textContent.replace(/ /g, '')
  t.owner.secret = secret
  await page.submit('confirm', { code: khmer(t.totp()) })
  assert.equal(page.ids.done.hidden, false, page.ids.message.textContent)
})

check('every needed box has a red star and aria-required, and no page says "optional" or "required"', () => {
  for (const name of ['signin.html', 'setup.html']) {
    const html = publicFile(name)
    const inputs = html.match(/<input [^>]*>/g)
    for (const input of inputs) assert.match(input, /aria-required="true"/, input)
    assert.equal(html.match(/class="star" aria-hidden="true">\*</g).length, inputs.length, name)
    for (const form of html.match(/<form[^>]*>/g)) assert.match(form, / novalidate/)
  }
  for (const name of ['closed.html', 'home.html', 'plans.html', 'setup.html', 'shops.html', 'signin.html', 'app.js', 'shops.js']) {
    // Only what a person reads: a page without its tags, a script without its own names.
    const words = name.endsWith('.html') ? publicFile(name).replace(/<[^>]*>/g, ' ') : publicFile(name).replace(/aria-required|\.required\b|code_required/g, '')
    assert.ok(!/\boptional\b|\brequired\b/i.test(words), name)
  }
})

check('a wrong box is red with the focus in it too; the menu sign is vertical; the draft note is one sentence beside the title', () => {
  const css = publicFile('app.css')
  assert.match(css, /\[aria-invalid="true"\]:focus-visible \{ outline-color: #b91c1c; \}/)
  assert.match(publicFile('shops.js'), /make\('summary', '', '⋮'\)/)
  const plans = publicFile('plans.html')
  assert.match(plans, /<div class="title"><h1 data-t="plans_title">Plans<\/h1><p data-t="draft_note">[^<]*<\/p><\/div>/)
  const notes = [...publicFile('app.js').matchAll(/draft_note: '([^']*)'/g)].map((m) => m[1])
  assert.equal(notes.length, 2)
  for (const note of notes) assert.equal(note.split(/(?<=[.?!។]) /).length, 1, note)
  assert.ok(plans.includes(`>${notes[0]}</p>`), 'the page and its words say the same')
})

check('the header alone links to Shops and Plans, and names the product, not one page', () => {
  const home = publicFile('home.html')
  for (const page of ['/shops', '/plans']) assert.equal(home.split(`href="${page}"`).length, 2, page)
  assert.doesNotMatch(publicFile('app.js'), /plans_link/, 'no word without a use')
  for (const name of ['closed.html', 'setup.html', 'signin.html']) assert.match(publicFile(name), /<header><strong>FlexOS<\/strong>/, name)
  for (const name of ['closed.html', 'home.html', 'setup.html', 'signin.html']) assert.match(publicFile(name), /<title>FlexOS<\/title>/, name)
})

run()
