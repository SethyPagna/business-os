'use strict'
// Who gave whom which rights: a changed account or role says it in the history, a new one named only itself.
// The real routes/users.ts and lib/audit.ts on every migration. Run (from cloudflare/): node scripts/test-new-rights-in-the-history-pure.cjs
const assert = require('node:assert/strict')
const world = require('./harness/accounts_world.cjs')
const { CASHIER, users, row, get, send, reset } = world

const last = () => { const r = get('SELECT entity, action, details, new_value FROM audit_logs ORDER BY id DESC LIMIT 1'); return { ...r, said: JSON.parse(r.details || r.new_value) } }
;(async () => {
  reset()
  const user = { username: 'dara', name: 'Dara', password: 'a-long-enough-pass-9', role_id: row(CASHIER).role_id }
  let answer = await send(users, 'POST', '/users', { ...user, permissions: { products_edit: true, sales: false } })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal(last().action, 'create')
  assert.deepEqual(last().said.permissions, JSON.parse(row(answer.body.id).permissions), 'the own rights of a new account')
  assert.equal(last().said.permissions.products_edit, true)

  answer = await send(users, 'POST', '/users', { ...user, username: 'vanna', name: 'Vanna' })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.equal('permissions' in last().said, false, 'without own rights the role says it all')
  assert.equal(last().said.roleId, user.role_id)

  answer = await send(users, 'POST', '/roles', { name: 'Stock keeper', permissions: { inventory: true } })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.deepEqual([last().entity, last().said.name, last().said.permissions.inventory], ['role', 'Stock keeper', true], 'the rights of a new role')
  console.log('ok - a new account and a new role say their rights in the history')
})().catch((error) => { console.error(error.message); process.exit(1) })
