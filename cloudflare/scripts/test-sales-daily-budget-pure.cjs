'use strict'
// Stored daily totals: both cron steps work ONE DAY AT A TIME, are resumable from a cursor, and stop BEFORE a CPU, wall-time or query budget taken from
// getPlanLimits(env) is passed. On Free (10 ms CPU, 50 queries per invocation) a step that read several days in one go could be killed for CPU after it had
// found a problem and before it acted on it; a visit that stops cleanly, or is killed, loses at most the day in hand.
//   B1 the budget numbers are the plan's, Free below Paid.   B2 the pure budget: CPU, wall, queries, first day always runs.
//   B3 recompute is one day per kernel read.   B4 a CPU / wall / query budget ends the recompute visit and the next visit continues.
//   B5 reconcile resumes: the cursor is written after every judged day, a killed visit continues at the next day, every day is judged exactly once per cycle.
//   B6 a MISMATCH is quarantined, and alerted, in the visit that detects it, before any further day is read.
// Run (from cloudflare/): node scripts/test-sales-daily-budget-pure.cjs
const assert = require('node:assert/strict')
const { createWorld } = require('./harness/sales-daily-world.cjs')

const w = createWorld()
const { T, cron, tiers } = w
let passed = 0
const check = async (name, run) => { await run(); passed += 1; console.log(`PASS ${name}`) }
const FREE = tiers.PLAN_LIMITS_BY_TIER.free, PAID = tiers.PLAN_LIMITS_BY_TIER.paid
const alerts = []
const alertDep = (over = {}) => w.dep({ alert: async (_env, days) => { alerts.push([...days]); return true }, ...over })

async function main() {
  await check('B1 every budget number comes from the plan limits, and Free is below Paid', () => {
    for (const key of ['salesDailyStepCpuBudgetMs', 'salesDailyStepWallBudgetMs']) {
      assert.ok(FREE[key] > 0 && FREE[key] < PAID[key], key)
    }
    assert.ok(FREE.salesDailyStepCpuBudgetMs < 10, 'a Free budget must sit below the 10 ms CPU limit')
    assert.ok(FREE.salesDailyKernelQueriesPerDay + FREE.salesDailyQueryReserve < FREE.d1QueriesPerInvocation, 'one day must fit the 50-query invocation')
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'lib', 'salesDailyCron.ts'), 'utf8')
    assert.ok(!/\b\d+\s*\*\s*1000\b/.test(src) && !/limit\s*=\s*\d/.test(src), 'no literal limit in the cron')
  })

  await check('B2 the pure budget: CPU estimate, wall clock and query count each stop a visit; the first day always runs', () => {
    let now = 0
    const limits = { ...FREE }
    const budget = new T.SalesDailyStepBudget(limits, () => now, 'recompute')
    assert.equal(budget.allowsAnotherDay(0, 2).ok, true)
    budget.spendDay(10)
    assert.equal(budget.allowsAnotherDay(10, 2).ok, true, 'a small second day fits')
    assert.deepEqual(budget.allowsAnotherDay(100000, 2), { ok: false, reason: 'cpu' })
    now = limits.salesDailyStepWallBudgetMs
    assert.deepEqual(budget.allowsAnotherDay(0, 2), { ok: false, reason: 'wall' })
    now = 0
    budget.spendQueries(limits.d1QueriesPerInvocation - limits.salesDailyQueryReserve - limits.salesDailyKernelQueriesPerDay - 2)
    assert.equal(budget.allowsAnotherDay(0, 2).ok, true)
    budget.spendQueries(1)
    assert.deepEqual(budget.allowsAnotherDay(0, 2), { ok: false, reason: 'queries' })
  })

  await check('B3 recompute reads ONE day per kernel call, newest first', async () => {
    const env = w.fresh(w.DAYS)
    const calls = []
    const run = await cron.runSalesDailyRecompute(env, w.dep({ kernel: w.kernelOf({ beforeRead: (days) => calls.push([...days]) }) }))
    assert.deepEqual(calls, ['2026-11-13', '2026-11-12', '2026-11-11', '2026-11-10', '2026-11-09', '2026-11-08'].map((d) => [d]))
    assert.deepEqual([run.claimed, run.committed, run.more], [6, 6, false])
  })

  await check('B4 a CPU budget ends a Free recompute visit after the day that used it; the next visits finish the rest, one budget each', async () => {
    const env = w.fresh(w.manyDays(10))
    w.setTier(env, 'free')
    const heavy = w.kernelOf({ sourceRows: 300 }) // 300 rows: over the 7 ms Free budget on its own (the CPU stop itself is shown on Paid in B8: Free's cap of 1 day ends its visit first)
    const first = await cron.runSalesDailyRecompute(env, w.dep({ kernel: heavy }))
    assert.deepEqual([first.claimed, first.committed, first.stopped, first.more], [1, 1, undefined, true], 'one heavy day, then the visit ends before a second')
    let visits = 1
    while ((await cron.runSalesDailyRecompute(env, w.dep({ kernel: heavy }))).claimed > 0 && visits < 30) visits += 1
    assert.equal(w.rows().filter((r) => r.state === 0).length, 10, 'every past day is eventually committed')
    assert.ok(visits >= 10, `heavy days take a visit each (${visits})`)
    // light days: the plan's day cap, not the CPU, ends the visit
    const env2 = w.fresh(w.manyDays(10))
    w.setTier(env2, 'free')
    const light = await cron.runSalesDailyRecompute(env2, w.dep())
    assert.deepEqual([light.claimed, light.stopped, light.more], [FREE.salesDailyRecomputeDaysPerRun, undefined, true])
    w.setTier(env2, null)
  })

  await check('B4b a wall-clock budget and a query budget each end a recompute visit too', async () => {
    const env = w.fresh(w.manyDays(8))
    let now = 0
    const slow = w.kernelOf({ beforeRead: () => { now += PAID.salesDailyStepWallBudgetMs } })
    const wall = await cron.runSalesDailyRecompute(env, w.dep({ kernel: slow, clock: () => now }))
    assert.deepEqual([wall.claimed, wall.stopped], [1, 'wall'])
    const env2 = w.fresh(w.manyDays(8))
    const chatty = w.kernelOf({ queries: PAID.d1QueriesPerInvocation - 10 }) // a day that costs nearly the whole invocation: no second day fits (Free's cap of 1 day ends its visit before the query budget could)
    const q = await cron.runSalesDailyRecompute(env2, w.dep({ kernel: chatty }))
    assert.deepEqual([q.claimed, q.stopped], [1, 'queries'])
  })

  // Production density is 19 sales and 46 lines = 65 source rows; 50 rows is a middle day (recompute fits twice on Free, reconcile once), 260 is 4 times production.
  const visitDays = (limits, step, rows, dirty, capped) => {
    const budget = new T.SalesDailyStepBudget(limits, () => 0, step)
    budget.spendQueries(step === 'recompute' ? 2 : 3)
    const cap = capped ? limits.salesDailyRecomputeDaysPerRun : Infinity
    let done = 0
    while (done < dirty && done < cap) {
      if (done > 0 && !budget.allowsAnotherDay(rows, step === 'recompute' ? 2 : 4).ok) break
      budget.spendQueries(step === 'recompute' ? 1 + limits.salesDailyKernelQueriesPerDay + 1 : 3 + limits.salesDailyKernelQueriesPerDay + 1)
      budget.spendDay(rows)
      done += 1
    }
    return done
  }
  const perVisit = (limits, step, rows, capped) => [1, 2, 3].map((dirty) => visitDays(limits, step, rows, dirty, capped))

  await check('B7 days a visit at 1, 2 and 3 dirty days: the row build charges the recompute, the build and the comparison charge the reconcile, on Free and on Paid', () => {
    assert.equal(FREE.salesDailyRecomputeDaysPerRun, 1, 'Free never fits two production-density days: 2 x (0.3 + 0.05 x 65) = 7.1 ms is over its 7 ms')
    for (const [rows, label] of [[65, 'production density'], [260, '4 times production']]) {
      assert.deepEqual(perVisit(FREE, 'recompute', rows, true), [1, 1, 1], `Free recompute at ${label}`)
      assert.deepEqual(perVisit(FREE, 'recompute', rows, false), [1, 1, 1], `Free recompute by budget alone at ${label}`)
      assert.deepEqual(perVisit(FREE, 'reconcile', rows, false), [1, 1, 1], `Free reconcile at ${label}`)
      assert.deepEqual(perVisit(PAID, 'recompute', rows, true), [1, 2, 3], `Paid recompute at ${label}`)
      assert.deepEqual(perVisit(PAID, 'reconcile', rows, false), [1, 2, 3], `Paid reconcile at ${label}`)
    }
    assert.deepEqual(perVisit(FREE, 'recompute', 50, false), [1, 2, 2], 'a 50-row day: the row build alone leaves room for two recompute days')
    assert.deepEqual(perVisit(FREE, 'reconcile', 50, false), [1, 1, 1], 'the same 50-row day: the comparison makes the reconcile take one')
    assert.deepEqual(perVisit(FREE, 'reconcile', 30, false), [1, 2, 2], 'a 30-row day fits twice in the reconcile')
  })

  await check('B8 the real cron applies the new terms: Free does one production-density day in each step, Paid stops at its CPU budget on very dense days', async () => {
    const env = w.fresh(w.manyDays(5))
    w.setTier(env, 'free')
    const dense = await cron.runSalesDailyRecompute(env, w.dep({ kernel: w.kernelOf({ sourceRows: 65 }) }))
    assert.deepEqual([dense.claimed, dense.committed], [1, 1], 'Free recompute at 65 rows')
    w.setTier(env, null)
    const reads = []
    const middle = async (rows, tier) => {
      const e = w.fresh(w.manyDays(6, '2026-10-01'))
      for (let i = 0; i < 6; i += 1) await cron.runSalesDailyRecompute(e, w.dep())
      w.setTier(e, tier)
      reads.length = 0
      await cron.runSalesDailyReconcile(e, alertDep({ kernel: w.kernelOf({ sourceRows: rows, beforeRead: (d) => reads.push(d[0]) }) }))
      w.setTier(e, null)
      return reads.length
    }
    assert.equal(await middle(50, 'free'), 1, 'Free reconcile judges one 50-row day a visit: build and comparison are charged')
    assert.equal(await middle(30, 'free'), 2, 'and two 30-row days')
    const tall = async (step) => {
      const e = w.fresh(w.manyDays(40))
      if (step === 'reconcile') for (let i = 0; i < 2; i += 1) await cron.runSalesDailyRecompute(e, w.dep())
      reads.length = 0
      const kernel = w.kernelOf({ sourceRows: 4000, beforeRead: (d) => reads.push(d[0]) })
      if (step === 'recompute') await cron.runSalesDailyRecompute(e, w.dep({ kernel }))
      else {
        reads.length = 0
        await cron.runSalesDailyReconcile(e, alertDep({ kernel }))
      }
      return reads.length
    }
    assert.equal(await tall('recompute'), 24, 'Paid recompute at 4000 rows: floor(5000 / (0.3 + 0.05 x 4000)) days')
    assert.equal(await tall('reconcile'), 15, 'Paid reconcile at 4000 rows: floor(5000 / (0.3 + 0.08 x 4000)) days')
  })

  await check('B9 the first day of a visit is always attempted, however dense: a day that alone passes the budget runs, then the visit stops', async () => {
    const env = w.fresh(w.manyDays(4))
    w.setTier(env, 'free')
    const huge = w.kernelOf({ sourceRows: 1_000_000 })
    const re = await cron.runSalesDailyRecompute(env, w.dep({ kernel: huge }))
    assert.deepEqual([re.claimed, re.committed, re.more], [1, 1, true])
    w.setTier(env, null)
    const e2 = w.fresh(w.manyDays(4, '2026-10-01'))
    for (let i = 0; i < 4; i += 1) await cron.runSalesDailyRecompute(e2, w.dep())
    w.setTier(e2, 'free')
    const seen = []
    const rc = await cron.runSalesDailyReconcile(e2, alertDep({ kernel: w.kernelOf({ sourceRows: 1_000_000, beforeRead: (d) => seen.push(d[0]) }) }))
    w.setTier(e2, null)
    assert.deepEqual([seen.length, rc.stopped, rc.incomplete], [1, 'cpu', true])
  })

  await check('B5 reconcile is resumable: a Free visit judges what its budget allows, the cursor says where it is, the next visit continues, no day is judged twice', async () => {
    const days = w.manyDays(20, '2026-09-01')
    const env = w.fresh(days)
    for (let i = 0; i < 8; i += 1) await cron.runSalesDailyRecompute(env, w.dep())
    w.setTier(env, 'free')
    const judged = []
    const heavy = w.kernelOf({ sourceRows: 300, beforeRead: (d) => judged.push(d[0]) })
    const slice = FREE.salesDailyReconcileOlderDaysPerRun, recent = FREE.salesDailyReconcileRecentDays
    const first = await cron.runSalesDailyReconcile(env, alertDep({ kernel: heavy }))
    assert.deepEqual([first.incomplete, first.stopped, judged.length], [true, 'cpu', 1], 'one day, then it stops and says it is unfinished')
    const cursor = JSON.parse(w.flag('sales_daily_reconcile_cursor'))
    assert.equal(cursor.cycle.olderLast, judged[0], 'the cursor names the last judged day')
    let guard = 0
    let last = first
    while (last.incomplete && guard++ < 40) last = await cron.runSalesDailyReconcile(env, alertDep({ kernel: heavy }))
    assert.equal(last.incomplete, undefined, 'the cycle finishes')
    assert.equal(new Set(judged).size, judged.length, 'no day judged twice in one cycle')
    assert.ok(judged.length >= slice, 'the older slice and the recent window were all judged')
    assert.equal(judged.length <= slice + recent, true)
    assert.deepEqual(JSON.parse(w.flag('sales_daily_reconcile_cursor')).cycle, null, 'a finished cycle leaves no cycle behind')
    w.setTier(env, null)
  })

  await check('B5b a visit KILLED mid-cycle (the kernel throws on the second day) loses only that day: the next visit starts at it, not at the beginning', async () => {
    const env = w.fresh(w.manyDays(6, '2026-10-01'))
    for (let i = 0; i < 3; i += 1) await cron.runSalesDailyRecompute(env, w.dep())
    const seen = []
    const dying = w.kernelOf({ beforeRead: (d) => { seen.push(d[0]); if (seen.length === 3) throw new Error('killed') } })
    await assert.rejects(cron.runSalesDailyReconcile(env, alertDep({ kernel: dying })), /killed/)
    assert.equal(seen.length, 3)
    const cursor = JSON.parse(w.flag('sales_daily_reconcile_cursor'))
    assert.equal(cursor.cycle.olderLast, seen[1], 'two days were judged and written down before the third was started')
    const resumed = []
    const result = await cron.runSalesDailyReconcile(env, alertDep({ kernel: w.kernelOf({ beforeRead: (d) => resumed.push(d[0]) }) }))
    assert.equal(resumed[0], seen[2], 'the next visit starts at the day that was in hand')
    assert.ok(!resumed.includes(seen[0]) && !resumed.includes(seen[1]))
    assert.equal(result.incomplete, undefined)
  })

  await check('B6 a MISMATCH is quarantined and alerted in the visit that finds it, BEFORE any further day is read (a later day that would be killed is never reached)', async () => {
    const env = w.fresh(w.manyDays(6, '2026-10-01'))
    for (let i = 0; i < 3; i += 1) await cron.runSalesDailyRecompute(env, w.dep())
    w.corruptStored('2026-10-02')
    alerts.length = 0
    const reads = []
    const kernel = w.kernelOf({ beforeRead: (d) => { reads.push(d[0]); if (d[0] > '2026-10-02') throw new Error('killed for CPU after the mismatch') } })
    const result = await cron.runSalesDailyReconcile(env, alertDep({ kernel }))
    assert.deepEqual(result.mismatched, ['2026-10-02'])
    assert.deepEqual(reads, ['2026-10-01', '2026-10-02'], 'nothing is read after the mismatch')
    assert.equal(w.flagsNow().quarantined, true)
    assert.deepEqual(alerts, [['2026-10-02']])
    assert.equal(w.stateOf('2026-10-02').state, 1)
  })

  console.log(`\n${passed} checks passed`)
}
main().catch((error) => { console.error(error); process.exit(1) })
