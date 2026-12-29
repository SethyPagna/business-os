// GET /api/returns with a search of several groups and searchMode=OR: the groups are one condition, so the date range and every other filter still hold for all of them.
// The real route over the real migrations.
// Run: node scripts/test-returns-or-search-scope-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createInvApp } = require('./harness/inv-app.cjs')

async function main() {
  const app = createInvApp({
    mount: { '/api/returns': 'routes/returns.ts' },
    seed(raw, seedStockFixture) {
      seedStockFixture(raw.db, () => {
        const insert = raw.db.prepare('INSERT INTO returns(id,return_number,reason,return_scope,created_at) VALUES(?,?,?,?,?)')
        insert.run(1, 'R-ALPHA-OLD', 'alphaword', 'customer', '2026-08-10 03:00:00')
        insert.run(2, 'R-ALPHA-NEW', 'alphaword', 'customer', '2026-09-10 03:00:00')
        insert.run(3, 'R-BRAVO-OLD', 'bravoword', 'customer', '2026-08-11 03:00:00')
        insert.run(4, 'R-BRAVO-NEW', 'bravoword', 'customer', '2026-09-11 03:00:00')
        insert.run(5, 'R-BOTH-NEW', 'alphaword bravoword', 'customer', '2026-09-12 03:00:00')
        insert.run(6, 'R-OTHER-NEW', 'nothing', 'customer', '2026-09-13 03:00:00')
      })
    },
  })
  const ids = async (query) => {
    const answer = await app.get(`/api/returns?${query}`)
    assert.equal(answer.status, 200, answer.text.slice(0, 300))
    return answer.json.map((row) => row.id).sort()
  }
  const range = 'startDate=2026-09-01&endDate=2026-09-30'
  const words = `search=${encodeURIComponent('alphaword, bravoword')}`
  assert.deepEqual(await ids(`${words}&searchMode=OR`), [1, 2, 3, 4, 5], 'without a range: both words')
  assert.deepEqual(await ids(`${words}&searchMode=OR&${range}`), [2, 4, 5], 'OR keeps the date range for every group')
  assert.deepEqual(await ids(`${words}&${range}`), [5], 'AND is unchanged')
  assert.deepEqual(await ids(`search=alphaword&searchMode=OR&${range}`), [2, 5], 'one group')
  console.log('PASS test-returns-or-search-scope-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
