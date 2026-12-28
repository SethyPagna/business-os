'use strict'
// A new password, an account switched off, a device rejected or a two-step sign-in cleared ends sign-ins. That was a second save: when it was lost, the
// old sign-in, say on a stolen phone, went on behind the new password. Now both are saved or neither. Also: an administrator made ordinary is signed out
// (nobody ever approved that device), and of two people who save the same account at once the second is told.
// The real routes and lib/auth.ts with real cookies, on every migration. Run (from cloudflare/): node scripts/test-account-change-ends-sign-ins-pure.cjs
const assert = require('node:assert/strict')
const bcrypt = require('bcryptjs')
const world = require('./harness/accounts_world.cjs')
const { OWNER, SECOND, CASHIER, PASSWORD, NEW, HASH, users, auth, devices, get, row, signedIn, send, edit, reset } = world

const cutOff = () => world.raw.exec("CREATE TRIGGER cut_off BEFORE UPDATE OF revoked_at ON user_sessions BEGIN SELECT RAISE(ABORT, 'Network connection lost') ; END")

let passed = 0
async function check(name, run) {
  reset()
  try { await run(); passed += 1; console.log(`ok - ${name}`) } catch (error) { process.exitCode = 1; console.error(`not ok - ${name}\n${error.message}`) }
}
/** `act` once with the end of the sign-ins cut off (nothing may be saved), then again undisturbed. */
async function bothOrNeither(who, act, saved) {
  const before = signedIn(who)
  cutOff()
  const broken = await act()
  assert.ok(broken.status >= 500, JSON.stringify(broken))
  assert.deepEqual([saved(), signedIn(who)], [false, before], 'nothing is saved alone')
  world.raw.exec('DROP TRIGGER cut_off')
  const answer = await act()
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.deepEqual([saved(), signedIn(who)], [true, 0])
}
const has = (id, password) => bcrypt.compareSync(password, row(id).password) || row(id).password !== HASH

;(async () => {
  await check('an administrator gives somebody a new password', () =>
    bothOrNeither(CASHIER, () => send(users, 'POST', `/users/${CASHIER}/reset-password`, { newPassword: NEW }), () => has(CASHIER, NEW)))
  await check('a new password by the e-mailed link', () =>
    bothOrNeither(CASHIER, () => send(auth, 'POST', '/password-reset/complete', { accessToken: 'link', newPassword: NEW }, null), () => has(CASHIER, NEW)))
  await check('an account is switched off', () =>
    bothOrNeither(CASHIER, () => edit(CASHIER, { is_active: 0 }), () => row(CASHIER).is_active === 0))
  await check('two-step sign-in is cleared for somebody', () =>
    bothOrNeither(CASHIER, () => send(auth, 'POST', '/otp/recover', { userId: CASHIER, password: PASSWORD, confirmation: 'RESET 2FA' }), () => row(CASHIER).otp_enabled === 0))
  for (const decision of ['revoke', 'reject']) await check(`a device: ${decision}`, () =>
    bothOrNeither(CASHIER, () => send(devices, 'POST', `/${CASHIER}/${decision}`), () => get('SELECT status FROM trusted_devices WHERE id = @id', { id: CASHIER }).status === 'rejected'))

  await check('the own password: this browser stays signed in, the others do not; a forced change is over', async () => {
    world.raw.prepare(`INSERT INTO user_sessions(user_id,token_hash,expires_at,last_seen_at) VALUES(${CASHIER},'other','2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP)`).run({})
    world.raw.exec(`UPDATE users SET must_change_password = 1 WHERE id = ${CASHIER}`)
    const answer = await send(users, 'POST', `/users/${CASHIER}/change-password`, { currentPassword: PASSWORD, newPassword: NEW }, CASHIER)
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.deepEqual([signedIn(CASHIER), has(CASHIER, NEW), row(CASHIER).must_change_password], [1, true, 0])
  })

  await check('an administrator made ordinary signs in again, anybody else stays signed in', async () => {
    assert.equal((await edit(CASHIER, { role_id: 77 })).status, 200)
    assert.equal((await edit(SECOND, { name: 'Second person' })).status, 200)
    assert.deepEqual([signedIn(CASHIER), signedIn(SECOND)], [1, 1])
    assert.equal((await edit(SECOND, { role_id: 77 })).status, 200)
    assert.deepEqual([signedIn(SECOND), signedIn(OWNER)], [0, 1])
  })

  await check('the same when their role loses full control', async () => {
    world.raw.exec(`UPDATE users SET role_id = 78 WHERE id = ${SECOND}; UPDATE users SET role_id = 77 WHERE id = ${CASHIER}`)
    const change = (id, name, permissions) => send(users, 'PUT', `/roles/${id}`, { name, permissions })
    assert.equal((await change(77, 'Team leader', { sales: true, reports: true })).status, 200)
    assert.deepEqual([signedIn(CASHIER), signedIn(SECOND)], [1, 1])
    assert.equal((await change(78, 'Owners', { sales: true })).status, 200)
    assert.deepEqual([signedIn(CASHIER), signedIn(SECOND), signedIn(OWNER)], [1, 0, 1])
  })

  await check('two people save the same account at once: the second is told and nothing of it is saved', async () => {
    world.meanwhile = `UPDATE users SET permissions = '{"sales":false}', updated_at = '2026-12-02 08:00:00' WHERE id = ${CASHIER}`
    const answer = await edit(CASHIER, { name: 'Late', is_active: 0 })
    assert.deepEqual([answer.status, answer.body?.code, answer.body?.actualUpdatedAt], [409, 'write_conflict', '2026-12-02 08:00:00'], JSON.stringify(answer.body))
    assert.equal(answer.body.current.password, undefined)
    assert.deepEqual([row(CASHIER).name, row(CASHIER).is_active, row(CASHIER).permissions, signedIn(CASHIER)], ['cashier', 1, '{"sales":false}', 1])
  })

  await check('a stale save that changes nothing itself does not bring an account back that was switched off meanwhile', async () => {
    world.meanwhile = `UPDATE users SET is_active = 0, updated_at = '2026-12-02 08:00:00' WHERE id = ${CASHIER}`
    assert.equal((await edit(CASHIER, {})).status, 409)
    assert.equal(row(CASHIER).is_active, 0)
  })
  await check('the own profile is saved while an administrator changes the e-mail: told, and the new e-mail stays', async () => {
    world.meanwhile = `UPDATE users SET email = 'new@shop.test', updated_at = '2026-12-02 08:00:00' WHERE id = ${CASHIER}`
    const answer = await send(users, 'PUT', `/users/${CASHIER}/profile`, { username: 'cashier', name: 'Cashier two', currentPassword: PASSWORD }, CASHIER)
    assert.deepEqual([answer.status, answer.body.code], [409, 'write_conflict'])
    assert.deepEqual([row(CASHIER).email, row(CASHIER).name], ['new@shop.test', 'cashier'])
  })
  await check('a role whose answer is lost is saved and said so; a deleted role says its name and rights in the history', async () => {
    const made = await send(users, 'POST', '/roles', { name: 'Keeper', permissions: { inventory: true } })
    world.answerLost = true
    const answer = await send(users, 'PUT', `/roles/${made.body.id}`, { name: 'Keeper two', permissions: { inventory: true } })
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    assert.equal(answer.body.name, 'Keeper two')
    assert.equal((await send(users, 'DELETE', `/roles/${made.body.id}`)).status, 200)
    const said = JSON.parse(get("SELECT details FROM audit_logs WHERE action = 'delete' AND entity = 'role' ORDER BY id DESC LIMIT 1").details)
    assert.deepEqual([said.name, said.permissions.inventory], ['Keeper two', true])
  })
  await check('the answer of a save is lost and it is sent again: saved, said so, and in the history', async () => {
    for (const changes of [{ name: 'Cashier two' }, { is_active: 0 }]) {
      const rows = () => get('SELECT COUNT(*) AS n FROM audit_logs').n, before = rows()
      world.answerLost = true
      const answer = await edit(CASHIER, changes)
      assert.equal(answer.status, 200, JSON.stringify(answer.body))
      assert.equal(rows(), before + 1)
    }
    assert.equal(signedIn(CASHIER), 0)
  })
  console.log(`\n${passed} checks passed.`)
})().catch((error) => { console.error(error); process.exit(1) })
