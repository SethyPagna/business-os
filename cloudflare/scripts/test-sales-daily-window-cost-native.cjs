#!/usr/bin/env node
'use strict'
// The stored-days header reader (GET /api/sales/stats with sales_daily on) must cost what its WINDOW costs, not what the shop's history costs.
// One workerd world: the real recompute stores every past day; the stored reader is measured for 1, 7, 30, 90 and 365 days and for 2 dirty days (7 and 365), against today's path (switch off,
// the same requests). Then the history is made LONG cheaply: every stored totals row is copied again, dated before the first real day by more than the longest window, until the table holds at least HISTORY_MIN days (only
// sales_daily_totals grows: the readable rule's cost is its scan of that table, and the copied days lie outside every window, so no figure may move). The same requests are measured again.
//   - a stored answer reads at most today's path + 500 rows in every window, in the short and in the long history, and with ANALYZE;
//   - the rows of a window do not move with the history (<= 50 rows between the short and the long world), and the answers are identical;
//   - the stored statements plan as SEARCH on the totals table (no SCAN of sales_daily_totals or a sales_day_* table);
//   - MUTANT: the same statements with the window bound taken out of the readable rule read thousands of rows more in the long history, so this test goes red without the bound.
// Run (from cloudflare/, under the native lock): node scripts/test-sales-daily-window-cost-native.cjs
const assert = require('node:assert/strict')
const { bootWorld, explain } = require('./read-budget/world.cjs')
const { loadBudgets, getSwitches, prepareWorld, measureGet } = require('./read-budget/runner.cjs')

const HISTORY_MIN = 1500
const SLACK = 500
const DRIFT = 50
const dayBack = (today, n) => new Date(Date.parse(today + 'T00:00:00Z') - n * 86400e3).toISOString().slice(0, 10)
const url = (ctx, days) => `/api/sales/stats?startDate=${dayBack(ctx.today, days - 1)}&endDate=${ctx.today}&startTime=00:00&endTime=23:59`
const WINDOWS = [1, 7, 30, 90, 365]
const BOUND = /WHERE business_date BETWEEN \?\d+ AND \?\d+ AND state = 0/g
const rowsOf = async (world, stmt) => (await world.db.prepare(stmt.sql).bind(...stmt.values).all()).meta.rows_read
const problems = []
const expect = (ok, message) => { if (!ok) problems.push(message) }

async function measure(world, label, { analyze = false } = {}) {
  const out = {}
  for (const days of WINDOWS) {
    const stored = await measureGet(world, { url: url(world.ctx, days), switches: ['sales_daily'] }, { cold: true, statements: true })
    out[days] = { rows: stored.warm.rowsRead, calls: stored.warm.calls, json: stored.warm.json, statements: stored.statements }
  }
  for (const days of [7, 365]) {
    const ids = (await world.all("SELECT business_date AS d FROM sales_daily_totals WHERE business_date <> '' AND business_date < ? AND state = 0 ORDER BY business_date DESC LIMIT 2", world.ctx.today)).map((r) => r.d)
    assert.equal(ids.length, 2, 'two past days to dirty')
    await world.db.prepare('UPDATE sales_daily_totals SET state = 1 WHERE business_date IN (?, ?)').bind(...ids).run()
    try {
      const dirty = await measureGet(world, { url: url(world.ctx, days), switches: ['sales_daily'] }, { cold: true, statements: true })
      out[`dirty${days}`] = { rows: dirty.warm.rowsRead, calls: dirty.warm.calls, json: dirty.warm.json, statements: dirty.statements }
    } finally { await world.db.prepare('UPDATE sales_daily_totals SET state = 0 WHERE business_date IN (?, ?)').bind(...ids).run() }
  }
  console.log(`${label}${analyze ? ' (ANALYZE)' : ''}: ${Object.entries(out).map(([k, v]) => `${k}d ${v.rows}/${v.calls}`).join(' | ')}`)
  return out
}

;(async () => {
  const budgets = loadBudgets()
  const world = await bootWorld({ tier: 'free', switches: getSwitches(budgets) })
  try {
    await prepareWorld(world, { salesDays: true })
    const twin = {}
    for (const days of [...WINDOWS]) twin[days] = (await measureGet(world, { url: url(world.ctx, days) }, { cold: false })).warm
    console.log(`today's path: ${WINDOWS.map((d) => `${d}d ${twin[d].rowsRead}/${twin[d].calls}`).join(' | ')}`)

    const [{ n: shortDays }] = await world.all("SELECT COUNT(*) AS n FROM sales_daily_totals WHERE business_date <> ''")
    const short = await measure(world, `short history (${shortDays} stored days)`)

    const [{ lo, hi }] = await world.all("SELECT MIN(business_date) AS lo, MAX(business_date) AS hi FROM sales_daily_totals WHERE business_date <> ''")
    const span = Math.round((Date.parse(hi) - Date.parse(lo)) / 86400e3) + 1
    for (let shift = span + Math.max(...WINDOWS), have = shortDays; have < HISTORY_MIN; shift += span) {
      await world.db.prepare(`INSERT INTO sales_daily_totals(business_date, state, claim_gen, kernel_version, data_epoch, refusal, payload, source_rows, computed_at, fail_count, retry_after)
        SELECT date(business_date, '-' || ? || ' days'), state, claim_gen, kernel_version, data_epoch, refusal, payload, source_rows, computed_at, fail_count, retry_after FROM sales_daily_totals WHERE business_date BETWEEN ? AND ?`).bind(shift, lo, hi).run()
      have = (await world.all("SELECT COUNT(*) AS n FROM sales_daily_totals WHERE business_date <> ''"))[0].n
    }
    const [{ n: longDays }] = await world.all("SELECT COUNT(*) AS n FROM sales_daily_totals WHERE business_date <> ''")
    assert.ok(longDays >= HISTORY_MIN, `the long history holds ${longDays} stored days`)
    await world.restart()
    await world.login()
    const long = await measure(world, `long history (${longDays} stored days)`)

    const plans = []
    for (const stmt of long[7].statements.filter((s) => /sales_daily_totals/.test(s.sql))) plans.push({ stmt, plan: await explain(world, stmt) })
    expect(plans.length >= 2, `the 7-day stored request ran ${plans.length} statements on the totals table (the combined one and the second look)`)
    for (const { plan } of plans) {
      console.log('PLAN after:\n  ' + plan.join('\n  '))
      expect(!plan.some((line) => /\bSCAN (sales_daily_totals|sales_day_\w+)/.test(line)), `a stored statement scans a table: ${plan.filter((line) => /\bSCAN/.test(line)).join(' ; ')}`)
    }

    const twinOf = (key) => twin[String(key).replace('dirty', '')]
    for (const days of Object.keys(short)) {
      const t = twinOf(days)
      expect(JSON.stringify(short[days].json) === JSON.stringify(long[days].json), `the ${days} answer moved when the history grew`)
      expect(Math.abs(long[days].rows - short[days].rows) <= DRIFT, `${days}: rows ${short[days].rows} (short) -> ${long[days].rows} (long) move more than ${DRIFT} with the history`)
      expect(short[days].rows <= t.rowsRead + SLACK, `${days}: short history reads ${short[days].rows}, today's path ${t.rowsRead} + ${SLACK}`)
      expect(long[days].rows <= t.rowsRead + SLACK, `${days}: long history reads ${long[days].rows}, today's path ${t.rowsRead} + ${SLACK}`)
    }

    const total = async (res, drop) => {
      let sum = 0
      for (const s of res[7].statements.filter((x) => /sales_daily_totals/.test(x.sql))) {
        const sql = drop ? s.sql.replace(BOUND, 'WHERE state = 0') : s.sql
        if (drop) expect(sql !== s.sql, 'the mutant anchor (the bound in the readable rule) is in the statement')
        sum += await rowsOf(world, { sql, values: s.values })
      }
      return sum
    }
    const realLong = await total(long, false)
    const mutantLong = await total(long, true)
    for (const { stmt, plan } of plans.slice(0, 1)) console.log('PLAN before (bound dropped):\n  ' + (await explain(world, { sql: stmt.sql.replace(BOUND, 'WHERE state = 0'), values: stmt.values })).join('\n  '))
    console.log(`7d stored statements on the long history: ${realLong} rows with the bound, ${mutantLong} without`)
    expect(mutantLong - realLong > 4 * DRIFT, `MUTANT (bound dropped) is not red: ${mutantLong} vs ${realLong}`)

    await world.analyze()
    await world.restart()
    await world.login()
    const analyzed = await measure(world, `long history (${longDays} stored days)`, { analyze: true })
    for (const days of Object.keys(analyzed)) {
      const t = twinOf(days)
      expect(analyzed[days].rows <= t.rowsRead + SLACK, `ANALYZE ${days}: ${analyzed[days].rows} against today's path ${t.rowsRead} + ${SLACK}`)
    }
  } finally { await world.dispose() }
  if (problems.length) { for (const p of problems) console.error('RED ' + p); process.exitCode = 1 } else console.log('PASS the stored reader costs what its window costs, in a short and a long history')
})().catch((e) => { console.error(e && e.stack); process.exitCode = 1 })
