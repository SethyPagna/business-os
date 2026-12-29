// User/admin password-management policy regression guard.
// Run: node scripts/test-user-admin-password-policy-pure.cjs
const fs = require('fs')
const path = require('path')
const assert = require('assert')

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'users.ts'), 'utf8')
let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`PASS ${name}`)
}

const handlerStart = source.indexOf('async function handlePasswordChange')
const handlerEnd = source.indexOf('// -- Role CRUD', handlerStart)
assert.ok(handlerStart >= 0 && handlerEnd > handlerStart, 'password handler block missing')
const handler = source.slice(handlerStart, handlerEnd)

check('self change-password route is self-only and requires the current password', () => {
  assert.match(source, /change-password'[^\n]*requireCurrent: true[^\n]*requireSelf: true[^\n]*allowInactive: false/)
  assert.match(handler, /options\.requireSelf && Number\(actor\?\.id \|\| 0\) !== Number\(targetId \|\| 0\)/)
  // The compare lives in refuseWrongCurrentPassword since it became rate limited.
  assert.match(handler, /if \(options\.requireCurrent\) \{[\s\S]*?Current password required[\s\S]*?refuseWrongCurrentPassword\(c, user\.id, currentPassword/)
  // Since U-profile3 (X3) the compare runs inside lib/currentPasswordGuard.ts,
  // after the attempt is reserved; its behaviour is pinned by
  // test-current-password-rate-limit-pure.cjs. Here: the chain still reaches it.
  assert.match(source, /async function refuseWrongCurrentPassword[\s\S]*?verifyCurrentPassword\(c, \{[^}]*\}, currentPassword, passwordHash\)[\s\S]*?if \(verdict\.ok\) return null/)
  const guard = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'currentPasswordGuard.ts'), 'utf8')
  // E6: the compare is lib/passwordHash.ts verifyPassword (PBKDF2, legacy bcrypt).
  assert.match(guard, /export async function verifyCurrentPassword[\s\S]*?\(await verifyPassword\(String\(candidate \|\| ''\), String\(passwordHash \|\| ''\), env\)\)\.ok/)
  assert.doesNotMatch(handler, /body\.adminOverride/)
})

check('admin reset route is admin-only, can target another admin, and may reset an inactive account', () => {
  assert.match(source, /reset-password'[^\n]*requireCurrent: false[^\n]*requireAdminControl: true[^\n]*requireSelf: false[^\n]*allowInactive: true/)
  assert.match(handler, /options\.requireAdminControl && !isAdminControlUser\(actor\)/)
  assert.match(handler, /if \(!options\.allowInactive && !user\.is_active\)/)
})

check('peer admins, including the primary recovery admin, are manageable (explicit user decision Sep 1 2026)', () => {
  const manageStart = source.indexOf('function canManageTarget')
  const manageEnd = source.indexOf('async function getUserWithRole', manageStart)
  const manage = source.slice(manageStart, manageEnd)
  assert.match(manage, /if \(!isAdminControlUser\(actor\)\) return false/)
  assert.doesNotMatch(manage, /if \(isPrimaryAdmin\(target\)\) return false/)
  assert.doesNotMatch(manage, /isAdminControlUser\(target\)/)
})

check('admin edit path can change status of another manageable admin, including the primary admin', () => {
  const putStart = source.indexOf("app.put('/users/:id'")
  const putEnd = source.indexOf('// -- Self-service profile', putStart)
  const putBlock = source.slice(putStart, putEnd)
  assert.match(putBlock, /if \(!canManageTarget\(actor, existingSecurity\)\)/)
  assert.match(putBlock, /const nextIsActive = markDeleted \? 0 : activeFlag\(body\.is_active/)
  assert.match(putBlock, /is_active = @is_active/)
  assert.match(putBlock, /if \(nextIsActive === 0 \|\| [^\n]*revokeUserSessions\(c\.env, Number\(id\), \{ change: statements \}\)/)
  assert.doesNotMatch(putBlock, /Primary admin account cannot be deactivated or deleted/)
})

console.log(`PASS ${passed} user/admin password policy checks`)
