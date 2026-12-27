'use strict'
// Opening or closing new website accounts is an administrator's decision. The real settings route over a real migrated SQLite.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')

const KEY = 'customer_portal_signup_enabled'
const admin = { id: 7, username: 'admin', name: 'Admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }
const h = createProductsRouteHarness({ user: admin })
const permissions = h.load('lib/permissions.ts')
h.setActionTier((...args) => permissions.getActionTier(...args))
const manager = { id: 32, username: 'manager', name: 'Manager', role_code: 'manager', permissions: '{}',
  role_permissions: JSON.stringify(h.load('lib/roleDefaults.ts').DEFAULT_ROLE_PERMISSIONS.manager) }
const settings = h.load('routes/settings.ts').default
const context = { waitUntil: (promise) => { promise?.catch?.(() => {}) }, passThroughOnException: () => {} }
const save = async (user, body) => {
  h.setUser(user)
  const res = await settings.request('http://local/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB: h.raw }, context)
  return { status: res.status, json: await res.json().catch(() => null) }
}
const stored = (key) => h.raw.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value

;(async () => {
  h.raw.db.prepare('DELETE FROM settings WHERE key = ?').run(KEY)
  assert.equal(permissions.hasPermission(manager, 'customer_portal'), true, 'the manager edits the website')
  for (const key of [KEY, ` ${KEY.toUpperCase()} `]) {
    const refused = await save(manager, { [key]: 'true', customer_portal_about_title: 'About us' })
    assert.equal(refused.status, 403, JSON.stringify(refused.json))
  }
  assert.equal((await save(manager, { [KEY]: 'true' })).json.code, 'admin_control_setting_required')
  assert.equal(stored(KEY), undefined)
  assert.notEqual(stored('customer_portal_about_title'), 'About us', 'nothing of a refused save is written')
  assert.equal((await save(manager, { customer_portal_about_title: 'About us' })).status, 200, 'the rest of the website is still theirs')
  assert.equal(stored('customer_portal_about_title'), 'About us')
  console.log('PASS a website editor cannot open new accounts; the rest of the website still saves')

  const opened = await save(admin, { [KEY]: 'true' })
  assert.equal(opened.status, 200, JSON.stringify(opened.json))
  assert.equal(stored(KEY), 'true')
  assert.equal((await save(manager, { [KEY]: 'true', customer_portal_about_title: 'Hello' })).status, 200, 'sending the present value back changes nothing')
  assert.equal((await save(manager, { [KEY]: 'false' })).status, 403)
  assert.equal(stored(KEY), 'true')
  assert.equal((await save(admin, { [KEY]: 'false' })).status, 200)
  assert.equal(stored(KEY), 'false')
  console.log('PASS an administrator opens and closes them')
})().catch((error) => { console.error('FAIL', error.stack || error.message); process.exit(1) })
