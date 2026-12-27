// A failed sign-in is written to the history: who was tried, when, from which device and network
// (lib/signInFailureLog.ts, called by routes/auth.ts). Before it, a wrong password left no trace
// anyone could read: only counters that are deleted by the next right password.
//
// What must hold:
//   - one line per account per window, one line for ALL names that match no account, and a line stops
//     being written at a fixed count, so a flood cannot fill audit_logs;
//   - no password, no code, and no unmatched name is stored (people type passwords into the name box);
//   - the answer to the person signing in does not change, for a known or an unknown name;
//   - the actor columns stay empty: whoever typed it has not proved to be that account.
//
// Drives the REAL routes/auth.ts over the full migrated schema (harness/load_auth_route.cjs).
// Run: node scripts/test-sign-in-failure-log-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')

const OTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const WRONG = 'Wr0ng-Passw0rd-7781'
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)) }

// Building the migrated schema costs seconds, so the checks share one database and start from empty counters and history.
let shared = null
function harness(options) {
  if (!options && shared) {
    for (const table of ['audit_logs', 'rate_limit_events', 'login_lockouts']) shared.raw.prepare(`DELETE FROM ${table}`).run({})
    shared.cacheKv.store.clear()
    return shared
  }
  const h = createAuthHarness(options)
  if (!options) shared = h
  h.addUser({ id: 801, username: 'dara', name: 'Dara Sok', email: 'dara@shop.test', password: 'right-password' })
  h.addUser({ id: 802, username: 'sokha', name: 'Sokha', password: 'right-password', otpSecret: OTP_SECRET })
  h.addUser({ id: 803, username: 'gone', name: 'Gone', password: 'right-password' })
  h.raw.prepare('UPDATE users SET is_active = 0 WHERE id = 803').run({})
  return h
}
const lines = (h) => h.raw.prepare("SELECT * FROM audit_logs WHERE action = 'login_failed' ORDER BY id").all({})
  .map((row) => ({ ...row, parsed: JSON.parse(row.details) }))
const tryLogin = async (h, username, extra = {}, request = {}) => {
  const res = await h.request('/login', 'POST', { username, password: WRONG, deviceName: 'Chrome on Windows', deviceTz: 'Asia/Phnom_Penh', ...extra }, request)
  await settle()
  return res
}
const allText = (h) => JSON.stringify(h.raw.prepare('SELECT * FROM audit_logs').all({}))
const everyTable = (h) => h.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all({})
  .map(({ name }) => JSON.stringify(h.raw.prepare(`SELECT * FROM "${name}"`).all({}))).join('\n').toLowerCase()

let failures = 0
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`) } catch (error) { failures += 1; console.error(`not ok - ${name}\n${error.stack || error}`) }
}

;(async () => {
  await check('a wrong password writes who was tried, when, from which device and network, and no actor', async () => {
    const h = harness()
    const res = await tryLogin(h, 'dara', {}, { ip: '198.51.100.7', headers: { 'CF-IPCountry': 'KH' } })
    assert.equal(res.status, 401)
    const [line, ...more] = lines(h)
    assert.ok(line, 'a line is written')
    assert.equal(more.length, 0)
    assert.equal(line.entity, 'user')
    assert.equal(line.entity_id, '801')
    assert.equal(line.user_id, null, 'nobody proved to be this person')
    assert.equal(line.user_name, null)
    assert.equal(line.device_name, 'Chrome on Windows')
    assert.equal(line.new_value, null)
    assert.equal(line.parsed.username, 'dara')
    assert.equal(line.parsed.account, 'active')
    assert.equal(line.parsed.tries, 1)
    assert.equal(line.parsed.wrong_password, 1)
    assert.match(line.parsed.last_try_at, /^\d{4}-\d{2}-\d{2}T.*Z$/)
    assert.deepEqual(line.parsed.places.map(({ last_try_at: _at, ...place }) => place), [{ network: '198.51.100.7', country: 'KH', device: 'Chrome on Windows', tries: 1 }])
  })

  await check('the same person tried again under any of their names, and from another network, stays one line', async () => {
    const h = harness()
    for (let i = 0; i < 3; i += 1) await tryLogin(h, 'dara', {}, { ip: '198.51.100.7' })
    await tryLogin(h, 'DARA@shop.test', {}, { ip: '198.51.100.7' })
    await tryLogin(h, 'dara', { deviceName: 'Safari on iOS (iPhone)' }, { ip: '2001:db8:1:2:aaaa::1' })
    await tryLogin(h, 'dara', { deviceName: 'Safari on iOS (iPhone)' }, { ip: '2001:db8:1:2:bbbb::9' })
    const all = lines(h)
    assert.equal(all.length, 1)
    assert.equal(all[0].parsed.tries, 6)
    assert.equal(all[0].device_name, 'Safari on iOS (iPhone)', 'the row names the latest device')
    assert.deepEqual(all[0].parsed.places.map((p) => [p.network, p.tries]), [['198.51.100.7', 4], ['2001:db8:1:2::/64', 2]])
  })

  await check('a flood of made-up names from many networks is ONE line, with none of the names', async () => {
    const h = harness()
    for (let i = 0; i < 40; i += 1) await tryLogin(h, `ghost-name-${i}`, {}, { ip: `203.0.113.${i + 1}` })
    const all = lines(h)
    assert.equal(all.length, 1)
    assert.equal(all[0].entity_id, null)
    assert.equal(all[0].parsed.username, null)
    assert.equal(all[0].parsed.account, 'none')
    assert.equal(all[0].parsed.tries, 40)
    assert.equal(all[0].parsed.places.length, 5, 'places are bounded')
    assert.equal(all[0].parsed.places.at(-1).network, '203.0.113.40', 'the newest network is always named')
    assert.ok(!allText(h).includes('ghost-name'), 'an unmatched name may be a password: it is not stored')
  })

  await check('device names made up on one network take one place, so a second network still shows', async () => {
    const h = harness()
    for (let i = 0; i < 6; i += 1) await tryLogin(h, 'dara', { deviceName: `Made up ${i}` }, { ip: '198.51.100.7' })
    await tryLogin(h, 'dara', { deviceName: 'Second' }, { ip: '203.0.113.9' })
    assert.deepEqual(lines(h)[0].parsed.places.map((p) => [p.network, p.device, p.tries]), [['198.51.100.7', 'Made up 5', 6], ['203.0.113.9', 'Second', 1]])
  })

  await check('a body that is no sign-in is refused as such, not answered with a server error', async () => {
    const h = harness()
    for (const body of [null, 'text', 7, [], { username: { a: 1 }, password: 'x' }, { username: 'dara', password: 5 }]) {
      const answer = await h.request('/login', 'POST', body)
      assert.deepEqual([answer.status, answer.body.code], [400, 'credentials_required'], JSON.stringify(body))
    }
    assert.equal(lines(h).length, 0)
  })

  await check('no password, no code and no password typed as a name reaches the history or any other table', async () => {
    const h = harness()
    await tryLogin(h, 'dara')
    await tryLogin(h, WRONG)
    await h.request('/password-reset/admin-request', 'POST', { identifier: WRONG })
    const first = await h.request('/login', 'POST', { username: 'sokha', password: 'right-password' })
    assert.equal(first.body.otpRequired, true)
    const wrongCode = (await h.codeAt(OTP_SECRET, 500))
    const second = await h.request('/otp/verify', 'POST', { userId: 802, token: wrongCode, otpChallenge: first.body.otpChallenge, deviceName: 'Edge on Windows' })
    await settle()
    assert.equal(second.status, 401)
    const text = allText(h)
    for (const secret of [WRONG, 'right-password', wrongCode, first.body.otpChallenge]) assert.ok(!text.includes(secret), 'a secret was stored')
    assert.ok(!everyTable(h).includes(WRONG.toLowerCase()), 'the wait and the limits keep a fingerprint, not the text')
    const code = lines(h).find((line) => line.entity_id === '802')
    assert.ok(code, 'a wrong code after a right password is a failed sign-in too')
    assert.equal(code.parsed.wrong_code, 1)
    assert.equal(code.parsed.wrong_password, 0)
    assert.equal(code.device_name, 'Edge on Windows')
  })

  await check('a two-step secret from before the encryption key is encrypted by the first right code, and goes on working', async () => {
    const h = harness({})
    const stored = () => h.raw.prepare('SELECT otp_secret FROM users WHERE id = 802').get({}).otp_secret
    const enter = async (at) => {
      const first = await h.request('/login', 'POST', { username: 'sokha', password: 'right-password' })
      return h.request('/otp/verify', 'POST', { userId: 802, token: await h.codeAt(OTP_SECRET, at), otpChallenge: first.body.otpChallenge })
    }
    assert.equal((await enter(500)).status, 401)
    assert.equal(stored(), OTP_SECRET, 'a wrong code changes nothing')
    assert.equal((await enter(0)).status, 200)
    const locked = stored()
    assert.ok(!locked.includes(OTP_SECRET))
    assert.equal((await enter(1)).status, 200, 'the next code is still right')
    assert.equal(stored(), locked, 'encrypted once')
  })

  await check('an account that is turned off is named as such, and answers as an unknown name does', async () => {
    const h = harness()
    const off = await tryLogin(h, 'gone', {}, { ip: '198.51.100.20' })
    const unknown = await tryLogin(h, 'nobody', {}, { ip: '198.51.100.21' })
    assert.equal(off.status, 401)
    assert.deepEqual({ status: off.status, body: off.body }, { status: unknown.status, body: unknown.body })
    assert.deepEqual(lines(h).map((line) => line.parsed.account), ['off', 'none'])
  })

  await check('a right password writes no failed line', async () => {
    const h = harness()
    const res = await h.request('/login', 'POST', { username: 'dara', password: 'right-password' })
    await settle()
    assert.equal(res.status, 200)
    assert.equal(lines(h).length, 0)
  })

  await check('the next hour starts a new line', async () => {
    const h = harness()
    await tryLogin(h, 'dara', {}, { ip: '198.51.100.7' })
    h.raw.prepare("UPDATE audit_logs SET created_at = datetime('now', '-61 minutes') WHERE action = 'login_failed'").run({})
    await tryLogin(h, 'dara', {}, { ip: '198.51.100.7' })
    assert.deepEqual(lines(h).map((line) => line.parsed.tries), [1, 1])
  })

  await check('tries at the same moment: one line, none lost', async () => {
    const h = harness()
    await Promise.all(Array.from({ length: 5 }, (_, i) => h.request('/login', 'POST', { username: 'dara', password: WRONG }, { ip: `198.51.100.${50 + i}` })))
    await settle()
    const all = lines(h)
    assert.equal(all.length, 1)
    assert.equal(all[0].parsed.tries, 5)
    assert.equal(all[0].parsed.wrong_password, 5)
  })

  await check('a full line is not written any more', async () => {
    const h = harness()
    await tryLogin(h, 'ghost', {}, { ip: '198.51.100.7' })
    const [line] = lines(h)
    h.raw.prepare('UPDATE audit_logs SET details = @details WHERE id = @id').run({ id: line.id, details: JSON.stringify({ ...line.parsed, tries: 200 }) })
    const before = lines(h)[0].details
    await tryLogin(h, 'ghost2', {}, { ip: '198.51.100.8' })
    assert.equal(lines(h).length, 1)
    assert.equal(lines(h)[0].details, before)
  })

  await check('device text is bounded and holds no control characters', async () => {
    const h = harness()
    await tryLogin(h, 'dara', { deviceName: `Evil\u0000\n\u2028${'x'.repeat(5000)}` })
    const [line] = lines(h)
    assert.ok(line.device_name.length <= 120)
    assert.ok(!/[\u0000-\u001f\u2028]/.test(line.device_name))
  })

  await check('a known account and an unknown name run the same history statements', async () => {
    const h = harness()
    const seen = []
    const prepare = h.db.prepare
    h.db.prepare = (sql) => { if (sql.includes('login_failed')) seen.push(sql.replace(/\s+/g, ' ').trim().slice(0, 60)); return prepare(sql) }
    await tryLogin(h, 'dara', {}, { ip: '198.51.100.30' })
    const known = seen.splice(0)
    await tryLogin(h, 'nobody', {}, { ip: '198.51.100.31' })
    h.db.prepare = prepare
    assert.ok(known.length > 0)
    assert.deepEqual(seen, known)
  })

  await check('the line is found through the index on action and time, not by reading the table', async () => {
    const h = harness()
    const plan = h.raw.prepare(`EXPLAIN QUERY PLAN SELECT id, details FROM audit_logs WHERE action = 'login_failed'
      AND created_at >= datetime('now', '-60 minutes') AND entity_id IS @account_id ORDER BY created_at DESC LIMIT 1`).all({ account_id: '1' }).map((row) => row.detail).join(' | ')
    assert.match(plan, /USING INDEX idx_audit_logs_action_created \(action=\? AND created_at>\?\)/)
    assert.ok(!/TEMP B-TREE/.test(plan), plan)
  })

  await check('control: without the call in the route nothing is written (what the old code did)', async () => {
    const h = harness({ mutate: (text, rel) => (rel === 'routes/auth.ts' ? text.replaceAll('await noteFailedSignIn(', 'await (async () => {})(') : text) })
    await tryLogin(h, 'dara')
    assert.equal(lines(h).length, 0)
  })

  if (failures) { console.error(`${failures} failing`); process.exit(1) }
  console.log('all ok')
})()
