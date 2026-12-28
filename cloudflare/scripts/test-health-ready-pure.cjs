'use strict'
// GET /health/ready, for a watcher outside: /health answers 200 with the database down, this one says 503. It reads one
// row by its primary key (the one the 15-minute cron writes), so it also says whether the timed jobs run.
// Runs the real src/index.ts handler on the real schema.
// Run (from cloudflare/): node scripts/test-health-ready-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadWorker, SRC } = require('./harness/index_with_stubs.cjs')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const rawDb = openDb(loadAll())
const statements = []
let mode = 'up' // 'up' | 'down' | 'hangs'
const db = {
  prepare(sql) {
    return { get: async (params) => {
      statements.push({ sql, params })
      if (mode === 'down') throw new Error('D1_ERROR: Network connection lost.')
      if (mode === 'hangs') return new Promise(() => {})
      return rawDb.prepare(sql).get(params)
    } }
  },
}
const worker = () => loadWorker({ libs: { './lib/db': { getDb: () => db } } })
const ask = (app, host = 'admin.example.test') => app.fetch(new Request(`https://${host}/health/ready`), {}, { waitUntil() {}, passThroughOnException() {} })
const ticked = (minutesAgo) => {
  rawDb.exec("DELETE FROM settings WHERE key = 'cron_rotation_state'")
  if (minutesAgo !== null) rawDb.exec(`INSERT INTO settings (key, value, updated_at) VALUES ('cron_rotation_state', '{"secret":"Synthetic Shop"}', datetime('now', '-${minutesAgo} minutes'))`)
}
const realNow = Date.now
let ahead = 0
Date.now = () => realNow() + ahead
const nextPeriod = () => { ahead += 30_001 }

let passed = 0
const check = async (name, run) => { statements.length = 0; mode = 'up'; ahead = 0; ticked(1); await run(); passed += 1; console.log(`PASS ${name}`) }
const answer = async (app, status, word, host) => {
  const response = await ask(app, host)
  assert.equal(response.status, status)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(await response.text(), JSON.stringify({ status: word }))
}

async function main() {
  await check('ready while the database answers and the cron ticked in the last 30 minutes, on the staff and the shop host', async () => {
    await answer(worker(), 200, 'ready')
    await answer(worker(), 200, 'ready', 'shop.example.test')
    ticked(29)
    await answer(worker(), 200, 'ready')
  })
  await check('not ready: the cron stopped, never ran, or the database is down; nothing but the word leaves', async () => {
    ticked(31)
    await answer(worker(), 503, 'not ready')
    ticked(null)
    await answer(worker(), 503, 'not ready')
    ticked(1)
    mode = 'down'
    await answer(worker(), 503, 'not ready')
  })
  await check('a read that hangs answers 503 after 5 seconds', async () => {
    mode = 'hangs'
    const started = realNow()
    await answer(worker(), 503, 'not ready')
    const took = realNow() - started
    assert.ok(took >= 4_900 && took < 7_000, String(took))
  })
  await check('100 calls in 30 seconds are one read, of one row by its primary key; the next period reads again', async () => {
    const app = worker()
    await answer(app, 200, 'ready')
    ticked(31)
    for (let i = 0; i < 99; i += 1) await answer(app, 200, 'ready')
    assert.equal(statements.length, 1)
    const { sql, params } = statements[0]
    const plan = rawDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((row) => row.detail)
    assert.equal(plan.length, 1)
    assert.match(plan[0], /^SEARCH settings USING .*\(key=\?\)$/)
    nextPeriod()
    await Promise.all(Array.from({ length: 20 }, () => ask(app)))
    assert.equal(statements.length, 2, 'callers that come during the read do not read too')
    await answer(app, 503, 'not ready')
  })
  await check('the address reaches the Worker on both plans', () => {
    for (const file of ['wrangler.toml', 'wrangler.free.toml']) {
      const list = /run_worker_first = \[([\s\S]*?)\]/.exec(fs.readFileSync(path.join(SRC, '..', file), 'utf8'))[1]
      assert.ok(list.includes('"/health/ready"'), `${file}: without it the page files answer 200 whatever the database does`)
    }
  })
  console.log(`${passed} checks passed`)
}

main().catch((error) => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1 })
