'use strict'
// Everybody signs in with their username, name, e-mail or phone. Each was only compared with its own kind, so a cashier could take an administrator's e-mail
// as username: the e-mail then opened the cashier's sign-in and the administrator could not get in with it any more. Now a new one may not be any of the four
// of somebody else. What two people share from an older day stops no save that leaves it alone.
// Run (from cloudflare/): node scripts/test-sign-in-names-belong-to-one-person-pure.cjs
const assert = require('node:assert/strict')
const world = require('./harness/accounts_world.cjs')
const { SECOND, CASHIER, PASSWORD, users, auth, row, send, edit, reset } = world

const exec = (sql) => world.raw.exec(sql)
let passed = 0
async function check(name, run) {
  reset()
  exec(`UPDATE users SET email = 'second@shop.test', phone = '012 345 678', phone_lookup = '012345678', name = 'Sokha Chan', otp_enabled = 0 WHERE id = ${SECOND}`)
  try { await run(); passed += 1; console.log(`ok - ${name}`) } catch (error) { process.exitCode = 1; console.error(`not ok - ${name}\n${error.message}`) }
}
const profile = (id, changes, actor = id) => {
  const { username, name, email, phone } = row(id)
  return send(users, 'PUT', `/users/${id}/profile`, { username, name, email, phone, currentPassword: PASSWORD, ...changes }, actor)
}
const signIn = (name) => send(auth, 'POST', '/login', { username: name, password: PASSWORD }, null)
const saved = (answer) => assert.equal(answer.status, 200, JSON.stringify(answer.body))
const taken = (answer, code) => assert.deepEqual([answer.status, answer.body?.code], [409, code], JSON.stringify(answer.body))

;(async () => {
  await check('the harm: whoever takes an e-mail as username locks its owner out of it', async () => {
    assert.equal((await signIn('second@shop.test')).status, 200)
    const answer = await profile(CASHIER, { username: 'second@shop.test' })
    assert.equal((await signIn('second@shop.test')).status, 200, 'the e-mail still opens the right account')
    taken(answer, 'username_taken')
  })
  await check('a username, a name, an e-mail or a phone of somebody else, whatever box it is typed in', async () => {
    for (const [changes, code] of [
      [{ username: 'Second@Shop.test' }, 'username_taken'], [{ username: '012345678' }, 'username_taken'], [{ username: '012 345 678' }, 'username_taken'], [{ username: 'sokha chan' }, 'username_taken'],
      [{ username: 'second' }, 'username_taken'], [{ name: 'second' }, 'name_taken'], [{ name: 'second@shop.test' }, 'name_taken'], [{ name: '012-345-678' }, 'name_taken'], [{ name: 'Sokha Chan' }, 'name_taken'],
      [{ email: 'second@shop.test' }, 'email_taken'], [{ phone: '012345678' }, 'phone_taken'],
    ]) taken(await profile(CASHIER, changes), code)
    exec(`UPDATE users SET username = '099888777', name = 'boss@shop.test' WHERE id = ${SECOND}`)
    taken(await profile(CASHIER, { phone: '099 888 777' }), 'phone_taken')
    taken(await profile(CASHIER, { email: 'boss@shop.test' }), 'email_taken')
    assert.deepEqual([row(CASHIER).username, row(CASHIER).name, row(CASHIER).email, row(CASHIER).phone], ['cashier', 'cashier', null, null])
  })
  await check('the same on the Users page, for a new and for an old account', async () => {
    taken(await edit(CASHIER, { name: 'second@shop.test' }), 'name_taken')
    taken(await send(users, 'POST', '/users', { username: '012345678', name: 'New one', password: 'a-long-enough-pass-9', role_id: row(CASHIER).role_id }), 'username_taken')
  })
  await check('ordinary names go through: the own name as username, a name with a number in it, a removed account\'s name', async () => {
    saved(await profile(CASHIER, { username: 'dara', name: 'Dara', email: 'dara@shop.test', phone: '098 111 222', __rename_cascade: 'record_only' }))
    saved(await profile(CASHIER, { name: 'Shop 012345678' }))
    exec(`UPDATE users SET deleted_at = '2026-12-01', is_active = 0 WHERE id = ${SECOND}`)
    saved(await profile(CASHIER, { username: 'second@shop.test', __rename_cascade: 'record_only' }))
  })
  await check('two people with the same name or phone from an older day too: a new phone, the own profile, switched off', async () => {
    exec(`UPDATE users SET name = 'Sokha Chan', phone = '012 345 678', phone_lookup = '012345678' WHERE id = ${CASHIER}`)
    saved(await edit(CASHIER, { email: 'c@shop.test' }))
    saved(await profile(CASHIER, { username: 'cashier' }))
    saved(await edit(CASHIER, { is_active: 0 }))
    taken(await edit(CASHIER, { name: 'second' }), 'name_taken')
  })
  await check('two people who share a word from an older day can still save everything else', async () => {
    exec(`UPDATE users SET username = 'second@shop.test' WHERE id = ${CASHIER}`)
    saved(await profile(CASHIER, { phone: '098 111 222' }))
    saved(await edit(SECOND, { phone: '098 333 444' }))
    taken(await profile(CASHIER, { name: 'second@shop.test' }), 'name_taken')
  })
  console.log(`\n${passed} checks passed.`)
})().catch((error) => { console.error(error); process.exit(1) })
