// Signed-out sign-in routes are counted at the edge (wrangler [[ratelimits]] AUTH_LIMITER: no D1, no KV) before they do
// anything, so a flood cannot spend the day's database reads or KV writes. A known till counts for itself, and a missing
// or broken limiter lets people sign in.
//
// Drives the REAL routes/auth.ts against the full migrated schema (harness/load_auth_route.cjs).
//
// Run: node scripts/test-sign-in-edge-limit-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createAuthHarness } = require('./harness/load_auth_route.cjs')
const { createPortalHarness } = require('./harness/load_portal_auth_route.cjs')

const ROUTES = [
  ['/login', { username: 'cashier', password: 'right-password' }],
  ['/otp/verify', { userId: 1, token: '000000', otpChallenge: 'x' }],
  ['/oauth/start', { mode: 'login' }],
  ['/password-reset/email', { identifier: 'cashier' }],
  ['/password-reset/admin-request', { identifier: 'cashier' }],
  ['/password-reset/complete', { accessToken: 'x', newPassword: 'a-new-long-pass' }],
]
const LIMIT = 30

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

function countingLimiter() {
  const counts = new Map()
  return { counts, limit: async ({ key }) => { counts.set(key, (counts.get(key) || 0) + 1); return { success: counts.get(key) <= LIMIT } } }
}

function harness(limiter) {
  const h = createAuthHarness()
  if (limiter) h.env.AUTH_LIMITER = limiter
  h.addUser({ id: 1, username: 'cashier', password: 'right-password' })
  const statements = []
  const prepare = h.db.prepare
  h.db.prepare = (sql) => { statements.push(sql); return prepare(sql) }
  let kvWrites = 0
  const put = h.cacheKv.put
  h.cacheKv.put = async (...args) => { kvWrites += 1; return put(...args) }
  return { h, statements, kvWrites: () => kvWrites }
}

async function main() {
  for (const [route, body] of ROUTES) {
    await check(`${route}: the 31st signed-out call in a minute is 429 with no database or KV work`, async () => {
      const { h, statements, kvWrites } = harness(countingLimiter())
      for (let i = 0; i < LIMIT; i++) await h.request(route, 'POST', body)
      const before = [statements.length, kvWrites()]
      const res = await h.request(route, 'POST', body)
      assert.equal(res.status, 429, JSON.stringify(res.body))
      assert.equal(res.body.code, 'login_rate_limited_network')
      assert.deepEqual([statements.length, kvWrites()], before)
    })
  }

  await check('each network has its own count', async () => {
    const { h } = harness(countingLimiter())
    for (let i = 0; i <= LIMIT; i++) await h.request('/oauth/start', 'POST', { mode: 'login' }, { ip: '198.51.100.1' })
    const other = await h.request('/login', 'POST', { username: 'cashier', password: 'right-password' }, { ip: '198.51.100.2' })
    assert.equal(other.status, 200, JSON.stringify(other.body))
  })

  const PORTAL_ROUTES = [
    ['/auth/signup', { name: 'Visitor', phone: '012 888 222', password: 'visitor-pass', consent: true }],
    ['/auth/signin', { identifier: 'Visitor', phone: '012 888 222', password: 'visitor-pass', consent: true }],
  ]
  const shopWifi = { ip: '198.51.100.9' }

  for (const [route, body] of PORTAL_ROUTES) {
    await check(`storefront ${route}: the 31st call in a minute is 429 with no database work`, async () => {
      const h = createPortalHarness({ env: { AUTH_LIMITER: countingLimiter() } })
      // A new phone each time, so the 10-failure lockout behind the edge count never trips.
      for (let i = 0; i < LIMIT; i++) {
        const res = await h.request(route, 'POST', { ...body, phone: `012 700 ${100 + i}` })
        assert.notEqual(res.status, 429, `call ${i + 1}: ${JSON.stringify(res.body)}`)
      }
      const statements = []
      const prepare = h.raw.prepare
      h.raw.prepare = (sql) => { statements.push(sql); return prepare.call(h.raw, sql) }
      const res = await h.request(route, 'POST', body)
      assert.equal(res.status, 429, JSON.stringify(res.body))
      assert.equal(res.body.code, 'rate_limited')
      assert.equal(statements.length, 0)
    })
  }

  await check('customers on the shop network do not use up the staff count', async () => {
    const limiter = countingLimiter()
    const shop = createPortalHarness({ env: { AUTH_LIMITER: limiter } })
    for (let i = 0; i <= LIMIT; i++) await shop.request('/auth/signin', 'POST', PORTAL_ROUTES[1][1], shopWifi)
    const { h } = harness(limiter)
    const staff = await h.request('/login', 'POST', { username: 'cashier', password: 'right-password' }, shopWifi)
    assert.equal(staff.status, 200, JSON.stringify(staff.body))
  })

  await check('staff tries on the shop network do not use up the customer count', async () => {
    const limiter = countingLimiter()
    const { h } = harness(limiter)
    for (let i = 0; i <= LIMIT; i++) await h.request('/oauth/start', 'POST', { mode: 'login' }, shopWifi)
    const shop = createPortalHarness({ env: { AUTH_LIMITER: limiter } })
    const customer = await shop.request('/auth/signin', 'POST', PORTAL_ROUTES[1][1], shopWifi)
    assert.notEqual(customer.status, 429, JSON.stringify(customer.body))
  })

  await check('without the binding, and when the binding fails, sign-in works', async () => {
    const none = harness(null)
    assert.equal((await none.h.request('/login', 'POST', { username: 'cashier', password: 'right-password' })).status, 200)
    const broken = harness({ limit: async () => { throw new Error('unavailable') } })
    assert.equal((await broken.h.request('/login', 'POST', { username: 'cashier', password: 'right-password' })).status, 200)
  })

  await check('both deploy configs declare the binding with the same ceiling', async () => {
    for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
      const toml = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n')
      assert.match(toml, /\[\[ratelimits\]\]\nname = "AUTH_LIMITER"\nnamespace_id = "1002"\nsimple = \{ limit = 30, period = 60 \}/, file)
    }
  })

  console.log(`test-sign-in-edge-limit-pure.cjs: ${passed} checks passed`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
