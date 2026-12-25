// Requests for a shop and the owner's decision on them: nothing but the owner's session and a fresh code
// can make a request "approved". Run: node scripts/test-console-shops-native.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createConsole, suite, ROOT } = require('../console/test/harness.cjs')
const { openShops, openHome } = require('../console/test/shops-helpers.cjs')

const { check, mutant, run } = suite()
const INTAKE = 'console/src/shopIntake.ts'
const SHOPS = 'console/src/shops.ts'
const PHONE = '+855000111222'
const CONTACT = 'Marker Contact Person'
const NETWORK = '203.0.113.77'
const DAY = 24 * 60 * 60 * 1000

const worlds = []
const printed = []
function world(options = {}, env = { SHOP_REQUESTS: 'on' }) {
  for (const name of ['log', 'warn', 'error', 'info']) console[name] = (...args) => printed.push(args.map(String).join(' '))
  const t = createConsole({ mutate: options.mutate, env })
  worlds.push(t)
  return t
}

let keys = 0
const key = () => `00000000-0000-4000-8000-${String(++keys).padStart(12, '0')}`
const request = (over = {}) => ({
  request_key: key(), shop_name: 'Marker Shop', address: 'sunrise-mart', contact_name: CONTACT,
  phone: PHONE, plan: 'basic', language: 'en', ...over,
})
const submit = (t, raw, network = NETWORK) => t.load(INTAKE).submitShopRequest(t.env, raw, network)
const requests = (t) => t.rows('SELECT * FROM shop_requests ORDER BY id')
const shops = (t) => t.rows('SELECT * FROM shops ORDER BY id')
const audits = (t, event) => t.rows('SELECT * FROM audit_log WHERE event = ?', event)
const insertRequest = (t) => t.db.prepare(`INSERT INTO shop_requests (request_key, body_hash, reference, shop_name, address, contact_name, phone, plan, language, state, created_at)
  VALUES (?, 'h', ?, 'n', ?, 'c', ?, 'basic', 'en', ?, '2026-01-01T00:00:00.000Z')`)

async function owner(options) {
  const t = world(options)
  const b = t.browser()
  await t.setup(b)
  const res = await t.signIn(b)
  assert.equal(res.status, 200, res.text)
  const token = { 'X-Console-Token': res.body.token }
  const code = () => { t.freshStep(); return { ...token, 'X-Console-Code': t.totp() } }
  const approve = (id, body = {}, headers = code()) => b.post(`/api/shop-requests/${id}/approve`, { revision: 1, address: 'sunrise-mart', plan: 'basic', ...body }, { headers })
  const refuse = (id, body = {}, headers = code()) => b.post(`/api/shop-requests/${id}/refuse`, { revision: 1, note: 'No', ...body }, { headers })
  return { t, b, token, code, approve, refuse }
}

async function closedUntilSwitchedOn(options) {
  for (const env of [{}, { SHOP_REQUESTS: 'ON' }, { SHOP_REQUESTS: '1' }]) {
    const t = world(options, env)
    t.log.length = 0
    assert.deepEqual(await submit(t, request()), { status: 503, code: 'closed' })
    assert.equal(t.log.length, 0, 'no statement at all')
  }
}
check('1 with the switch off the door is closed and nothing is read', closedUntilSwitchedOn)
mutant('the switch is not checked', { file: INTAKE, find: "if (env.SHOP_REQUESTS !== 'on') return", replace: 'if (false) return' }, closedUntilSwitchedOn)

const example = () => JSON.parse(/```json\n([\s\S]*?)\n```/.exec(fs.readFileSync(path.join(ROOT, '..', 'docs', 'contracts', 'shop-requests.md'), 'utf8').replace(/\r\n/g, '\n'))[1])
async function exampleStoredOnce(options) {
  const t = world(options)
  const first = await submit(t, example())
  assert.equal(first.status, 201, JSON.stringify(first))
  assert.match(first.reference, /^[A-HJKMNP-Z2-9]{6}$/)
  assert.deepEqual(await submit(t, example()), { status: 200, code: 'received', reference: first.reference })
  assert.equal(requests(t).length, 1)
  assert.equal(audits(t, 'shop_requested').length, 1)
  assert.equal(audits(t, 'shop_requested')[0].detail, String(requests(t)[0].id))
  assert.equal(requests(t)[0].phone, PHONE)
  assert.equal(requests(t)[0].state, 'requested')
}
check('2 the contract example is stored once, and sending it again answers with the same reference', exampleStoredOnce)
mutant('a repeat is not recognised', { file: INTAKE, find: 'row.body_hash === hash ?', replace: 'row.body_hash === "" ?' }, exampleStoredOnce)

async function otherBodyRefused(options) {
  const t = world(options)
  const raw = request()
  assert.equal((await submit(t, raw)).status, 201)
  assert.deepEqual(await submit(t, { ...raw, shop_name: 'Other Shop' }), { status: 409, code: 'request_key_reused' })
  assert.equal(requests(t).length, 1)
}
check('3 the same key with another body is refused', otherBodyRefused)
mutant('the bodies are not compared', { file: INTAKE, find: 'row.body_hash === hash ?', replace: 'row.body_hash ?' }, otherBodyRefused)

async function twentyAtOnce(options) {
  const t = world(options)
  const raw = request()
  const answers = await Promise.all(Array.from({ length: 20 }, () => submit(t, raw)))
  assert.deepEqual([...new Set(answers.map((a) => a.reference))].length, 1, JSON.stringify(answers))
  assert.ok(answers.every((a) => a.code === 'received'), JSON.stringify(answers))
  assert.equal(answers.filter((a) => a.status === 201).length, 1)
  assert.equal(requests(t).length, 1)
  assert.equal(audits(t, 'shop_requested').length, 1)
  assert.equal(t.rows("SELECT count FROM rate_counters WHERE bucket = 'console:shop:network'")[0].count, 1)
}
check('4 twenty identical requests at once store one row and one audit row', twentyAtOnce)

// The repeat is stored after this call has looked and found nothing, just before its insert.
async function repeatLandsBetween(options) {
  const t = world(options)
  const raw = request()
  let second
  t.log.hold = { on: /INSERT INTO shop_requests/, fn: async () => { second = await submit(t, raw) } }
  const first = await submit(t, raw)
  assert.deepEqual([second.status, first.status, first.reference], [201, 200, second.reference], JSON.stringify(first))
  assert.equal(requests(t).length, 1)
  assert.equal(audits(t, 'shop_requested').length, 1)
}
check('4 a repeat that lands between the look and the insert gets the same reference', repeatLandsBetween)
mutant('a second insert is not absorbed', { file: INTAKE, find: ' ON CONFLICT DO NOTHING', replace: '' }, repeatLandsBetween)

const addShop = (t, address, state) => t.db.prepare('INSERT INTO shops (address, address_key, shop_name, plan, state, created_at, state_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(address, t.load('console/src/shopRequestRules.ts').addressKey(address), 'Held Shop', 'basic', state, new Date().toISOString(), new Date().toISOString())
async function heldAddresses(options) {
  const t = world(options)
  for (const [address, state] of [['one-shop', 'approved'], ['two-shop', 'creating'], ['tri-shop', 'live'], ['off-shop', 'disabled']]) addShop(t, address, state)
  for (const address of ['one-shop', 'two-shop', 'tri-shop', 'off-shop', 'b-m', 'one-sh0p', 'offshop']) {
    assert.deepEqual(await submit(t, request({ address })), { status: 409, code: 'address_taken' }, address)
  }
  assert.equal(requests(t).length, 0)
}
check('5 an address a shop holds, or one that reads like it, is taken in every state', heldAddresses)
mutant('look-alikes are not compared', { file: INTAKE, find: ' OR address_key = @key LIMIT 1', replace: ' AND @key IS NOT NULL LIMIT 1' }, heldAddresses)

async function twoMayAsk(options) {
  const t = world(options)
  const one = await submit(t, request())
  const two = await submit(t, request({ phone: '+855000999888' }), '198.51.100.20')
  assert.equal(one.status, 201)
  assert.equal(two.status, 201, JSON.stringify(two))
  assert.notEqual(one.reference, two.reference)
}
check('6 two people may ask for the same free address', twoMayAsk)
mutant('a waiting request holds the address', { file: INTAKE, find: 'FROM shops WHERE address = @address', replace: 'FROM (SELECT address, address_key FROM shops UNION SELECT address, address FROM shop_requests) WHERE address = @address' }, twoMayAsk)

async function samePhoneOnce(options) {
  const t = world(options)
  assert.equal((await submit(t, request())).status, 201)
  for (const phone of ['+855 000 111 222', '855000111222', '0000111222']) {
    assert.deepEqual(await submit(t, request({ phone })), { status: 409, code: 'already_requested' }, phone)
  }
  assert.equal(requests(t).length, 1)
  assert.equal(t.rows("SELECT count FROM rate_counters WHERE bucket = 'console:shop:network'")[0].count, 1, 'a refusal counts for nothing')
}
check('7 the same phone cannot wait twice for one address', samePhoneOnce)
mutant('a waiting duplicate is not named', { file: INTAKE, find: 'if (waiting) return', replace: 'if (false) return' }, samePhoneOnce)

const nth = (i) => request({ address: `shop-no${i}`, phone: `+855000${String(100000 + i)}` })
const tooMany = (answer, t, stored) => {
  assert.equal(answer.status, 429, JSON.stringify(answer))
  assert.equal(answer.code, 'too_many_requests')
  assert.ok(answer.retryAfterSeconds > 0)
  assert.equal(requests(t).length, stored)
}
const LIMITS = 'console/src/platformLimits.ts'
async function threeANetwork(options) {
  const t = world(options)
  for (let i = 1; i <= 3; i += 1) assert.equal((await submit(t, nth(i))).status, 201)
  tooMany(await submit(t, nth(4)), t, 3)
  assert.equal((await submit(t, nth(5), '198.51.100.21')).status, 201)
}
check('8 one network stores three a day', threeANetwork)
mutant('a network may store a fourth', { file: LIMITS, find: 'requestsPerNetworkPerDay: 3', replace: 'requestsPerNetworkPerDay: 4' }, threeANetwork)
async function lastPlaceTakenBetween(options) {
  const t = world(options)
  for (let i = 1; i <= 2; i += 1) assert.equal((await submit(t, nth(i))).status, 201)
  let other
  t.log.hold = { on: /INSERT INTO shop_requests/, fn: async () => { other = await submit(t, nth(3)) } }
  const late = await submit(t, nth(4))
  assert.equal(other.status, 201)
  tooMany(late, t, 3)
}
check('8 the last place taken between the look and the insert refuses the later one', lastPlaceTakenBetween)
mutant('the insert does not look at the limits', { file: INTAKE, find: 'WHERE ${free.join(\' AND \')} AND', replace: 'WHERE' }, lastPlaceTakenBetween)
async function fortyADay(options) {
  const t = world(options)
  for (let i = 1; i <= 40; i += 1) assert.equal((await submit(t, nth(i), `198.51.100.${i}`)).status, 201, String(i))
  tooMany(await submit(t, nth(41), '198.51.100.200'), t, 40)
}
check('8 all networks together store forty a day', fortyADay)
mutant('a forty-first is stored', { file: LIMITS, find: 'requestsPerDay: 40', replace: 'requestsPerDay: 41' }, fortyADay)
async function twoHundredWaiting(options) {
  const t = world(options)
  const insert = insertRequest(t)
  for (let i = 0; i < 200; i += 1) insert.run(`k${i}`, `r${i}`, `wait${i}`, `p${i}`, 'requested')
  tooMany(await submit(t, nth(1)), t, 200)
}
check('8 two hundred requests may wait', twoHundredWaiting)
mutant('a two hundred and first may wait', { file: LIMITS, find: 'waitingRequests: 200', replace: 'waitingRequests: 201' }, twoHundredWaiting)

async function approvalNeedsTheOwnerAndACode(options) {
  const { t, b, token, approve, code } = await owner(options)
  await submit(t, request())
  const stranger = t.browser('198.51.100.9')
  const body = { revision: 1, address: 'sunrise-mart', plan: 'basic' }
  assert.equal((await stranger.post('/api/shop-requests/1/approve', body, { headers: code() })).status, 401)
  assert.equal((await b.post('/api/shop-requests/1/approve', body)).status, 403, 'no token')
  const without = await approve(1, {}, token)
  assert.deepEqual([without.status, without.body.code], [403, 'code_required'])
  const wrong = await approve(1, {}, { ...token, 'X-Console-Code': t.wrongCode() })
  assert.deepEqual([wrong.status, wrong.body.code], [403, 'code_wrong'])
  assert.equal(requests(t)[0].state, 'requested')
  assert.equal(shops(t).length, 1)
}
check('9 approval needs the session, the token and a right code', approvalNeedsTheOwnerAndACode)
mutant('the six-digit code is not asked', { file: SHOPS, find: 'const refused = await requireRecentCode(c)', replace: 'const refused = null' }, approvalNeedsTheOwnerAndACode)

check('9 refusal needs a right code, and a wrong one counts', async () => {
  const { t, refuse, token } = await owner()
  await submit(t, request())
  const without = await refuse(1, {}, token)
  assert.deepEqual([without.status, without.body.code], [403, 'code_required'])
  const wrong = await refuse(1, {}, { ...token, 'X-Console-Code': t.wrongCode() })
  assert.deepEqual([wrong.status, wrong.body.code], [403, 'code_wrong'])
  assert.equal(t.rows('SELECT SUM(wrong_codes) AS n FROM sessions')[0].n, 1)
  assert.deepEqual([requests(t)[0].state, requests(t)[0].revision, audits(t, 'shop_request_refused').length], ['requested', 1, 0])
})

check('9 one code decides one request only', async () => {
  const { t, refuse, code } = await owner()
  await submit(t, request())
  await submit(t, request({ address: 'other-mart' }))
  const headers = code()
  assert.equal((await refuse(1, {}, headers)).status, 200)
  const again = await refuse(2, {}, headers)
  assert.deepEqual([again.status, again.body.code], [403, 'code_wrong'])
  assert.deepEqual(requests(t).map((row) => row.state), ['refused', 'requested'])
})

async function approvalMakesOneShop(options) {
  const { t, approve } = await owner(options)
  await submit(t, request())
  const res = await approve(1, { address: 'Sunrise-Shop2', plan: 'pro' })
  assert.equal(res.status, 200, res.text)
  const shop = shops(t)[1]
  assert.deepEqual([shop.address, shop.address_key, shop.shop_name, shop.plan, shop.state, shop.request_id], ['sunrise-shop2', 'sunrlseshop2', 'Marker Shop', 'pro', 'approved', 1])
  assert.deepEqual([requests(t)[0].state, requests(t)[0].revision, !!requests(t)[0].decided_at], ['approved', 2, true])
  const rows = audits(t, 'shop_request_approved')
  assert.equal(rows.length, 1)
  assert.deepEqual(JSON.parse(rows[0].detail), { request: 1, asked_address: 'sunrise-mart', asked_plan: 'basic', address: 'sunrise-shop2', plan: 'pro' })
  for (const secret of [PHONE, CONTACT, 'Marker Shop']) assert.ok(!rows[0].detail.includes(secret))
}
check('10 approval makes one approved shop and one audit row without names or phone', approvalMakesOneShop)
mutant('approval is not audited', { file: SHOPS, find: "'shop_request_approved', @network,", replace: "'shop_request_other', @network," }, approvalMakesOneShop)

check('11 two approvals at once make one shop', async () => {
  const { t, approve, code } = await owner()
  await submit(t, request())
  const headers = code()
  // Both carry their own right code, so the database alone decides.
  const first = approve(1, {}, headers)
  const answers = await Promise.all([first, first.then(() => approve(1))])
  assert.deepEqual(answers.map((a) => a.status), [200, 409])
  assert.equal(shops(t).length, 2)
  assert.equal(audits(t, 'shop_request_approved').length, 1)
})
async function raceForOneRequest(options) {
  const { t, approve } = await owner(options)
  await submit(t, request())
  // The second decision lands after the first passed its checks, just before its batch.
  let second
  t.log.hold = { on: /INSERT INTO shops/, fn: async () => { second = await approve(1) } }
  const first = await approve(1)
  assert.deepEqual([second.status, first.status, first.body.code], [200, 409, 'changed'])
  assert.equal(shops(t).length, 2)
  assert.equal(audits(t, 'shop_request_approved').length, 1)
}
check('11 an approval that lands in between wins, the other changes nothing', raceForOneRequest)
async function oneAddressTwice(options) {
  const { t, approve } = await owner(options)
  await submit(t, request())
  await submit(t, request({ phone: '+855000999888' }), '198.51.100.20')
  assert.equal((await approve(1)).status, 200)
  const res = await approve(2, { address: 'sunr1se-mart' })
  assert.deepEqual([res.status, res.body.code], [409, 'address_taken'])
  assert.deepEqual([requests(t)[1].state, requests(t)[1].revision], ['requested', 1])
  assert.equal(shops(t).length, 2)
  assert.equal(audits(t, 'shop_request_approved').length, 1)
}
check('11 two requests approved to one address: the second stays waiting', oneAddressTwice)
mutant('a held address is not looked for at approval', { file: SHOPS, find: ' AND NOT EXISTS (SELECT 1 FROM shops WHERE address = @address OR address_key = @key)', replace: ' AND @key IS NOT NULL' }, oneAddressTwice)

async function staleRevision(options) {
  const { t, approve } = await owner(options)
  await submit(t, request())
  const res = await approve(1, { revision: 2 })
  assert.deepEqual([res.status, res.body.code], [409, 'changed'])
  assert.deepEqual([requests(t)[0].state, requests(t)[0].revision, shops(t).length], ['requested', 1, 1])
  assert.equal(audits(t, 'shop_request_approved').length, 0)
}
check('12 approval of an old revision changes nothing', staleRevision)
mutant('the revision is not compared', { file: SHOPS, find: 'AND revision = @revision"', replace: 'AND @revision > 0"' }, staleRevision)

async function badCorrection(options) {
  const { t, approve, code } = await owner(options)
  await submit(t, request())
  const headers = code()
  const res = await approve(1, { address: 'admin-shop' }, headers)
  assert.deepEqual([res.status, res.body.fields], [422, { address: 'address_reserved' }])
  const plan = await approve(1, { plan: 'free' }, headers)
  assert.deepEqual([plan.status, plan.body.fields], [422, { plan: 'plan_unknown' }])
  for (const body of [{ state: 'approved' }, { revision: '1' }, { address: 5 }]) assert.equal((await approve(1, body, headers)).status, 400)
  assert.deepEqual([requests(t)[0].state, shops(t).length], ['requested', 1])
  assert.equal((await approve(1, {}, headers)).status, 200, 'the same code still works')
}
check('13 a reserved or malformed correction changes nothing and spends no code', badCorrection)
mutant('the code is spent before the body is checked', { file: SHOPS, find: 'const address = checkAddress(body.address)', replace: 'await requireRecentCode(c)\n  const address = checkAddress(body.address)' }, badCorrection)

async function refusedStaysRefused(options) {
  const { t, approve, refuse } = await owner(options)
  await submit(t, request())
  for (const body of [{ note: 'x'.repeat(201) }, { note: 'a\u202eb' }]) assert.equal((await refuse(1, body)).status, 422)
  for (const body of [{ note: 5 }, { extra: 1 }, { revision: 0 }]) assert.equal((await refuse(1, body)).status, 400)
  const stale = await refuse(1, { revision: 7 })
  assert.deepEqual([stale.status, stale.body.code], [409, 'changed'])
  assert.equal((await refuse(1, { note: '  Not   now ' })).status, 200)
  assert.deepEqual([requests(t)[0].state, requests(t)[0].revision, requests(t)[0].decision_note], ['refused', 2, 'Not now'])
  assert.equal(audits(t, 'shop_request_refused').length, 1)
  assert.equal(audits(t, 'shop_request_refused')[0].detail, '1')
  for (const revision of [1, 2]) {
    const res = await approve(1, { revision })
    assert.deepEqual([res.status, res.body.code], [409, 'changed'])
  }
  assert.equal(shops(t).length, 1)
  assert.equal((await refuse(1, { revision: 2 })).status, 409)
}
check('14 a refused request cannot be approved', refusedStaysRefused)
mutant('a decided request can be approved', { file: SHOPS, find: "\"id = @id AND state = 'requested' AND", replace: '"id = @id AND' }, refusedStaysRefused)

async function oldOnesErased(options) {
  const { t, b, refuse } = await owner(options)
  const first = request()
  await submit(t, first)
  await submit(t, request({ address: 'other-mart' }))
  assert.equal((await refuse(1)).status, 200)
  assert.equal((await refuse(2)).status, 200)
  t.db.prepare('UPDATE shop_requests SET decided_at = ? WHERE id = 1').run(new Date(Date.now() - 91 * DAY).toISOString())
  t.db.prepare('UPDATE shop_requests SET decided_at = ? WHERE id = 2').run(new Date(Date.now() - 89 * DAY).toISOString())
  const res = await b.get('/api/shops')
  assert.equal(res.status, 200, res.text)
  const [old, newer] = requests(t)
  assert.deepEqual([old.shop_name, old.contact_name, old.phone, old.decision_note, !!old.erased_at], ['', '', '', '', true])
  assert.deepEqual([newer.shop_name, newer.phone, newer.decision_note, newer.erased_at], ['Marker Shop', PHONE, 'No', null])
  assert.deepEqual([old.body_hash, newer.body_hash.length, 'network' in old], ['', 64, false])
  for (const secret of [PHONE, CONTACT, 'Marker Shop']) assert.ok(!JSON.stringify(old).includes(secret), secret)
  assert.deepEqual(await submit(t, first), { status: 409, code: 'request_key_reused' }, 'a very late repeat')
  await b.get('/api/shops')
  assert.deepEqual(audits(t, 'shop_request_erased').map((r) => r.detail), ['1'])
}
check('15 refused requests lose name, phone, note and hash after ninety days', oldOnesErased)
mutant('nothing is erased', { file: LIMITS, find: 'eraseRefusedAfterDays: 90', replace: 'eraseRefusedAfterDays: 900' }, oldOnesErased)
mutant('the hash survives erasure', { file: SHOPS, find: "body_hash = '', ", replace: '' }, oldOnesErased)

async function listSurvivesFailedCleanUp(options) {
  const { t, b } = await owner(options)
  await submit(t, request())
  t.log.failOn = /UPDATE shop_requests SET shop_name/
  const res = await b.get('/api/shops')
  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.requests.length, 1)
}
check('15 the list is shown when the clean-up fails', listSurvivesFailedCleanUp)
mutant('a failed clean-up takes the list down', { file: SHOPS, find: "console.error('[console] old requests not erased'", replace: "throw error; console.error('[console] old requests not erased'" }, listSurvivesFailedCleanUp)

async function unknownAlike(options) {
  const { t, approve, refuse } = await owner(options)
  assert.equal((await t.browser('198.51.100.9').get('/api/shops')).status, 401)
  for (const id of ['999999', '0', 'abc', '1e3', '-1', '01']) {
    for (const res of [await approve(id), await refuse(id)]) {
      assert.deepEqual([res.status, res.body.code, Object.keys(res.body).sort()], [404, 'not_found', ['code', 'requestId']], id)
    }
  }
}
check('16 the list needs a session and unknown ids all answer alike', unknownAlike)
mutant('a padded number names a request', { file: SHOPS, find: '/^[1-9]\\d{0,14}$/', replace: '/^\\d{1,15}$/' }, async (options) => {
  const { t, approve } = await owner(options)
  await submit(t, request())
  assert.equal((await approve('01')).status, 404)
})

check('16 the list shows waiting first, then decided, newest first, page by page', async () => {
  const { t, b } = await owner()
  const insert = insertRequest(t)
  for (let i = 1; i <= 120; i += 1) insert.run(`k${i}`, `r${i}`, `page${i}`, `p${i}`, i % 2 ? 'requested' : 'approved')
  const seen = []
  let before = null
  do {
    const res = await b.get(`/api/shops${before ? `?before=${before}` : ''}`)
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.waiting, 60)
    assert.ok(res.body.requests.length <= 50)
    seen.push(...res.body.requests)
    before = res.body.nextBefore
  } while (before)
  const odd = Array.from({ length: 60 }, (_, i) => 119 - 2 * i)
  assert.deepEqual(seen.map((r) => r.id), [...odd, ...odd.map((id) => id + 1)])
  assert.ok(!('network' in seen[0]) && !('body_hash' in seen[0]) && !('request_key' in seen[0]))
  for (const bad of ['abc', '1', 'x1', 'w0', 'w01', 'd']) assert.equal((await b.get(`/api/shops?before=${bad}`)).status, 400, bad)
})

// Between the first and second page, the last row shown and one further down are refused elsewhere.
async function decidedBetweenPages(options) {
  const { t, b } = await owner(options)
  const insert = insertRequest(t)
  for (let i = 1; i <= 120; i += 1) insert.run(`k${i}`, `r${i}`, `page${i}`, `p${i}`, 'requested')
  const first = (await b.get('/api/shops')).body
  assert.equal(first.nextBefore, 'w71')
  t.db.exec("UPDATE shop_requests SET state = 'refused' WHERE id IN (30, 71)")
  const seen = [...first.requests]
  for (let before = first.nextBefore; before;) {
    const res = await b.get(`/api/shops?before=${before}`)
    assert.equal(res.status, 200, res.text)
    seen.push(...res.body.requests)
    before = res.body.nextBefore
  }
  const waiting = seen.filter((r) => r.state === 'requested').map((r) => r.id)
  assert.deepEqual(waiting, Array.from({ length: 120 }, (_, i) => 120 - i).filter((id) => id !== 30))
  assert.deepEqual(seen.filter((r) => r.state === 'refused').map((r) => r.id), [71, 30])
}
check('16 a decision made between two pages skips no request', decidedBetweenPages)
mutant('the cursor forgets its group', { file: SHOPS, find: "const pastWaiting = cursor?.[1] === 'd'", replace: "const pastWaiting = !!cursor && (await getDb(c.env).prepare('SELECT state FROM shop_requests WHERE id = @id').get<{ state: string }>({ id: before }))?.state !== 'requested'" }, decidedBetweenPages)

async function nothingPrivateSaid(options) {
  // A mutant run leaves its own lines behind; only this run's are judged.
  if (options.mutate) printed.length = 0
  const t = world(options)
  t.log.failOn = /INSERT INTO shop_requests/
  const answer = await submit(t, request())
  assert.deepEqual(answer, { status: 500, code: 'server_error' })
  assert.ok(printed.length > 0, 'the failure was logged')
  assert.ok(worlds.some((w) => requests(w).some((r) => r.phone === PHONE && r.contact_name === CONTACT)), 'the markers were used')
  const said = [...printed, ...worlds.flatMap((w) => [...w.log, ...w.rows('SELECT * FROM audit_log').map((r) => JSON.stringify(r))])]
  for (const secret of [PHONE, CONTACT, 'Marker Shop']) assert.ok(!said.some((line) => line.includes(secret)), secret)
  if (options.mutate) printed.length = 0
}
check('17 no statement, audit row or log line holds a phone or a name', nothingPrivateSaid)
mutant('the failed request is logged', { file: INTAKE, find: "(error as Error)?.name)", replace: 'JSON.stringify(raw))' }, async (options) => {
  try {
    await nothingPrivateSaid(options)
  } finally {
    printed.length = 0
  }
})

// Every write route of the console, and whether it asks the six-digit code again.
const ROUTES = {
  '/api/plans/draft': 'plain', '/api/signin': 'plain', '/api/setup/start': 'plain', '/api/setup/confirm': 'plain',
  '/api/session/touch': 'plain', '/api/signout': 'plain', '/api/signout-all': 'plain',
  '/api/shop-requests/:id/approve': 'code', '/api/shop-requests/:id/refuse': 'code',
}
const CODE_BODIES = {
  '/api/shop-requests/:id/approve': { revision: 1, address: 'sunrise-mart', plan: 'basic' },
  '/api/shop-requests/:id/refuse': { revision: 1, note: 'No' },
}
async function routeTable(options) {
  const { t, b, token } = await owner(options)
  const source = fs.readFileSync(path.join(ROOT, 'console', 'src', 'index.ts'), 'utf8')
  const listed = [...source.matchAll(/app\.(post|put|patch|delete|all|on)\(\s*'([^']+)'/g)].map((m) => m[2])
  assert.deepEqual([...listed].sort(), Object.keys(ROUTES).sort())
  await submit(t, request())
  for (const [route, kind] of Object.entries(ROUTES)) {
    if (kind !== 'code') continue
    const res = await b.post(route.replace(':id', '1'), CODE_BODIES[route], { headers: token })
    assert.deepEqual([res.status, res.body.code], [403, 'code_required'], route)
  }
  assert.deepEqual(Object.keys(ROUTES).filter((route) => ROUTES[route] === 'code'), Object.keys(CODE_BODIES))
}
check('18 every write route is listed, and both decisions ask the code', routeTable)
mutant('the approval route asks no code', { file: SHOPS, find: 'const refused = await requireRecentCode(c)', replace: 'const refused = null' }, routeTable)
mutant('the refuse route asks no code', { file: SHOPS, find: 'const unproven = await requireRecentCode(c)', replace: 'const unproven = null' }, routeTable)

// Every signed-in route of the shops: no session is turned away, and a write also needs the token.
async function signedInOnly(options) {
  const { t, b, code } = await owner(options)
  await submit(t, request())
  const stranger = t.browser('198.51.100.9')
  const routes = [['GET', '/api/shops'], ...Object.entries(CODE_BODIES).map(([route, body]) => ['POST', route.replace(':id', '1'), body])]
  assert.equal(routes.length, 3)
  for (const [method, url, body] of routes) {
    const res = await stranger.request(method, url, { json: body })
    assert.deepEqual([res.status, res.body.code], [401, 'signed_out'], url)
    if (method === 'GET') continue
    const headers = code()
    delete headers['X-Console-Token']
    const bare = await b.request(method, url, { json: body, headers })
    assert.deepEqual([bare.status, bare.body.code], [403, 'token_refused'], url)
  }
  assert.deepEqual([requests(t)[0].state, requests(t)[0].revision, shops(t).length], ['requested', 1, 1])
}
check('18 the shop routes refuse a caller without a session, and a write without the token', signedInOnly)
mutant('the refuse route asks no session', { file: 'console/src/index.ts', find: "app.post('/api/shop-requests/:id/refuse', requireSession, ", replace: "app.post('/api/shop-requests/:id/refuse', " }, signedInOnly)

check('19 the shops start with BM Shop alone, on the highest plan', () => {
  const t = world()
  const highest = t.load('src/lib/planDefinition.generated.ts').PLAN_DEFINITION.plans.at(-1).key
  const rows = shops(t)
  assert.equal(rows.length, 1)
  assert.deepEqual([rows[0].shop_name, rows[0].address, rows[0].address_key, rows[0].plan, rows[0].state, rows[0].request_id], ['BM Shop', 'bm', 'bm', highest, 'live', null])
})

check('the shops page and its files are served', async () => {
  const t = world()
  const b = t.browser()
  for (const [url, mark] of [['/shops', 'data-page="shops"'], ['/text.js', 'writeText'], ['/shops.js', 'use strict'], ['/shops.css', '.request'], ['/home', 'href="/shops"']]) {
    const res = await b.get(url)
    assert.equal(res.status, 200, url)
    assert.ok(res.text.includes(mark), url)
  }
})

check('the page approves and refuses through the real routes, in both languages', async () => {
  const { t, b, code } = await owner()
  await submit(t, request())
  await submit(t, request({ address: 'other-mart', shop_name: '<img src=x>' }))
  const page = await openShops(b)
  // What stands in each list, top to bottom: each request by its class.
  const list = (id = 'waiting') => page.ids[id].children.map((node) => node.className)
  assert.equal(page.text('count'), '(2)')
  assert.deepEqual([list(), list('decided')], [['request', 'request'], ['']], 'nothing decided yet')
  assert.ok(page.text('waiting').includes('sunrise-mart.khshop.workers.dev'))
  assert.ok(page.text('waiting').includes('<img src=x>'), 'shown as text')
  await page.press('Approve')
  // Newest first: the form is for other-mart.
  const form = page.form().elements
  assert.deepEqual([form.address.value, form.plan.value], ['other-mart', 'basic'])
  form.code.value = t.wrongCode()
  await page.submit()
  assert.deepEqual(page.shown(), ['Wrong code.'])
  form.address.value = 'bm-admin'
  form.code.value = code()['X-Console-Code']
  await page.submit()
  assert.deepEqual(page.shown(), ['This address is reserved.'])
  assert.ok(form.code.value, 'a code that was not checked stays')
  form.address.value = 'two--hyphens'
  await page.submit()
  assert.deepEqual(page.shown(), ['3 to 30 of a-z, 0-9 and single hyphens. Starts with a letter, not ending in a hyphen.'])
  addShop(t, 'held-mart', 'live')
  form.address.value = 'held-mart'
  await page.submit()
  assert.deepEqual(page.shown(), ['This address is taken.'])
  assert.equal(form.code.value, '', 'a spent code is emptied')
  form.address.value = 'other-mart'
  form.code.value = code()['X-Console-Code']
  await page.submit()
  assert.equal(page.text('count'), '(1)')
  assert.deepEqual([list(), list('decided')], [['request'], ['request']])
  assert.ok(page.text('shops').includes('Approved, not created yet'))
  assert.ok(requests(t).every((r) => (page.text('waiting') + page.text('decided')).includes(r.reference)), 'references are shown')
  assert.ok(page.text('decided').includes('Approved '))
  await page.press('Refuse')
  const refusal = page.form().elements
  t.db.prepare('UPDATE shop_requests SET revision = 5 WHERE id = 1').run()
  refusal.code.value = code()['X-Console-Code']
  await page.submit()
  assert.deepEqual(page.shown(), ['This request changed. Reload.'])
  assert.equal(refusal.code.value, '')
  t.db.prepare('UPDATE shop_requests SET revision = 1 WHERE id = 1').run()
  refusal.code.value = code()['X-Console-Code']
  await page.submit()
  assert.equal(page.text('count'), '(0)')
  assert.equal(page.form(), undefined)
  assert.ok(page.text('decided').includes('Refused '))
  assert.ok(page.text('decided').includes(PHONE), 'a refused request stays visible')
  await page.language()
  // None waiting: the "none" line; both decided in their own tab.
  assert.deepEqual([list(), list('decided')], [[''], ['request', 'request']])
  assert.ok(page.fixed().includes('បានសម្រេច'))
  assert.ok(page.text('shops').includes('បានយល់ព្រម មិនទាន់បង្កើត'))
  assert.ok(page.text('decided').includes('បានបដិសេធ'))
  assert.deepEqual(page.redirects, [])
})

// The owner's browser, with an answer replaced after the real request has been handled.
const answering = (b, change) => ({ request: async (method, url, options) => change(method, url, await b.request(method, url, options)) })

async function approveOnPage(page, code) {
  await page.press('Approve')
  page.form().elements.code.value = code()['X-Console-Code']
  await page.submit()
}

check('the page: an approval whose list reload fails is not reported as failed', async () => {
  const { t, b, code } = await owner()
  await submit(t, request())
  let down = false
  const page = await openShops(answering(b, (method, url, answer) => (down && url === '/api/shops' ? { status: 500, body: { code: 'server_error' } } : answer)))
  down = true
  await approveOnPage(page, code)
  assert.equal(requests(t)[0].state, 'approved')
  assert.equal(page.form(), undefined)
  assert.equal(page.text('message'), 'List not loaded. Reload.')
  // The row is shown as decided all the same: no buttons, its state, and one fewer waiting.
  assert.equal(page.ids.waiting.all().filter((node) => node.tag === 'button').length, 0)
  assert.equal(page.ids.decided.all().filter((node) => node.tag === 'button').length, 0)
  assert.ok(page.text('decided').includes('Approved '))
  assert.equal(page.text('count'), '(0)')
})

check('the page: a lost or failed answer to a decision is "result unknown"', async () => {
  for (const lose of [() => ({ status: 500, body: { code: 'server_error' } }), () => { throw new Error('offline') }]) {
    const { t, b, code } = await owner()
    await submit(t, request())
    const page = await openShops(answering(b, (method, url, answer) => (url.endsWith('/approve') ? lose() : answer)))
    await approveOnPage(page, code)
    assert.deepEqual([page.text('message'), page.shown(), page.form()], ['Marker Shop: Result unknown. Reload.', [], undefined])
  }
})

// A lost result: the server stores the decision, the page gets no answer for the named requests.
async function lossPage(options, shopNames, { lose = [1], change, older = 0, newer = 0 } = {}) {
  const { t, b, code } = await owner()
  // Made-up waiting rows around the named ones: a later row stands higher in the list.
  const madeUp = (from, many) => {
    const insert = insertRequest(t)
    for (let i = from; i < from + many; i += 1) insert.run(`k${i}`, `MADE${i}X`, `made-up${i}`, `p${i}`, 'requested')
  }
  madeUp(1, older)
  for (const [i, name] of shopNames.entries()) await submit(t, request({ shop_name: name, address: `lost-mart${i}` }), `198.51.100.${30 + i}`)
  madeUp(1 + older, newer)
  const page = await openShops(answering(b, (method, url, answer) => {
    if (lose.some((id) => url === `/api/shop-requests/${id}/approve`)) return offline()
    return change ? change(method, url, answer) : answer
  }), { edit: options.mutate?.page })
  const ref = (id) => requests(t)[id - 1].reference
  const buttons = (id) => page.row(ref(id)).all().filter((node) => node.tag === 'button')
  const decide = async (id, value, kind = 'Approve') => {
    buttons(id).find((node) => node.textContent === kind).dispatch('click')
    page.form().elements.code.value = value ?? code()['X-Console-Code']
    await page.submit()
  }
  return { t, b, code, page, ref, buttons, decide }
}
const LOST_ONE = 'One Shop: Result unknown. Reload.'

async function lostSameRow(options) {
  const { t, page, buttons, decide } = await lossPage(options, ['One Shop'])
  await decide(1)
  assert.equal(requests(t)[0].state, 'approved')
  assert.equal(page.text('message'), LOST_ONE)
  assert.equal(page.form(), undefined, 'no form to confirm again')
  assert.deepEqual(buttons(1).map((node) => [node.textContent, node.disabled]), [['Approve', true], ['Refuse', true]])
  await page.press('Approve')
  assert.deepEqual([page.form(), page.text('message')], [undefined, LOST_ONE])
  await page.language()
  assert.equal(page.text('message'), `One Shop: ${UNKNOWN_KM}`)
  assert.deepEqual(buttons(1).map((node) => node.disabled), [true, true])
}
check('the page: a lost result names the shop, and its row cannot be decided again', lostSameRow)
mutant('a lost result leaves no mark', { page: ['lost.set(request.id, { name: request.shop_name, after: reads })', "say('unknown')"] }, lostSameRow)

async function lostThenOtherRefused(options) {
  const { t, page, decide } = await lossPage(options, ['One Shop', 'Two Shop'])
  await decide(1)
  await decide(2, t.wrongCode())
  assert.deepEqual(page.shown(), ['Wrong code.'], 'the other row says its own error in its own form')
  assert.equal(page.text('message'), LOST_ONE)
}
check('the page: a lost result stays through a refusal in another row', lostThenOtherRefused)

async function lostThenShowMoreFails(options) {
  const { page, decide } = await lossPage(options, ['One Shop'], {
    lose: [61], older: 60,
    change: (method, url, answer) => (url.includes('before=') ? { status: 500, body: { code: 'server_error' } } : answer),
  })
  await decide(61)
  page.ids.more.dispatch('click')
  await page.settle()
  assert.equal(page.text('message'), LOST_ONE)
}
check('the page: a lost result stays when "Show more" fails', lostThenShowMoreFails)
mutant('another message replaces the lost result', { page: ['names.length ? ', 'names.length && !messageKey ? '] }, lostThenShowMoreFails)

// One approval is accepted and its list read is held; the next one is lost; then the older read ends.
async function lostThenOlderRead(options) {
  let hold = false
  let release
  const held = new Promise((resolve) => { release = resolve })
  const { t, page, code, buttons } = await lossPage(options, ['One Shop', 'Two Shop'], {
    change: async (method, url, answer) => {
      if (hold && url === '/api/shops') await held
      return answer
    },
  })
  const approveNow = (id) => {
    // Called directly: the older read is what is under test, not which buttons are off meanwhile.
    buttons(id)[0].dispatch('click')
    page.form().elements.code.value = code()['X-Console-Code']
    page.form().dispatch('submit')
  }
  hold = true
  approveNow(2)
  await page.until(() => page.form() === undefined)
  approveNow(1)
  await page.until(() => page.text('message').includes('Result unknown.'))
  release()
  await page.settle()
  assert.deepEqual(requests(t).map((row) => row.state), ['approved', 'approved'])
  assert.equal(page.text('message'), LOST_ONE)
  assert.deepEqual(buttons(1).map((node) => node.disabled), [true, true])
}
check('the page: a list read begun before the loss does not clear it', lostThenOlderRead)
mutant('any list read clears the lost result', { page: ['if (lost.get(id)?.after < read) lost.delete(id)', 'lost.delete(id)'] }, lostThenOlderRead)

async function freshReadClears(options) {
  const { page, decide, buttons, ref } = await lossPage(options, ['One Shop', 'Two Shop'])
  await decide(1)
  assert.equal(page.text('message'), LOST_ONE)
  await decide(2)
  assert.equal(page.text('message'), '')
  assert.ok(page.row(ref(1)).textContent.includes('Approved '))
  assert.equal(buttons(1).length, 0)
}
check('the page: a list read begun after the loss clears it and shows the decided row', freshReadClears)

// The fresh list holds 50 rows and the lost one is further down: its result is still unread.
async function keptUntilItsRowIsRead(options) {
  const { page, decide } = await lossPage(options, ['One Shop'], { newer: 60 })
  const more = async () => { page.ids.more.dispatch('click'); await page.settle() }
  await more()
  await decide(1)
  await decide(61)
  assert.equal(page.text('message'), LOST_ONE)
  await more()
  assert.equal(page.text('message'), '')
}
check('the page: a lost result stays until a later read shows its row', keptUntilItsRowIsRead)

const UNKNOWN_KM = 'មិនដឹងលទ្ធផល។ សូមផ្ទុកឡើងវិញ។'
const LIST_FAILED_KM = 'មិនបានផ្ទុកបញ្ជី។ សូមផ្ទុកឡើងវិញ។'
const offline = () => { throw new Error('offline') }
const failedWith = (status) => () => ({ status, body: { code: 'server_error' } })

check('the page: a lost result stays when the language changes while the call is on its way', async () => {
  const { t, b, code } = await owner()
  await submit(t, request())
  let release
  const held = new Promise((resolve) => { release = resolve })
  const page = await openShops(answering(b, async (method, url, answer) => {
    if (!url.endsWith('/approve')) return answer
    await held
    return offline()
  }))
  await page.press('Approve')
  page.form().elements.code.value = code()['X-Console-Code']
  page.form().dispatch('submit')
  page.ids.lang.dispatch('click')
  release()
  await page.settle()
  assert.equal(page.text('message'), `Marker Shop: ${UNKNOWN_KM}`)
  await page.language()
  assert.equal(page.text('message'), 'Marker Shop: Result unknown. Reload.')
})

check('the page: a failed opening says the list is not loaded, stays signed in and draws no list', async () => {
  const { t, b } = await owner()
  await submit(t, request())
  for (const [path, fail] of [['/api/me', failedWith(500)], ['/api/me', failedWith(429)], ['/api/me', offline],
    ['/api/plans', failedWith(500)], ['/api/plans', offline], ['/api/shops', failedWith(500)]]) {
    const page = await openShops(answering(b, (method, url, answer) => (url === path ? fail() : answer)))
    const drawn = () => [page.redirects, page.text('message'), page.text('count'), page.text('waiting'), page.text('shops')]
    assert.deepEqual(drawn(), [[], 'List not loaded. Reload.', '', '', ''], path)
    await page.language()
    assert.deepEqual(drawn(), [[], LIST_FAILED_KM, '', '', ''], path)
  }
})

check('the page: only a 401 sends to sign-in', async () => {
  const { t } = await owner()
  const page = await openShops(t.browser('198.51.100.9'))
  assert.deepEqual([page.redirects, page.text('message')], [['/signin'], ''])
})

check('the page: a token from an older session says "Reload."', async () => {
  const { t, b, code } = await owner()
  await submit(t, request())
  const page = await openShops({
    request: (method, url, options) => b.request(method, url, url.endsWith('/approve')
      ? { ...options, headers: { ...options.headers, 'X-Console-Token': 'stale' } } : options),
  })
  await approveOnPage(page, code)
  assert.deepEqual(page.shown(), ['Reload.'])
  assert.equal(requests(t)[0].state, 'requested')
})

check('the page: the fixed words are Khmer before any call is answered', async () => {
  const page = await openShops({ request: () => new Promise(() => {}) }, { language: 'km', answered: false })
  // Header links, title, tabs, "Loading...", the column names of the three tables, "Show more".
  assert.deepEqual(page.fixed(), ['ទំព័រដើម', 'ហាង', 'កញ្ចប់', 'ហាង', 'រង់ចាំ', 'បានសម្រេច', 'ហាង', 'កំពុងផ្ទុក...',
    'ហាង', 'អាសយដ្ឋាន', 'កញ្ចប់', 'ឈ្មោះ', 'ទូរស័ព្ទ', 'ថ្ងៃ', 'លេខយោង',
    'ហាង', 'អាសយដ្ឋាន', 'កញ្ចប់', 'ឈ្មោះ', 'ទូរស័ព្ទ', 'បានសម្រេច', 'លេខយោង', 'កំណត់ចំណាំ',
    'ហាង', 'អាសយដ្ឋាន', 'កញ្ចប់', 'ស្ថានភាព', 'មើលទៀត'])
  assert.deepEqual([page.text('lang'), page.text('waiting'), page.text('message')], ['English', '', ''])
  assert.deepEqual([page.ids.loading.hidden, page.text('count'), page.text('shop-count')], [false, '', ''])
  assert.ok(['panel-waiting', 'panel-decided', 'panel-shops'].every((id) => page.ids[id].hidden), 'no table before the list')
  // Nothing English stands in the page before the script fills it.
  const html = fs.readFileSync(path.join(ROOT, 'console', 'public', 'shops.html'), 'utf8')
  for (const [, inside] of html.matchAll(/data-shops="[a-z_]+"[^>]*>([^<]*)</g)) assert.equal(inside, '')
})

check('the page: errors are spoken and tied to their fields, the focus is kept, the buttons name the shop', async () => {
  const { t, b, code } = await owner()
  await submit(t, request())
  assert.ok(fs.readFileSync(path.join(ROOT, 'console', 'public', 'shops.html'), 'utf8').includes('<h1 id="title" tabindex="-1">'))
  const page = await openShops(b)
  const names = () => page.ids.waiting.all().filter((node) => node.tag === 'button' && node.getAttribute('aria-label')).map((node) => node.getAttribute('aria-label'))
  await page.language()
  assert.deepEqual(names(), ['យល់ព្រម: Marker Shop', 'បដិសេធ: Marker Shop'])
  await page.language()
  assert.deepEqual(names(), ['Approve: Marker Shop', 'Refuse: Marker Shop'])
  await page.press('Approve')
  const form = page.form()
  assert.equal(page.focused(), form.elements.address)
  for (const control of Object.values(form.elements)) {
    const error = form.all().find((node) => node.id === control.getAttribute('aria-describedby'))
    assert.deepEqual([error?.tag, error?.getAttribute('role')], ['span', 'alert'], control.name)
  }
  assert.ok(!form.all().some((node) => node.tag === 'label' && node.all().some((inner) => inner.className === 'error')))
  assert.equal(form.all().find((node) => node.tag === 'p' && node.className === 'error').getAttribute('role'), 'alert')
  await page.press('Approve')
  assert.equal(page.focused().textContent, 'Approve')
  assert.ok(page.ids.waiting.all().includes(page.focused()), 'the button on the page, not the replaced one')
  await approveOnPage(page, code)
  assert.equal(page.focused(), page.ids.title)
})

check('the page: "Show more" pressed twice loads one page', async () => {
  const { t, b } = await owner()
  const insert = insertRequest(t)
  for (let i = 1; i <= 120; i += 1) insert.run(`k${i}`, `r${i}`, `page${i}`, `p${i}`, 'requested')
  const page = await openShops(b)
  page.ids.more.dispatch('click')
  page.ids.more.dispatch('click')
  await page.settle()
  assert.equal(page.ids.waiting.all().filter((node) => node.className === 'request').length, 100)
  assert.equal(page.ids.more.hidden, false)
})
// The page over some waiting requests, with an owner's code at hand.
async function onePage(options, change = (method, url, answer) => answer, many = 1) {
  const { t, b, code } = await owner()
  await submit(t, request())
  for (let i = 1; i < many; i += 1) await submit(t, request({ address: `also-mart${i}` }), `198.51.100.${60 + i}`)
  const page = await openShops(answering(b, change), { edit: options.mutate?.page })
  const buttons = () => page.ids.waiting.all().filter((node) => node.tag === 'button' && node.getAttribute('aria-label'))
  return { t, b, code, page, buttons }
}
const gate = () => {
  let release
  const held = new Promise((resolve) => { release = resolve })
  return { held, release }
}

// From the send until the list after it is read, nothing can draw the form again or send the code twice.
async function offWhileDeciding(options) {
  const decision = gate()
  const reload = gate()
  let sends = 0
  let holdList = false
  const { code, page, buttons } = await onePage(options, async (method, url, answer) => {
    if (url.endsWith('/approve')) {
      sends += 1
      await decision.held
    }
    if (holdList && url === '/api/shops') await reload.held
    return answer
  }, 2)
  await page.press('Approve')
  page.form().elements.code.value = code()['X-Console-Code']
  const form = page.form()
  const confirm = () => form.all().find((node) => node.tag === 'button')
  holdList = true
  form.dispatch('submit')
  const off = () => [...['lang', 'tab-waiting', 'tab-decided', 'tab-shops'].map((id) => page.ids[id].disabled), ...buttons().map((node) => node.disabled)]
  assert.deepEqual([off(), confirm().disabled], [Array(8).fill(true), true])
  decision.release()
  await page.until(() => page.text('done') !== '')
  assert.deepEqual(off(), Array(6).fill(true))
  reload.release()
  await page.settle()
  assert.deepEqual([off(), sends], [Array(6).fill(false), 1])
}
check('the page: while a decision runs and its list loads, nothing can send or redraw', offWhileDeciding)
mutant('nothing is turned off while deciding', { page: ['hold(true)', 'hold(false)'] }, offWhileDeciding)
mutant('the tabs stay on, so a refusal can come unseen', { page: ['byId(`tab-${name}`).disabled = on', 'void on'] }, offWhileDeciding)

// The form can be drawn again while another tab is open: what was typed must not turn into the asked values.
async function typedIsKept(options) {
  const { t, code, page } = await onePage(options)
  await page.press('Approve')
  const box = (name) => page.form().elements[name]
  box('address').value = 'agreed-mart'
  box('plan').value = 'pro'
  box('code').value = '123'
  await page.tab('decided')
  const form = page.form()
  await page.language()
  await page.language()
  await page.tab('waiting')
  assert.notEqual(page.form(), form, 'drawn again')
  assert.deepEqual(['address', 'plan', 'code'].map((name) => box(name).value), ['agreed-mart', 'pro', ''])
  await page.press('Approve')
  await page.press('Approve')
  assert.deepEqual([box('address').value, box('plan').value], ['sunrise-mart', 'basic'], 'a form opened anew holds what was asked')
  await page.press('Refuse')
  box('note').value = 'Asked by phone'
  await page.language()
  await page.language()
  assert.equal(box('note').value, 'Asked by phone')
  box('code').value = code()['X-Console-Code']
  await page.submit()
  assert.deepEqual([requests(t)[0].state, requests(t)[0].decision_note], ['refused', 'Asked by phone'])
}
check('the page: a redraw keeps the typed address, plan and note, never the code', typedIsKept)
mutant('a redraw puts the asked values back', { page: ['if (typed?.[name])', 'if (false)'] }, typedIsKept)
mutant('a redraw keeps the code', { page: ["['address', 'plan', 'note']", "['address', 'plan', 'note', 'code']"] }, typedIsKept)

async function onlySixDigitsAreSent(options) {
  let sends = 0
  const { page } = await onePage(options, (method, url, answer) => {
    if (url.endsWith('/approve')) sends += 1
    return answer
  })
  await page.press('Approve')
  const { code: box } = page.form().elements
  for (const wrong of ['\uff11\uff12\uff13\uff14\uff15\uff16', '12345a', '12345']) {
    box.value = wrong
    await page.submit()
    assert.deepEqual([sends, page.shown(), page.text('message'), page.ids.lang.disabled, page.focused() === box], [0, ['Enter the code.'], '', false, true], wrong)
  }
}
check('the page: a code that is not six digits is not sent', onlySixDigitsAreSent)
mutant('any code is sent', { page: ['digits && !/^\\d{6}$/.test(digits)', 'false'] }, onlySixDigitsAreSent)

// The owner's rule: two sentences are two numbered rows, in the page message too.
async function messageInRows(options) {
  const { b } = await owner()
  const page = await openShops(answering(b, (method, url, answer) => (url === '/api/shops' ? { status: 500, body: { code: 'server_error' } } : answer)), { edit: options.mutate?.page })
  assert.deepEqual(page.ids.message.all().filter((node) => node.tag === 'li').map((node) => node.textContent), ['List not loaded.', 'Reload.'])
}
check('the page: a message of two sentences stands in two rows', messageInRows)
mutant('the message is one line', { page: ["writeText(byId('message'), text, before)", "byId('message').textContent = before + text"] }, messageInRows)

// One request waits and all of it is loaded; the server has more decided ones.
async function moreOnlyWhereThereIsMore(options) {
  const { t, b } = await owner()
  const insert = insertRequest(t)
  for (let i = 1; i <= 60; i += 1) insert.run(`k${i}`, `r${i}`, `page${i}`, `p${i}`, i === 60 ? 'requested' : 'refused')
  t.db.prepare("UPDATE shop_requests SET decided_at = ? WHERE state = 'refused'").run(new Date().toISOString())
  const page = await openShops(b, { edit: options.mutate?.page })
  assert.equal(page.ids.more.hidden, true, 'Waiting has no more')
  await page.tab('decided')
  assert.equal(page.ids.more.hidden, false, 'Decided has more')
}
check('the page: "Show more" shows only in the tab that has more', moreOnlyWhereThereIsMore)
mutant('Waiting offers more while all of it is loaded', { page: ["(tab === 'waiting' && allWaiting)", 'false'] }, moreOnlyWhereThereIsMore)

// "Show more" still on its way: its late page must not replace the form that sent the code.
async function lateMoreKeepsTheForm(options) {
  const list = gate()
  const decision = gate()
  const { code, page, ref, buttons } = await lossPage(options, ['One Shop'], {
    lose: [], newer: 60,
    change: async (method, url, answer) => {
      if (url.includes('before=')) await list.held
      if (url.endsWith('/approve')) await decision.held
      return answer
    },
  })
  page.ids.more.dispatch('click')
  buttons(61)[0].dispatch('click')
  page.form().elements.code.value = code()['X-Console-Code']
  const form = page.form()
  form.dispatch('submit')
  list.release()
  await page.until(() => !page.ids.more.disabled)
  assert.equal(page.form(), form, ref(61))
  decision.release()
  await page.settle()
}
check('the page: a late "Show more" does not redraw a form that is sending', lateMoreKeepsTheForm)
mutant('a late page redraws the sending form', { page: ['data !== shown || busy', 'data !== shown'] }, lateMoreKeepsTheForm)

async function focusAfterError(options) {
  const { t, code, page } = await onePage(options)
  await page.press('Approve')
  const { address, code: box } = page.form().elements
  const send = async (value) => {
    box.value = value
    address.focus()
    await page.submit()
  }
  await send(t.wrongCode())
  assert.equal(page.focused(), box)
  address.value = 'bm-admin'
  box.focus()
  await page.submit()
  assert.equal(page.focused(), address, 'the first field with an error')
  // An error that names no field: the code box.
  address.value = 'sunrise-mart'
  t.db.prepare('UPDATE shop_requests SET revision = 5 WHERE id = 1').run()
  await send(code()['X-Console-Code'])
  assert.deepEqual([page.shown(), page.focused() === box], [['This request changed. Reload.'], true])
}
check('the page: after an error the focus is on the first wrong field, else the code box', focusAfterError)
mutant('the focus is left where it was lost', { page: ["form.elements[wrong || 'code'].focus()", 'void 0'] }, focusAfterError)

async function oldErrorsEmptied(options) {
  const { t, page } = await onePage(options)
  await page.press('Approve')
  const form = page.form()
  const texts = () => form.all().filter((node) => node.className === 'error').map((node) => node.textContent).filter(Boolean)
  form.elements.code.value = t.wrongCode()
  await page.submit()
  assert.deepEqual(texts(), ['Wrong code.'])
  form.elements.address.value = 'bm-admin'
  await page.submit()
  assert.deepEqual(texts(), ['This address is reserved.'])
}
check('the page: a new try empties the old error texts', oldErrorsEmptied)
mutant('an old error text stays', { page: ["node.textContent = ''", 'void 0'] }, oldErrorsEmptied)

async function newTryClearsMessage(options) {
  const { t, page, buttons } = await lossPage(options, ['One Shop'], {
    lose: [], older: 60,
    change: (method, url, answer) => (url.includes('before=') ? { status: 500, body: { code: 'server_error' } } : answer),
  })
  page.ids.more.dispatch('click')
  await page.settle()
  assert.equal(page.text('message'), 'List not loaded. Reload.')
  buttons(61)[0].dispatch('click')
  page.form().elements.code.value = t.wrongCode()
  await page.submit()
  assert.deepEqual([page.text('message'), page.shown()], ['', ['Wrong code.']])
}
check('the page: a new try clears the page message', newTryClearsMessage)
mutant('the old message stays at a new try', { page: ["      say('')", '      void 0'] }, newTryClearsMessage)

async function acceptedIsSaid(options) {
  const { t, code, page } = await onePage(options, undefined, 2)
  assert.equal(page.text('done'), '')
  await approveOnPage(page, code)
  assert.equal(page.text('done'), 'Approved: Marker Shop')
  await page.language()
  assert.equal(page.text('done'), 'បានយល់ព្រម: Marker Shop')
  await page.language()
  await page.press('Refuse')
  page.form().elements.code.value = t.wrongCode()
  await page.submit()
  assert.equal(page.text('done'), '', 'gone at the next decision')
  page.form().elements.note.value = 'Not now'
  page.form().elements.code.value = code()['X-Console-Code']
  await page.submit()
  assert.equal(page.text('done'), 'Refused: Marker Shop')
  // The note's own column, not only its copy in the menu of the row.
  const note = page.ids.decided.children.flatMap((row) => row.children).find((cell) => cell.textContent === 'NoteNot now')
  assert.ok(note, 'the decided row shows the note')
}
check('the page: an accepted decision is said by the heading, and a refusal shows its note', acceptedIsSaid)
mutant('an accepted decision is not said', { page: ['done = { state:', 'void { state:'] }, acceptedIsSaid)
mutant('the note is not shown', { page: ["row.append(fact('note', request.decision_note, 'wide'))", 'void 0'] }, acceptedIsSaid)
check('the page: the accepted line is a status', () => {
  assert.ok(fs.readFileSync(path.join(ROOT, 'console', 'public', 'shops.html'), 'utf8').includes('<p id="done" role="status"></p>'))
})

async function spentAfter429(options) {
  const { page, code } = await onePage(options, (method, url, answer) => (url.endsWith('/approve') ? { status: 429, body: { code: 'too_many_attempts' } } : answer))
  await approveOnPage(page, code)
  assert.deepEqual([page.form().elements.code.value, page.shown()], ['', ['Too many tries. Wait, then try again.']])
}
check('the page: the code box is emptied after "too many tries"', spentAfter429)
mutant('the old code stays after a 429', { page: ['status === 429 || ', ''] }, spentAfter429)

async function formSaysWhichButton(options) {
  const { page, buttons } = await onePage(options)
  const expanded = () => buttons().map((node) => node.getAttribute('aria-expanded'))
  assert.deepEqual(expanded(), ['false', 'false'])
  await page.press('Refuse')
  assert.deepEqual(expanded(), ['false', 'true'])
  await page.press('Approve')
  assert.deepEqual(expanded(), ['true', 'false'])
  await page.press('Approve')
  assert.deepEqual(expanded(), ['false', 'false'])
}
check('the page: the open form is marked on its button', formSaysWhichButton)

const current = (page) => ['waiting', 'decided', 'shops'].filter((tab) => page.ids[`tab-${tab}`].getAttribute('aria-current') === 'true')
const shown = (page) => ['waiting', 'decided', 'shops'].filter((tab) => !page.ids[`panel-${tab}`].hidden)

async function opensOnTheRightTab(options) {
  const one = await onePage(options)
  assert.deepEqual([current(one.page), shown(one.page)], [['waiting'], ['waiting']])
  const { b } = await owner()
  const none = { page: await openShops(b, { edit: options.mutate?.page }) }
  assert.deepEqual([current(none.page), shown(none.page)], [['shops'], ['shops']])
  assert.deepEqual([none.page.text('count'), none.page.text('shop-count')], ['(0)', '(1)'])
}
check('the page: it opens on Waiting with one request waiting, on Shops with none', opensOnTheRightTab)
mutant('it always opens on Waiting', { page: ["data.waiting ? 'waiting' : 'shops'", "'waiting'"] }, opensOnTheRightTab)

check('the page: a tab is chosen by a press only; the last decision stays on Waiting', async () => {
  const { code, page } = await onePage({})
  await page.tab('decided')
  assert.deepEqual([current(page), shown(page)], [['decided'], ['decided']])
  await page.tab('waiting')
  await approveOnPage(page, code)
  assert.deepEqual([current(page), page.text('count'), page.text('waiting'), page.text('done')], [['waiting'], '(0)', 'None.', 'Approved: Marker Shop'])
  await page.language()
  assert.deepEqual([current(page), page.text('waiting')], [['waiting'], 'គ្មានទេ។'])
})

async function decidedNotYetLoaded(options) {
  const { t, b } = await owner()
  const insert = insertRequest(t)
  for (let i = 1; i <= 60; i += 1) insert.run(`k${i}`, `r${i}`, `page${i}`, `p${i}`, 'requested')
  const page = await openShops(b, { edit: options.mutate?.page })
  assert.equal(page.ids.more.hidden, false)
  await page.tab('decided')
  assert.deepEqual([page.text('decided'), page.ids.more.hidden, page.ids['head-decided'].hidden], ['', false, true])
  await page.tab('shops')
  assert.equal(page.ids.more.hidden, true, 'no more shops to load')
  await page.tab('waiting')
  page.ids.more.dispatch('click')
  await page.settle()
  assert.equal(page.ids.more.hidden, true, 'every waiting row is loaded')
  await page.tab('decided')
  assert.deepEqual([page.text('decided'), page.ids.more.hidden], ['None.', true])
}
check('the page: 60 waiting, Decided shows "Show more" and not "None."', decidedNotYetLoaded)
mutant('Decided says none while another page exists', { page: ['data.nextBefore ? [] : ', ''] }, decidedNotYetLoaded)

check('the page: a failed list shows its message, no table and no number in a tab', async () => {
  const { t, b } = await owner()
  await submit(t, request())
  const page = await openShops(answering(b, (method, url, answer) => (url === '/api/shops' ? failedWith(500)() : answer)))
  await page.tab('shops')
  assert.deepEqual([page.text('message'), shown(page), page.text('count'), page.text('shop-count'), page.ids.loading.hidden],
    ['List not loaded. Reload.', [], '', '', true])
})

const cells = (row) => row.children.filter((node) => node.tag !== 'form')
const labels = (row) => cells(row).map((node) => (node.tag === 'p' ? node.children[0]?.textContent ?? '' : node.tag))
async function emptyFactsKeepColumns(options) {
  const { t, b } = await owner()
  await submit(t, request())
  await submit(t, request({ address: 'other-mart', shop_name: 'Other Shop' }))
  t.db.exec("UPDATE shop_requests SET contact_name = '', phone = '' WHERE id = 2")
  const page = await openShops(b, { edit: options.mutate?.page })
  const [bare, full] = page.ids.waiting.children
  assert.equal(cells(bare).length, cells(full).length)
  assert.deepEqual(labels(bare).map((label, i) => label || labels(full)[i]), labels(full))
  assert.deepEqual(labels(full), ['strong', 'Address', 'Plan', 'Name', 'Phone', 'Day', 'Reference', 'div', 'details'])
  const wide = (row) => labels(row).filter((label, i) => cells(row)[i].className.includes('wide'))
  assert.deepEqual(wide(full), ['Name', 'Phone', 'Day', 'Reference'], 'the cells that go into the menu below 1280px')
  // Decided today: an old one would be erased by the opening.
  t.db.prepare("UPDATE shop_requests SET state = 'refused', decided_at = ?, decision_note = 'No' WHERE id = 1").run(new Date().toISOString())
  const later = await openShops(b, { edit: options.mutate?.page })
  const [decided] = later.ids.decided.children
  assert.deepEqual(labels(decided), ['strong', 'Address', 'Plan', 'Name', 'Phone', '', 'Reference', 'Note', 'details'])
  assert.match(cells(decided)[5].textContent, /^Refused [0-9/]{10}$/)
  assert.deepEqual(wide(decided), ['Name', 'Phone', 'Reference', 'Note'])
}
check('the page: a request without a name or phone keeps its other facts under the right columns', emptyFactsKeepColumns)
mutant('the day stays in the narrow table', { page: ["fact('day', day(request.created_at), 'wide')", "fact('day', day(request.created_at))"] }, emptyFactsKeepColumns)
mutant('a missing fact leaves no cell', { page: ["value ? fact(key, value, 'wide') : make('p', 'fact wide none')", "value ? fact(key, value, 'wide') : make('span')"] }, emptyFactsKeepColumns)

check('the page: the menu of a row holds the folded facts, and an erased row says so', async () => {
  const { t, b, refuse } = await owner()
  await submit(t, request())
  assert.equal((await refuse(1, { note: 'Asked twice' })).status, 200)
  await submit(t, request({ address: 'other-mart', shop_name: 'Other Shop' }))
  const page = await openShops(b)
  const more = (id) => page.ids[id].children[0].children.find((node) => node.tag === 'details')
  const panel = (id) => more(id).children[1].children.map((line) => line.children[0].textContent)
  assert.deepEqual(panel('waiting'), ['Name', 'Phone', 'Day', 'Reference'])
  assert.deepEqual(panel('decided'), ['Name', 'Phone', 'Reference', 'Note'])
  assert.equal(more('waiting').children[0].getAttribute('aria-label'), 'More: Other Shop')
  assert.equal(page.ids.shops.all().filter((node) => node.tag === 'details').length, 0)
  await page.language()
  assert.equal(more('waiting').children[0].getAttribute('aria-label'), 'ព័ត៌មានបន្ថែម: Other Shop')
  t.db.prepare('UPDATE shop_requests SET decided_at = ? WHERE id = 1').run(new Date(Date.now() - 91 * DAY).toISOString())
  await b.get('/api/shops')
  const later = await openShops(b)
  const row = later.ids.decided.children[0]
  assert.equal(row.children[0].textContent, 'Erased')
  const reference = requests(t)[0].reference
  assert.equal(row.children.find((node) => node.tag === 'details').children[0].getAttribute('aria-label'), `More: ${reference}`)
  assert.equal(cells(row).length, 9)
})

check('the page: the state of a shop is a chip, in both languages', async () => {
  const { t, b } = await owner()
  for (const [address, state] of [['one-shop', 'approved'], ['two-shop', 'creating'], ['off-shop', 'disabled']]) addShop(t, address, state)
  const page = await openShops(b)
  const chips = () => Object.fromEntries(page.ids.shops.children.map((row) => {
    const chip = row.all().find((node) => node.className.startsWith('chip'))
    return [chip.textContent, chip.className]
  }))
  assert.deepEqual(chips(), { Live: 'chip live', 'Approved, not created yet': 'chip next', 'Being created': 'chip next', Off: 'chip' })
  await page.language()
  assert.deepEqual(Object.keys(chips()).sort(), ['កំពុងដំណើរការ', 'កំពុងបង្កើត', 'បានបិទ', 'បានយល់ព្រម មិនទាន់បង្កើត'].sort())
})

async function neededAndWrongBoxes(options) {
  const { t, page } = await onePage(options)
  await page.press('Approve')
  const needed = () => Object.values(page.form().elements).filter((node) => node.getAttribute('aria-required') === 'true').map((node) => node.name)
  const stars = () => page.form().all().filter((node) => node.className === 'star').length
  const invalid = () => Object.values(page.form().elements).filter((node) => node.getAttribute('aria-invalid') === 'true').map((node) => node.name)
  assert.deepEqual([needed(), stars(), invalid()], [['address', 'plan', 'code'], 3, []])
  const words = () => page.form().textContent
  assert.ok(words().includes('Cannot be undone.') && !/optional|required/i.test(words()))
  page.form().elements.address.value = 'bm-admin'
  page.form().elements.code.value = t.wrongCode()
  await page.submit()
  assert.deepEqual(invalid(), ['address'])
  page.form().elements.address.value = 'sunrise-mart'
  page.form().elements.code.value = t.wrongCode()
  await page.submit()
  assert.deepEqual(invalid(), ['code'], 'the old mark is gone')
  await page.press('Refuse')
  assert.deepEqual([needed(), stars()], [['code'], 1])
  await page.language()
  assert.ok(words().includes('មិនអាចត្រឡប់វិញបានទេ។'))
}
check('the page: needed boxes carry a star and aria-required, a wrong one aria-invalid', neededAndWrongBoxes)
mutant('the old mark stays', { page: ["removeAttribute('aria-invalid')", "getAttribute('aria-invalid')"] }, neededAndWrongBoxes)

check('the page: the code box holds a pasted "123 456", and Khmer digits are sent plain', async () => {
  const { t, code, page } = await onePage({})
  await page.press('Approve')
  assert.ok(page.form().elements.code.maxLength >= 7)
  const plain = code()['X-Console-Code']
  page.form().elements.code.value = `${plain.slice(0, 3)} ${plain.slice(3)}`.replace(/\d/g, (d) => String.fromCharCode(0x17e0 + Number(d)))
  await page.submit()
  assert.equal(requests(t)[0].state, 'approved', page.text('message'))
})

check('the home page link is named in the chosen language', async () => {
  const { b } = await owner()
  const page = await openHome(b)
  assert.deepEqual([page.who(), page.redirects], ['owner', []])
  assert.equal(page.link(), 'Shops')
  await page.language()
  assert.equal(page.link(), 'ហាង')
})

check('the home page: Sign out works even when the first "still here" call fails', async () => {
  for (const [id, path] of [['signout', '/api/signout'], ['signout-all', '/api/signout-all']]) {
    const { b } = await owner()
    const page = await openHome(answering(b, (method, url, answer) => (url === '/api/session/touch' ? offline() : answer)))
    await page.press(id)
    assert.deepEqual(page.redirects, ['/signin'], path)
  }
  const { b } = await owner()
  const page = await openHome(answering(b, (method, url, answer) => (url.startsWith('/api/signout') ? offline() : answer)))
  await page.press('signout')
  assert.deepEqual([page.redirects, page.message()], [[], 'It did not work. Try again.'])
  // Not even the first call is answered: a message, not a dead page.
  const lost = await openHome(answering(b, (method, url, answer) => (url === '/api/me' ? offline() : answer)))
  assert.deepEqual([lost.redirects, lost.message()], [[], 'It did not work. Try again.'])
})

run()
