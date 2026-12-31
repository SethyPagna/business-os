'use strict'
// The shop gives a website member a new password (Contacts): the member's sign-ins end with it, in one save. As two saves a lost second one left whoever
// used the old password signed in. The whole Worker on every update. Run (from cloudflare/): node scripts/test-member-password-ends-sign-ins-pure.cjs
const assert = require('node:assert/strict')
const { createExactShop } = require('./harness/exact-shop.cjs')

;(async () => {
  const shop = await createExactShop(), w = shop.world
  w.exec(`INSERT INTO portal_accounts(id,membership_id,name,phone,password_hash,contact_id,status) VALUES(1,'M-1','Member','012000001','old',701,'active');
    INSERT INTO portal_sessions(account_id,token_hash,expires_at) VALUES(1,'a','2027-12-01'),(1,'b','2027-12-01')`)
  const signedIn = () => w.row('SELECT COUNT(*) AS n FROM portal_sessions WHERE revoked_at IS NULL').n
  const password = () => w.row('SELECT password_hash AS p FROM portal_accounts').p
  const give = (contact) => shop.call('POST', `/api/customers/${contact}/portal-reset`, {})

  w.exec("CREATE TRIGGER cut_off BEFORE UPDATE OF revoked_at ON portal_sessions BEGIN SELECT RAISE(ABORT, 'cut off') ; END")
  const lost = await give(701)
  assert.ok(lost.status >= 500, `${lost.status}`)
  assert.deepEqual([password(), signedIn()], ['old', 2], 'neither is saved alone')

  w.exec('DROP TRIGGER cut_off')
  const answer = await give(701)
  assert.equal(answer.status, 200, answer.text)
  assert.notEqual(password(), 'old')
  assert.equal(signedIn(), 0)
  console.log('ok - a new password for a member and the end of the sign-ins are one save')
})().catch((error) => { console.error(error); process.exit(1) })
