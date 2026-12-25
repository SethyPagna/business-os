'use strict'
// The REAL Worker under Miniflare: a connected shop's requests follow the grant
// stored in system_flags, through the middleware in src/index.ts; a shop with no
// console address ignores the same row.
//
// Run (from cloudflare/): node scripts/test-plan-grant-native.cjs
const { randomBytes } = require('node:crypto')
const { bootWorld, createReporter } = require('./harness/real_worker_world.cjs')

// One memo period (paid plan, 5 s) and a little more.
const nextMemoPeriod = () => new Promise((resolve) => setTimeout(resolve, 6000))
const grant = (features, serial = 1) => JSON.stringify({
  schema: 1, shop: 'bm', serial, definition_version: 1, issued_at: '2026-12-22T09:00:00Z', full: false, enforcement: 'on',
  plan: { key: 'pro', name: { en: 'Pro', km: 'Pro' } }, features, limits: {}, comes_with: {},
})
const PUT = "INSERT OR REPLACE INTO system_flags (key, value) VALUES ('plan_grant', ?)"

async function main() {
  const { check, finish } = createReporter()
  const boot = (bindings) => bootWorld({ adminPassword: randomBytes(12).toString('base64url'), bindings })
  const refused = (r) => r.status === 403 && r.json?.code === 'plan_feature_unavailable'

  const shop = await boot({ PLAN_CONSOLE_URL: 'https://console.example.test', PRODUCT_PLAN: 'ultra' })
  try {
    await check('connected, no grant yet: PRODUCT_PLAN decides', async (t) => {
      const res = await shop.api('GET', '/api/ai/responses')
      t.eq('status', res.status, 200)
    })
    await check('connected: the stored grant refuses on the real route and reaches the bootstrap', async (t) => {
      await shop.run(PUT, grant({ ai: false }))
      await nextMemoPeriod()
      const res = await shop.api('GET', '/api/ai/responses')
      t.ok('refused', refused(res), res.json)
      const bootstrap = await shop.api('GET', '/api/auth/bootstrap')
      t.eq('plan name', bootstrap.json?.system?.plan?.name, 'pro')
      t.eq('ai', bootstrap.json?.system?.plan?.features?.ai, false)
    })
    await check('connected: a new grant is followed, a broken row changes nothing', async (t) => {
      await shop.run(PUT, grant({ ai: true }, 2))
      await nextMemoPeriod()
      t.eq('allowed again', (await shop.api('GET', '/api/ai/responses')).status, 200)
      await shop.run(PUT, 'not json')
      await nextMemoPeriod()
      t.eq('still allowed', (await shop.api('GET', '/api/ai/responses')).status, 200)
    })
  } finally { await shop.dispose() }

  const plain = await boot({})
  try {
    await check('not connected: the same row is never read', async (t) => {
      await plain.run(PUT, grant({ ai: false, gdrive: false, backup_auto: false }))
      await nextMemoPeriod()
      t.eq('status', (await plain.api('GET', '/api/ai/responses')).status, 200)
      const plan = (await plain.api('GET', '/api/auth/bootstrap')).json?.system?.plan
      t.eq('plan', plan, { name: 'ultra', explicit: false, invalid: false, features: { backup_auto: true, gdrive: true, ai: true } })
    })
  } finally { await plain.dispose() }
  finish('plan grant on the real Worker')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
