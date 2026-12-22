'use strict'
// The cron's counts are true (F29 stored totals, slice 4). A db.batch() is ONE D1 query against Free's 50, so a recompute day costs its claim, its kernel reads and ONE commit call:
//   C1 a Free recompute visit makes 2 + 2 x days D1 calls on the fake kernel (flags, pending, then a claim and one commit batch per day) whatever the commit holds (11 statements);
//   C2 with the kernel's measured 15 calls a day, Free's budget allows exactly its cap of 2 days per visit (and Free's cap is not 3: a third day never fits), at 1, 2 and 3 dirty days;
//   C3 a commit batch that THROWS once is isolated like any failed day: back to dirty, counted, in backoff, claim released, the loop goes on, the next visit commits it;
//   C4 a commit batch that ALWAYS throws for one day never jams the others, and its backoff doubles;
//   C5 a day stored with a commit-level refusal (payload over the size) is judged the same by the reconcile: no quarantine, no alert, however many visits; a day whose refusal no longer applies is a mismatch.
// Run (from cloudflare/): node scripts/test-sales-daily-visit-calls-pure.cjs
const assert = require('node:assert/strict')
const { createWorld } = require('./harness/sales-daily-world.cjs')

const w = createWorld()
const { T, cron, tiers } = w
const FREE = tiers.PLAN_LIMITS_BY_TIER.free, PAID = tiers.PLAN_LIMITS_BY_TIER.paid
let passed = 0
const check = async (name, run) => { await run(); passed += 1; console.log(`PASS ${name}`) }
const isCommit = (items) => /SET state = 0, kernel_version/.test(items[0].sql)

async function main() {
  await check('C1 a Free recompute visit makes 2 + 2 x days D1 calls however many statements the commit holds', async () => {
    const env = w.fresh(w.manyDays(5))
    w.setTier(env, 'free')
    let batches = 0, statements = 0
    w.hooks.batch = (items) => { if (isCommit(items)) { batches += 1; statements = items.length } }
    w.calls.d1 = 0
    const visit = await cron.runSalesDailyRecompute(env, w.dep())
    w.hooks.batch = null; w.setTier(env, null)
    assert.equal(visit.claimed, FREE.salesDailyRecomputeDaysPerRun)
    assert.equal(w.calls.d1, 2 + 2 * visit.claimed)
    assert.deepEqual([batches, statements], [visit.claimed, 11], 'one commit batch per day, eleven statements each')
  })

  await check('C2 at the measured 15 kernel calls a day the 50 calls allow 2 days; Free takes its CPU-bound cap of 1 a visit, at 1, 2 and 3 dirty days; a third day would not fit the calls', async () => {
    assert.equal(FREE.salesDailyKernelQueriesPerDay, 15)
    assert.equal(FREE.salesDailyRecomputeDaysPerRun, 1)
    const budget = new T.SalesDailyStepBudget({ ...FREE }, () => 0, 'recompute')
    budget.spendQueries(2)
    const day = () => { budget.spendQueries(1 + FREE.salesDailyKernelQueriesPerDay + 1); budget.spendDay(0) }
    assert.equal(budget.allowsAnotherDay(0, 2).ok, true, 'the first day')
    day()
    assert.equal(budget.allowsAnotherDay(0, 2).ok, true, 'the second day fits the 50 calls less the reserve')
    day()
    assert.deepEqual(budget.allowsAnotherDay(0, 2), { ok: false, reason: 'queries' }, 'a third day does not')
    for (const dirty of [1, 2, 3]) {
      const env = w.fresh(w.manyDays(dirty))
      w.setTier(env, 'free')
      w.calls.d1 = 0
      const visit = await cron.runSalesDailyRecompute(env, w.dep())
      w.setTier(env, null)
      assert.deepEqual([visit.claimed, visit.committed], [Math.min(dirty, FREE.salesDailyRecomputeDaysPerRun), Math.min(dirty, FREE.salesDailyRecomputeDaysPerRun)], `${dirty} dirty day(s)`)
      assert.ok(w.calls.d1 + visit.claimed * FREE.salesDailyKernelQueriesPerDay + 1 <= FREE.d1QueriesPerInvocation, `${dirty} dirty: ${w.calls.d1} calls here plus the kernel's 15 a day and a switch read fit 50`)
    }
  })

  await check('C3 a commit batch that throws once is isolated: dirty, counted, backoff, claim released, the other days commit, the next visit stores it', async () => {
    const env = w.fresh(w.manyDays(4))
    let thrown = 0
    w.hooks.batch = (items) => { if (isCommit(items) && thrown === 0) { thrown += 1; throw new Error('D1 refused the batch') } }
    const visit = await cron.runSalesDailyRecompute(env, w.dep())
    w.hooks.batch = null
    assert.deepEqual([visit.claimed, visit.committed, visit.failed], [4, 3, ['2026-09-04']])
    const row = w.stateOf('2026-09-04')
    assert.deepEqual([row.state, row.fail_count], [1, 1])
    assert.ok(row.retry_after, 'a backoff is set')
    assert.deepEqual(w.rows().filter((r) => r.state === 2).map((r) => r.business_date), [], 'no day is left claimed')
    assert.equal(w.rows().filter((r) => r.state === 0).length >= 3, true)
    const later = await cron.runSalesDailyRecompute(env, w.dep({ nowMs: w.NOW + 2 * 3600_000 }))
    assert.deepEqual([later.claimed, later.committed], [1, 1])
    assert.equal(w.stateOf('2026-09-04').state, 0)
  })

  await check('C4 a commit batch that always throws for one day never jams the later days, and its backoff doubles', async () => {
    const env = w.fresh(w.manyDays(4))
    w.hooks.batch = (items) => { if (isCommit(items) && items[0].params.day === '2026-09-04') throw new Error('deterministic') }
    const first = await cron.runSalesDailyRecompute(env, w.dep())
    assert.deepEqual([first.claimed, first.committed, first.failed], [4, 3, ['2026-09-04']])
    assert.deepEqual(['2026-09-03', '2026-09-02', '2026-09-01'].map((d) => w.stateOf(d).state), [0, 0, 0], 'the days after it were committed in the same visit')
    const a = w.stateOf('2026-09-04')
    const second = await cron.runSalesDailyRecompute(env, w.dep({ nowMs: w.NOW + 2 * 3600_000 }))
    w.hooks.batch = null
    assert.deepEqual([second.claimed, second.committed, second.failed], [1, 0, ['2026-09-04']])
    const b = w.stateOf('2026-09-04')
    assert.deepEqual([a.fail_count, b.fail_count, b.state], [1, 2, 1])
    const wait = (row, at) => Date.parse(row.retry_after) - at
    assert.ok(wait(b, w.NOW + 2 * 3600_000) >= 2 * wait(a, w.NOW) - 1000, 'the second backoff is the double of the first')
  })

  const big = (day) => ({ payload: { v: 1, branches: { 1: { bucket: { money: { revenue: '1' }, counts: { tx: 1 } }, pr: Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`id:${i + 1}`, { id: i + 1, n0: [1, 'x'.repeat(2000)], nl: [2, 'y'.repeat(2000)], u: 1, m: 0, sc: 1, q: '1', ls: '1', c: '0' }])) } } }, sourceRows: 1, refusal: null, day })
  await check('C5 a stored payload_too_large day is the SAME again for the reconcile (no quarantine, no alert, any number of visits); a refusal that no longer applies is a mismatch', async () => {
    const env = w.fresh(w.manyDays(3, '2026-10-01'))
    const alerts = []
    const dep = (over = {}) => w.dep({ alert: async (_e, days, kind) => { alerts.push([kind, [...days]]); return true }, ...over })
    const bigKernel = w.kernelOf({ result: (d) => big(d) })
    assert.ok(Buffer.byteLength(T.encodeSalesDailyPayload(big('2026-10-01').payload)) > PAID.salesDailyMaxPayloadBytes, 'the fixture payload is over the Paid size')
    for (let i = 0; i < 3; i += 1) await cron.runSalesDailyRecompute(env, dep({ kernel: bigKernel }))
    assert.deepEqual(w.rows().filter((r) => r.business_date < '2026-11-14').map((r) => [r.state, r.refusal]), [[0, T.SALES_DAILY_PAYLOAD_TOO_LARGE], [0, T.SALES_DAILY_PAYLOAD_TOO_LARGE], [0, T.SALES_DAILY_PAYLOAD_TOO_LARGE]])
    let judged = 0
    for (let i = 0; i < 4; i += 1) {
      const result = await cron.runSalesDailyReconcile(env, dep({ kernel: bigKernel }))
      assert.deepEqual(result.mismatched, [], `visit ${i}`)
      judged += result.matched
    }
    assert.ok(judged >= 3, `the refused days were judged ${judged} times`)
    assert.deepEqual([alerts.length, w.flagsNow().quarantined], [0, false])
    const fixed = await cron.runSalesDailyReconcile(env, dep({ kernel: w.kernelOf() }))
    assert.equal(fixed.mismatched.length >= 1, true, 'the stored refusal no longer applies to the recomputed day: a mismatch')
    assert.deepEqual([alerts.length, w.flagsNow().quarantined], [1, true])
  })

  console.log(`\n${passed} checks passed`)
}
main().catch((error) => { console.error(error); process.exit(1) })
