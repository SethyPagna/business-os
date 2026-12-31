'use strict'
// GET /api/sales?afterId=: the walk the whole-range export reads by. Real Worker, every migration.
const assert = require('node:assert/strict')
const H = require('./harness/al_money_native.cjs')

async function main() {
  const h = await H.startWorker()
  try {
    // The later a sale's id here, the earlier its time: an order by date would not be an order by id.
    for (const [id, day, status] of [[11, '09', 'completed'], [12, '08', 'cancelled'], [13, '07', 'completed'], [14, '06', 'completed'], [15, '05', 'completed']]) {
      await h.db.prepare('INSERT INTO sales(id,receipt_number,sale_status,total_usd,created_at) VALUES(?,?,?,1,?)')
        .bind(id, `AF-${id}`, status, `2026-12-${day} 03:00:00`).run()
    }
    const ids = async (query) => {
      const res = await h.call('GET', `/api/sales?${query}`, undefined, query)
      assert.equal(res.status, 200, JSON.stringify(res.body))
      return res.body.map((row) => row.id)
    }
    const filters = 'startDate=2026-12-06&endDate=2026-12-09&status=completed'
    assert.deepEqual(await ids(`${filters}&limit=2`), [11, 13], 'the page itself is unchanged: newest first')
    assert.deepEqual(await ids(`${filters}&limit=2&afterId=0`), [11, 13])
    assert.deepEqual(await ids(`${filters}&limit=2&afterId=13&sortBy=total&page=1`), [14], 'the next step starts after the last id, filters kept')
    assert.deepEqual(await ids(`search=AF&limit=10&afterId=12`), [13, 14, 15], 'a search walks by id too')
    console.log('test-sales-list-after-id-native: ok')
  } finally { await h.mf.dispose() }
}
main().catch((error) => { console.error(error); process.exit(1) })
