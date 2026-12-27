// The Dashboard's first load on a real local Worker with the read switches of the live shop: every kind of opening asks the database at most 45 times (the Free plan allows 50 per request).
//
// `calls` are the questions the plan counts (one db.batch() is one), `statements` every statement inside them. The table is printed so that a dearer opening is seen before it reaches the limit.
//
// Run: node scripts/test-dashboard-first-load-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { bootWorld } = require('./read-budget/world.cjs')

const MOST_CALLS = 45
const LIVE = { report_atomic: 'on', report_atomic_long: 'on', ic_simple: 'on', ic_wired: 'on', ic_lot_counts: 'on', catalog_ranked_scope: 'on', products_typed_order_js: 'on' }
function viewsOn(anchorDate) {
  const day = (offset) => new Date(Date.parse(`${anchorDate}T00:00:00Z`) + offset * 86400e3).toISOString().slice(0, 10)
  const span = (from, rest = '') => `startDate=${day(from)}&endDate=${day(0)}&granularity=day${rest}`
  return { today: span(0), 'today, one branch': span(0, '&branchId=1'), 'today, 08:00 to 17:59': span(0, '&startTime=08:00&endTime=17:59'), '7 days': span(-6), '7 days, one branch': span(-6, '&branchId=1'), '30 days': span(-29), 'all time': 'allTime=1' }
}

async function main() {
  const world = await bootWorld({ tier: 'paid', switches: LIVE })
  const table = []
  try {
    for (const [view, query] of Object.entries(viewsOn(world.ctx.anchorDate))) {
      await world.restart()
      const answer = await world.send('GET', `/api/dashboard/startup?${query}`, undefined, { miss: true, deadlineMs: 300000 })
      const top = Object.entries((await world.last()).stmts.reduce((sum, one) => { const head = one.raw.replace(/\s+/g, ' ').trim().slice(0, 60); sum[head] = (sum[head] ?? 0) + one.rr; return sum }, {})).sort((a, b) => b[1] - a[1])[0]
      table.push({ view, status: answer.status, calls: answer.calls, statements: answer.statements, rows: answer.rr, dearest: `${top?.[1]} ${top?.[0]}` })
    }
  } finally { await world.dispose() }
  console.table(table)
  for (const row of table) { assert.equal(row.status, 200, row.view); assert.ok(row.calls <= MOST_CALLS, `${row.view}: ${row.calls} questions`) }
  console.log('PASS test-dashboard-first-load-native')
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
