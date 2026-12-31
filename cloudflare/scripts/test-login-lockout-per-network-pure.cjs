// S-auth4d: sign-in lockout denial of service.
//
// The escalating lockout (lib/loginLockout.ts) and the per-account sliding
// limiter were keyed on the account alone, so ANYONE who knew a username
// could fail it six times from anywhere and the owner, typing the right
// password at the shop, waited -- and one failure every 30 minutes kept the
// wait armed forever. Also /otp/verify spent its per-user allowance before
// checking the sign-in challenge, so ten garbage calls naming a user id
// blocked that user's second factor without knowing any password.
//
// Now the lockout and the per-account limiter are scoped to the network
// (account + IP): the attacker's network waits, the owner's does not. What
// still spans networks is a much higher account-wide failure ceiling
// (LOGIN_ACCOUNT_WIDE_MAX), so guessing spread over many IPs stays bounded.
//
// Drives the REAL routes/auth.ts against the full migrated schema
// (harness/load_auth_route.cjs).
//
// Run: node scripts/test-login-lockout-per-network-pure.cjs

const assert = require('node:assert/strict')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')

let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    process.exitCode = 1
    console.log(`FAIL ${name}: ${error.message}`)
  }
}

const ATTACKER = '198.51.100.66'
const OWNER = '203.0.113.10'

async function main() {
  await check('failures from one network lock that network, not the owner elsewhere', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 701, username: 'owner', name: 'Owner', email: 'owner@shop.test', password: 'right-password' })
    const answers = []
    for (let i = 0; i < 7; i++) {
      answers.push(await h.request('/login', 'POST', { username: i % 2 ? 'owner@shop.test' : 'owner', password: `wrong-${i}` }, { ip: ATTACKER }))
    }
    for (let i = 0; i < 5; i++) assert.equal(answers[i].status, 401, `attempt ${i + 1} is a plain wrong-password answer`)
    assert.equal(answers[5].status, 429, 'the attacker network is locked on its 6th failure')
    assert.equal(answers[5].body.locked, true)
    // The attacker's network stays locked even with the right password.
    const attackerRight = await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: ATTACKER })
    assert.equal(attackerRight.status, 429, 'the locked network gets no password compare')

    // The owner, on another network, signs in.
    const owner = await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: OWNER })
    assert.equal(owner.status, 200, 'a victim on another network is not locked out by the attacker')
    assert.ok(!owner.body.locked)
  })

  await check('the per-account sliding limiter is per network too', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 702, username: 'owner', name: 'Owner', email: 'owner@shop.test', password: 'right-password' })
    // 8 failures from the attacker (the per-account limiter's allowance).
    for (let i = 0; i < 8; i++) await h.request('/login', 'POST', { username: 'owner', password: 'wrong' }, { ip: ATTACKER })
    const owner = await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: OWNER })
    assert.equal(owner.status, 200, 'the per-account limiter filled from one network does not refuse another')
  })

  await check('aliases still share one lockout within a network (P2-1 kept)', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 703, username: 'dara', name: 'Dara Sok', email: 'dara@shop.test', password: 'right-password' })
    const aliases = ['dara', 'dara@shop.test', 'Dara Sok']
    const answers = []
    for (let i = 0; i < 6; i++) answers.push(await h.request('/login', 'POST', { username: aliases[i % 3], password: 'wrong' }, { ip: ATTACKER }))
    assert.equal(answers[5].status, 429, 'six failures across three aliases lock the account on that network')
    const viaOtherAlias = await h.request('/login', 'POST', { username: 'DARA@SHOP.TEST', password: 'right-password' }, { ip: ATTACKER })
    assert.equal(viaOtherAlias.status, 429)
  })

  await check('guessing spread over many networks meets the account-wide ceiling', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 704, username: 'owner', name: 'Owner', email: 'owner@shop.test', password: 'right-password' })
    let refusedAt = 0
    for (let i = 0; i < 80; i++) {
      // Four failures per network: under both per-network allowances.
      const ip = `192.0.2.${Math.floor(i / 4) + 1}`
      const res = await h.request('/login', 'POST', { username: 'owner', password: 'wrong' }, { ip })
      if (res.status === 429) { refusedAt = i + 1; break }
      assert.equal(res.status, 401)
    }
    assert.ok(refusedAt > 8, `the ceiling is not the per-network allowance (refused at ${refusedAt})`)
    assert.ok(refusedAt > 0 && refusedAt <= 41, `distributed guessing is bounded account-wide (refused at ${refusedAt})`)
    // A fresh network with the right password is refused while it is full:
    // the ceiling bounds guessing, it is not a per-network lock.
    const fresh = await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: '192.0.2.200' })
    assert.equal(fresh.status, 429)
  })

  await check('a success clears only its own network, and success does not spend the ceiling', async () => {
    const h = createAuthHarness()
    h.addUser({ id: 705, username: 'owner', name: 'Owner', email: 'owner@shop.test', password: 'right-password' })
    for (let i = 0; i < 6; i++) await h.request('/login', 'POST', { username: 'owner', password: 'wrong' }, { ip: ATTACKER })
    assert.equal((await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: OWNER })).status, 200)
    // The owner's success does not unlock the attacker's network.
    assert.equal((await h.request('/login', 'POST', { username: 'owner', password: 'wrong' }, { ip: ATTACKER })).status, 429)
    // Fifty successful sign-ins (a shared till) never fill the ceiling.
    for (let i = 0; i < 50; i++) {
      assert.equal((await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: `192.0.2.${i + 1}` })).status, 200)
    }
  })

  await check('failed authenticator codes lock that network only', async () => {
    const h = createAuthHarness()
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    h.addUser({ id: 706, username: 'owner', name: 'Owner', email: 'owner@shop.test', password: 'right-password', otpSecret: secret })
    const first = await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: ATTACKER })
    assert.equal(first.body.otpRequired, true)
    for (let i = 0; i < 6; i++) {
      await h.request('/otp/verify', 'POST', { userId: 706, token: '000000', otpChallenge: first.body.otpChallenge }, { ip: ATTACKER })
    }
    const owner = await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: OWNER })
    assert.equal(owner.status, 200)
    assert.equal(owner.body.otpRequired, true, 'the owner reaches the second factor from their own network')
  })

  await check('typing the password again between wrong codes does not start the wait anew; a finished sign-in clears it', async () => {
    const h = createAuthHarness()
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    h.addUser({ id: 708, username: 'owner', name: 'Owner', email: 'owner@shop.test', password: 'right-password', otpSecret: secret })
    const step = async token => {
      const login = await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: ATTACKER })
      assert.equal(login.body.otpRequired, true, 'the right password still reaches the code step')
      return h.request('/otp/verify', 'POST', { userId: 708, token, otpChallenge: login.body.otpChallenge }, { ip: ATTACKER })
    }
    const answers = []
    for (let i = 0; i < 6; i++) answers.push(await step('000000'))
    assert.deepEqual(answers.map(res => res.status), [401, 401, 401, 401, 401, 429], 'a password between every two codes: the sixth wrong code waits all the same')
    assert.equal(answers[5].body.code, 'login_locked')
    assert.equal((await step(await h.codeAt(secret))).status, 429, 'while it waits, the right code waits too')
    const row = () => h.raw.prepare("SELECT failed_count FROM login_lockouts WHERE username LIKE '#otp:708@%'").get([])
    assert.equal(row().failed_count, 6)
    h.raw.prepare('UPDATE login_lockouts SET locked_until = NULL').run([])
    assert.equal((await step(await h.codeAt(secret))).status, 200, 'after the wait the right code signs in')
    assert.equal(row(), undefined, 'and only that clears the count')
  })

  // 27 Dec 2026: the server's own rows are named '#uid:<id>' and '#otp:<id>', and a typed name went into the same column as it was.
  await check('a typed name that looks like one of the server\'s own keys never reaches that row: it cannot clear a wait, set one, or fill one', async () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    const shop = () => {
      const h = createAuthHarness()
      h.addUser({ id: 708, username: 'owner', name: 'Owner', email: 'owner@shop.test', password: 'right-password', otpSecret: secret })
      h.addUser({ id: 709, username: 'cashier', name: '#otp:708', email: 'c@shop.test', password: 'cashier-password' })
      h.addUser({ id: 710, username: 'helper', name: ' #UID:708', email: 'd@shop.test', password: 'helper-password' })
      const count = key => h.raw.prepare('SELECT failed_count FROM login_lockouts WHERE username = ?').get([`${key}@${ATTACKER}`])?.failed_count ?? 0
      const signIn = (username, password) => h.request('/login', 'POST', { username, password }, { ip: ATTACKER })
      const code = async token => {
        const login = await signIn('owner', 'right-password')
        assert.equal(login.body.otpRequired, true)
        return h.request('/otp/verify', 'POST', { userId: 708, token, otpChallenge: login.body.otpChallenge }, { ip: ATTACKER })
      }
      return { h, count, signIn, code }
    }
    // An account with such a display name signs in: the wrong codes of the owner stay counted.
    const clear = shop()
    for (let i = 0; i < 5; i++) await clear.code('000000')
    assert.equal((await clear.signIn('#otp:708', 'cashier-password')).status, 200, 'control: a display name signs in')
    assert.equal(clear.count('#otp:708'), 5, 'the count of wrong codes is still there')
    assert.equal((await clear.code('000000')).status, 429, 'the sixth wrong code waits')

    // The same for the account-wide count of wrong passwords.
    const fails = shop()
    for (let i = 0; i < 5; i++) await fails.signIn('owner', 'wrong')
    assert.equal((await fails.signIn('#uid:708', 'helper-password')).status, 200)
    assert.equal(fails.count('#uid:708'), 5)

    // A stranger who knows no password types it: the owner does not wait for that.
    const set = shop()
    for (const typed of ['#otp:708', ' #OTP:708 ', '#uid:708', '##otp:708', `#otp:708@${ATTACKER}`]) for (let i = 0; i < 6; i++) await set.signIn(typed, 'x')
    assert.deepEqual([set.count('#otp:708'), set.count('#uid:708')], [0, 0], 'nothing was written under the server\'s own keys')
    set.h.raw.prepare('DELETE FROM rate_limit_events').run([]) // the limit per network is another rule, and thirty tries reach it
    assert.equal((await set.code(await set.h.codeAt(secret))).status, 200, 'the owner signs in')
    // A typed name still waits by itself, and two different names never share one row.
    assert.equal((await set.signIn('#otp:708', 'cashier-password')).status, 429)
    const typedRows = set.h.raw.prepare('SELECT username, failed_count FROM login_lockouts WHERE failed_count >= 6').all([])
    assert.equal(typedRows.length >= 4, true, JSON.stringify(typedRows))
  })

  // A wrong password of an account is counted twice: under the typed name and under the account. The typed name's key is a fingerprint since 6.0.4152,
  // so a row with the plain name is never read again; the account's row kept its key and holds the wait over the update.
  await check('who waits now waits on: names, names with a # and the server\'s own rows', async () => {
    for (const [stored, username, id] of [['owner', 'owner', 711], ['#1 shop', '#1 shop', 712], ['#vip: dara', '#VIP: Dara', 713], ['fourteen', 'fourteen', 714]]) {
      const h = createAuthHarness()
      h.addUser({ id, username, name: `Name ${id}`, email: `${id}@shop.test`, password: 'right-password' })
      for (const key of [stored, `#uid:${id}`]) h.raw.prepare("INSERT INTO login_lockouts (username, failed_count, locked_until) VALUES (?, 7, strftime('%Y-%m-%dT%H:%M:%fZ','now','+60 seconds'))").run([`${key}@${ATTACKER}`])
      const answer = await h.request('/login', 'POST', { username, password: 'right-password' }, { ip: ATTACKER })
      assert.deepEqual([answer.status, answer.body.code], [429, 'login_locked'], stored)
    }
  })

  await check('/otp/verify: calls without a live challenge do not spend the user\'s allowance', async () => {
    const h = createAuthHarness()
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    h.addUser({ id: 707, username: 'owner', name: 'Owner', email: 'owner@shop.test', password: 'right-password', otpSecret: secret })
    for (let i = 0; i < 12; i++) {
      const res = await h.request('/otp/verify', 'POST', { userId: 707, token: '000000', otpChallenge: `forged-${i}` }, { ip: `198.51.100.${i + 1}` })
      assert.equal(res.status, 401, 'no live challenge: refused as expired, not rate limited')
    }
    const first = await h.request('/login', 'POST', { username: 'owner', password: 'right-password' }, { ip: OWNER })
    assert.equal(first.body.otpRequired, true)
    const verified = await h.request('/otp/verify', 'POST', { userId: 707, token: await h.codeAt(secret), otpChallenge: first.body.otpChallenge }, { ip: OWNER })
    assert.equal(verified.status, 200, 'the owner\'s real code still works after forged calls')
    assert.ok(verified.body.token || verified.body.user || verified.body.success !== false)
  })

  console.log(`test-login-lockout-per-network-pure.cjs: ${passed} checks passed`)
}

main().catch((error) => {
  console.error('test-login-lockout-per-network-pure.cjs FAILED')
  console.error(error)
  process.exitCode = 1
})
