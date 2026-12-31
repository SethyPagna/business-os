'use strict'
// While Telegram sign-in is off, a shop is as it was: the same requests go to this Worker and to the same Worker without the
// sign-in routes, and every status, header, body and database call must be the same.
// Run: node scripts/test-portal-telegram-off-pure.cjs
// Against a released version instead: node scripts/test-portal-telegram-off-pure.cjs --against <its cloudflare folder>
// (the answers of every request; the database calls only of requests without a session, whose reading became cheaper with the sign-in).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { createSigninWorld, person, SETUP, SHOP_URL, STAFF_URL, WEBHOOK } = require('./harness/telegram-signin-world.cjs')
const { CONSENT_VERSION } = require('./harness/consent_version.cjs')

const WITHOUT_SIGNIN = {
  'index.ts': [
    ["app.use('/api/portal/telegram/webhook', async (c, next) => (await import('./routes/portalTelegram')).portalTelegramWebhookGate(c, next))", ''],
    ["late('/api/portal', () => import('./routes/portalTelegram'))", ''],
  ],
  'routes/portal.ts': [
    ['await withTelegramSignin(c.env, settings, buildPublicPortalConfig(settings, c.env))', 'buildPublicPortalConfig(settings, c.env)'],
    ['withTelegramSignin(c.env, settings, buildPublicPortalConfig(settings, c.env)).then((base) => withActiveRecommendedProducts(c.env, base))', 'withActiveRecommendedProducts(c.env, buildPublicPortalConfig(settings, c.env))'],
  ],
}
const MEMBER_TOKEN = 'NOT-A-REAL-member-session'
const START = '/api/portal/auth/telegram/start'
const MEMBER_REQUESTS = new Set(['who am I, a member', 'the saved list of a member', 'sign out'])
const isGateRead =(call) => call.length === 1 && call[0].includes('customer_portal_telegram_signin_enabled')

// [name, request]. The last column: may this Worker read the sign-in switch for it? Only at addresses that no page of an off shop uses.
const requests = (w) => {
  const visitor = w.browser()
  const member = w.browser()
  member.jar.set('bos_portal', { value: MEMBER_TOKEN, path: '/' })
  const start = { acceptTerms: true, ageConfirmed: true, locale: 'en' }
  const foreign = { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' }, body: { update_id: 1 } }
  return [
    ['the website settings', () => visitor.get('/api/portal/config'), false],
    ['the first page', () => visitor.get('/api/portal/bootstrap'), false],
    ['who am I, a visitor', () => visitor.get('/api/portal/auth/me'), false],
    ['who am I, a member', () => member.get('/api/portal/auth/me'), false],
    ['the saved list of a member', () => member.get('/api/portal/account/cart'), false],
    ['a sign-in with a password', () => visitor.post('/api/portal/auth/signin', { phone: '012000000', password: 'wrong-password' }), false],
    ['an address that does not exist', () => visitor.post('/api/portal/auth/nothing'), false],
    ['start', () => visitor.post(START, start), true],
    ['start, from another site', () => w.send(`${SHOP_URL}${START}`, foreign), false],
    ['start, as a form', () => visitor.post(START, start, { headers: { 'content-type': 'text/plain' } }), false],
    ['start, a large body', () => visitor.post(START, 'x'.repeat(70 * 1024)), true],
    ['poll', () => visitor.post('/api/portal/auth/telegram/poll', { token: 'x' }), true],
    ['devices, a visitor', () => visitor.get('/api/portal/account/devices'), true],
    ['devices, a member', () => member.get('/api/portal/account/devices'), true],
    ['sign out others', () => member.post('/api/portal/account/devices/sign-out-others'), true],
    ['sign out', () => member.post('/api/portal/auth/signout'), false],
    ['the webhook, a stranger', () => w.send(`${STAFF_URL}${WEBHOOK}`, foreign), 'answer-only'],
    ['the webhook, a stranger on the shop host', () => w.send(`${SHOP_URL}${WEBHOOK}`, foreign), 'answer-only'],
    ['the webhook, opened in a browser', () => w.send(`${STAFF_URL}${WEBHOOK}`), 'answer-only'],
  ]
}

// `agreed`: the policies the member agreed to, as that Worker knows them; the answers are compared without it.
async function record(w, agreed = CONSENT_VERSION) {
  const hash = createHash('sha256').update(MEMBER_TOKEN).digest('hex')
  w.raw.prepare(`INSERT INTO portal_accounts (id, name, phone, member_code, status, consent_version, consent_at, age_confirmed_at)
    VALUES (1, 'Member One', '012000001', 'W-7KQ4-M9XD', 'active', '${agreed}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`).run()
  // A young session: one near its end is renewed, and its cookie would carry the second of the request (test-portal-session-update-pure.cjs has those).
  w.raw.prepare('INSERT INTO portal_sessions (account_id, token_hash, expires_at, created_at, last_seen_at) VALUES (1, ?, ?, ?, NULL)')
    .run(hash, new Date(Date.now() + 398 * 86400e3).toISOString(), new Date(Date.now() - 86400e3).toISOString())
  const seen = []
  for (const [name, ask, readsSwitch] of requests(w)) {
    const { value, calls } = await w.measure(ask)
    seen.push({ name, readsSwitch, answer: { status: value.status, headers: value.headers, cookies: value.cookies, text: value.text.replaceAll(agreed, CONSENT_VERSION) }, calls })
  }
  return seen
}

async function main() {
  const at = process.argv.indexOf('--against')
  const released = at > 0 ? path.resolve(process.argv[at + 1]) : null
  const now = await createSigninWorld()
  const before = released ? await createSigninWorld({}, released) : await createSigninWorld(WITHOUT_SIGNIN)
  if (released) console.log(`against ${path.basename(path.dirname(released))}`)
  const agreed = released ? /PORTAL_CONSENT_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(released, 'src', 'lib', 'portalAccounts.ts'), 'utf8'))[1] : CONSENT_VERSION
  const recordBefore = (w) => record(w, agreed)
  const shops = [
    ['nothing set up', { setup: {}, switchValue: null }, 0],
    ['nothing set up, the switch turned on', { setup: {}, switchValue: 'true' }, 0],
    ['the two secrets stored, nothing else', { switchValue: null, bot: null }, 1],
    ['the two secrets stored, the switch on, no bot connected', { switchValue: 'true', bot: null }, 1],
    ['the bot connected, the switch never touched', { switchValue: null }, 1],
    ['the bot connected, the switch off', { switchValue: 'false' }, 1],
    ['the bot connected, a switch value that is not exactly true', { switchValue: 'TRUE' }, 1],
  ]
  for (const [shop, options, gateReads] of shops) {
    const [old, fresh] = [await before.run(recordBefore, options), await now.run((w) => record(w), options)]
    let extra = 0
    fresh.forEach((each, i) => {
      assert.deepEqual(each.answer, old[i].answer, `${shop}: ${each.name}: the answer`)
      if (each.readsSwitch === 'answer-only') return assert.equal(each.calls.length, 0, `${shop}: ${each.name}: no database call at all`)
      const calls = each.readsSwitch ? each.calls.filter((call) => !isGateRead(call)) : each.calls
      extra += each.calls.length - calls.length
      if (released && MEMBER_REQUESTS.has(each.name)) return
      assert.deepEqual(calls, old[i].calls, `${shop}: ${each.name}: the database calls`)
    })
    assert.equal(extra, gateReads, `${shop}: reads of the switch`)
    console.log(`ok  ${shop}: ${fresh.length} requests answered as before, ${extra} read of the switch, at an address no page uses`)
  }

  // Control: with sign-in on, the same comparison is not equal, so it can tell.
  const [off, on] = [await before.run(recordBefore), await now.run((w) => record(w))]
  const differing = on.filter((each, i) => JSON.stringify(each.answer) !== JSON.stringify(off[i].answer)).map((each) => each.name)
  assert.deepEqual(differing, ['the website settings', 'the first page', 'start', 'start, a large body', 'poll', 'devices, a visitor', 'devices, a member', 'sign out others'])
  const flags = on.slice(0, 2).map((each) => { const body = JSON.parse(each.answer.text); return (body.config ?? body).telegramSignin })
  assert.deepEqual(flags, [true, true], 'the website is told in both answers')
  console.log('ok  control: with sign-in on, exactly the sign-in answers differ')

  // After the owner has connected the bot and turned the switch off, only Telegram itself still reaches the shop: a person who writes to the bot gets a clear answer.
  await now.run(async (w) => {
    const { value, written } = await w.measure(() => w.telegram(person(5550001).writes('hello')))
    assert.equal(value.status, 200)
    assert.match(value.json.text, /not available right now/)
    assert.equal(written, 0)
  }, { switchValue: 'false' })
  console.log('ok  the bot of a shop that turned it off says so, and writes nothing')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
