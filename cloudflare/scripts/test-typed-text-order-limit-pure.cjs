// Read switch text_order_js, how long a list the Worker orders itself (planTier textOrderMaxRows): above it the matched rows are read and then the statement runs
// too, so a text reads twice. Paid holds more rows than any catalogue there is; Free keeps the small limit. Real route over 3,000 products.
//
//   1. Texts that match 0, 300, 2,400, 2,600 and all products: same bytes with the switch on and off, on both plans.
//   2. Paid: never a second read. Free: above 2,500 matching rows the statement runs, as before.
//   3. The size and the time of ordering 6,000 matched rows (printed, not judged).
//
// Rows read are counted by D1 only; this pins which statements run.
// Run: node scripts/test-typed-text-order-limit-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { createInvApp } = require('./harness/inv-app.cjs')

const TOTAL = 3000
const WORDS = [['nomatchword', 0], ['alphaword', 300], ['bravoword', 2400], ['charlieword', 2600], ['deltaword', TOTAL]]
const LEAN = /LIMIT @__maxRows/, STATEMENT = (sql) => /^\s*WITH\s+matched AS/.test(sql) && !LEAN.test(sql)

async function main() {
  const app = createInvApp({
    mount: { '/api/products': 'routes/products.ts' },
    seed(raw, seedStockFixture) {
      seedStockFixture(raw.db, () => {
        const insert = raw.db.prepare('INSERT INTO products(id,name,stock_quantity,selling_price_usd,is_active,created_at,updated_at) VALUES(?,?,1,2,1,?,?)')
        for (let id = 1; id <= TOTAL; id += 1) {
          const words = WORDS.filter(([, most]) => id <= most).map(([word]) => word).join(' ')
          const created = `2026-09-${String(1 + (id % 7)).padStart(2, '0')} 08:00:00`
          insert.run(id, `Item ${String(id).padStart(5, '0')} ${words}`, created, created)
        }
      })
    },
  })
  app.setSwitch('catalog_ranked_scope', 'on')
  const ask = async (switched, tier, word) => {
    app.setSwitch('text_order_js', switched); app.clearCaches()
    const mark = app.mark()
    const answer = await app.get(`/api/products/search?page=2&pageSize=20&query=${word}`, { ...app.env, PLAN_TIER: tier })
    return { answer, ran: app.since(mark) }
  }
  for (const tier of ['paid', 'free']) {
    for (const [word, matching] of WORDS) {
      const off = await ask('off', tier, word), on = await ask('on', tier, word)
      assert.equal(off.answer.status, 200, off.answer.text.slice(0, 200))
      assert.equal(off.answer.json.total, matching, `${word} matches ${matching}`)
      assert.equal(on.answer.text, off.answer.text, `${tier}: ${word}`)
      const lean = on.ran.filter((sql) => LEAN.test(sql)).length, statement = on.ran.filter(STATEMENT).length
      assert.equal(lean, 1, `${tier} ${word}: the matched rows are read once`)
      const over = tier === 'free' && matching > 2500
      assert.equal(statement, over ? 1 : 0, `${tier}: ${matching} matching rows ${over ? 'go to the statement' : 'never read twice'}`)
    }
    console.log(`ok  ${tier}: 0, 300, 2,400, 2,600 and ${TOTAL} matching rows, same bytes; ${tier === 'paid' ? 'never read twice' : 'above 2,500 the statement runs'}`)
  }

  const { orderTextFamilies } = app.load('lib/familyPagination.ts')
  const rows = Array.from({ length: 6000 }, (_, i) => ({ k: `rose hydrating serum number ${(i * 7919) % 6000}`, fn: `rose hydrating serum number ${(i * 7919) % 6000}`, c: '2026-09-01 08:00:00', r: i % 9, t: i % 3, pr: i % 50 === 0 ? 1 : 0 }))
  const size = Buffer.byteLength(JSON.stringify(rows))
  const times = []
  for (let run = 0; run < 15; run += 1) {
    const started = process.hrtime.bigint()
    assert.equal(orderTextFamilies(rows, 'match_tier ASC, family_promoted DESC, match_rank ASC, latest_created_at DESC, family_name ASC').length, 6000)
    times.push(Number(process.hrtime.bigint() - started) / 1e6)
  }
  times.sort((a, b) => a - b)
  console.log(`ok  6,000 matched rows: ${Math.round(size / 1024)} KB as JSON, ordered in ${times[7].toFixed(0)} ms (middle of 15 runs, this computer)`)
  console.log('PASS test-typed-text-order-limit-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
