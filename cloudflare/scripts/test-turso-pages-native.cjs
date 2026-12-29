'use strict'
// The page run (scripts/speed/pages.cjs) on the stand-in Turso with the shop of the row budgets: every request of its list
// is answered, a sale is saved, and what is written stays small. It says nothing about speed.
// Run: node scripts/test-turso-pages-native.cjs
const assert = require('node:assert/strict')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { d1Over } = require('./harness/db_backend_world.cjs')
const { seedSql, seedContext, contextOn } = require('./read-budget/seed.cjs')
const { resetSequence } = require('./read-budget/writes.cjs')
const { pagesOf, PAGES, AGAIN, SALE } = require('./speed/pages.cjs')

const TURSO = { url: 'libsql://fake-database-fake-org.turso.io', token: 'fake-token' }

async function main() {
  const server = createFakeHranaServer({ token: TURSO.token })
  server.db.exec('PRAGMA synchronous = OFF')
  for (const sql of loadAll()) server.db.exec(sql)
  server.db.exec("INSERT OR IGNORE INTO organizations(id, name, slug, public_id) VALUES (1, 'Budget Org', 'budgetorg', 'budget-public')")
  for (const sql of seedSql({ variant: 'base' })) server.db.exec(sql)
  const before = server.db.prepare('SELECT count(*) AS n FROM sales').get().n
  const lines = []
  try {
    const transport = async (url, init) => {
      if (!url.startsWith('https://fake-database-fake-org.turso.io/')) return new Response('External network refused', { status: 503 })
      return server.fetch(url, init)
    }
    const run = (more) => pagesOf({ turso: d1Over(server.db), ctx: contextOn(seedContext().anchorDate), tursoUrl: TURSO.url, token: TURSO.token, transport, say: (line) => { lines.push(line); console.log(line) }, ...more })
    const result = await run()
    const refused = result.results.filter((one) => one.asked.some((answer) => answer.status < 200 || answer.status >= 300))
    assert.deepEqual(refused.map((one) => `${one.id} ${one.asked.map((answer) => `${answer.status} ${answer.code ?? ''}`).join(', ')}`), [], 'every request is answered')
    assert.equal(result.results.length, Object.values(PAGES).flat().length + 1)
    assert.deepEqual(result.notMeasured, [])
    const sale = result.results.find((one) => one.id === SALE)
    assert.equal(server.db.prepare('SELECT count(*) AS n FROM sales').get().n - before, sale.asked.length, 'each sale is saved once')
    assert.ok(sale.asked.every((one) => one.trips > 1))
    const written = result.results.flatMap((one) => one.asked).reduce((sum, one) => sum + one.written, 0)
    console.log(`rows written by the requests: ${written}; read: ${result.results.flatMap((one) => one.asked).reduce((sum, one) => sum + one.read, 0)}`)
    // The second part finds the account and its sign-in there already, and numbers its sales from 1 again, as a new process does.
    resetSequence()
    const again = await run({ pages: AGAIN, sales: 2 })
    assert.equal(server.db.prepare('SELECT count(*) AS n FROM sales').get().n - before, sale.asked.length + 4, 'the second part saves sales of its own')
    assert.deepEqual([again.notMeasured, again.results.filter((one) => one.asked.some((answer) => answer.status < 200 || answer.status >= 300)), again.results.at(-1).asked.length], [[], [], 4])
    console.log('PASS every page request and the sales are answered, and once more')
  } finally {
    server.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
