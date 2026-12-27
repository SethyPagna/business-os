'use strict'
// A return whose sale was cancelled is in no total of returns, neither the money nor the count, on any page; the lists keep it and mark it. Bringing the sale back
// brings the return back into the totals. Whole Worker, full schema (harness/exact-shop.cjs): two real sales, a real return on each, and a real cancel.
// Run: node scripts/test-cancelled-sale-refund-totals-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { createExactShop, SHOP, assert } = require('./harness/exact-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const SERUM = 101 // 12.50 each
const BALM = 102 // 4.75 each
const src = path.join(__dirname, '..', 'src')

function telegramLib() {
  const built = buildSync({ entryPoints: [path.join(src, 'lib', 'telegram.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022', external: ['cloudflare:*', 'node:*'], logLevel: 'error' })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', built.outputFiles[0].text)(module, module.exports, require)
  return module.exports
}

;(async () => {
  const shop = await createExactShop()
  const { world } = shop
  const telegram = telegramLib()
  const ok = (answer, what) => { assert.ok(answer.status < 300, `${what}: ${answer.status} ${answer.text.slice(0, 300)}`); return answer.json }
  const get = async (url) => ok(await shop.call('GET', url), url)
  // Every total of returns goes by the day of the return: one fixed day, so the test does not depend on the clock.
  const DAY = '2026-12-10'
  const range = `startDate=${DAY}&endDate=${DAY}`

  const sellAndReturnOne = async (product, usd) => {
    ok(await shop.sell({ items: [{ product, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: usd * 2 }] }), 'sell')
    const id = world.row('SELECT MAX(id) AS id FROM sales').id
    ok(await shop.returnItems(id, [{ item: shop.saleItems(id)[0].id, quantity: 1 }]), 'return one')
    world.exec(`UPDATE returns SET created_at='${DAY} 05:00:00' WHERE sale_id=${id}`)
    return id
  }

  /** Every total of returns the pages and the day report show, as [count, dollars]. */
  const totals = async () => {
    world.fresh() // a fresh Worker: no cached answer
    const startup = await get(`/api/dashboard/startup?${range}`)
    const overview = await get(`/api/reports/overview?${range}`)
    const report = await get(`/api/returns/report?${range}`)
    const strip = await get(`/api/sales/stats-strip?${range}`)
    const file = await get(`/api/reports/business-summary/returns?${range}&intent=export&order=desc&pageSize=500`)
    const day = await telegram.shiftOverviewFigures(world.live().env, { business_date: DAY, branch_id: SHOP }, 'Other', { ...ALL_OFF, returns: true })
    const sum = (rows) => [rows.reduce((n, row) => n + row.count, 0), Math.round(rows.reduce((n, row) => n + row.refund_usd, 0) * 100) / 100]
    return {
      dashboardTile: [startup.summary.today_return_count, startup.summary.today_return_usd],
      dashboardReturns: periodReturns(startup.analytics),
      reportsOverview: [overview.returns.totals.count, overview.returns.totals.refund_usd],
      reportsOverviewReasons: sum(overview.returns.by_reason),
      returnsPage: [report.totals.count, report.totals.refund_usd],
      returnsDays: sum(report.days), returnsReasons: sum(report.by_reason), returnsTypes: sum(report.by_type),
      salesStrip: [strip.returns.count, strip.returns.refund_usd],
      reportFile: [file.totals.count, file.totals.refund_usd],
      dayReport: [day.returns.count, day.returns.refundUsd],
      dayReportSection: [day.sections.returns.count, day.sections.returns.usd],
    }
  }
  const ALL_OFF = { sales: false, cashiers: false, products: false, returns: false, expenses: false, compare: false }
  const periodReturns = (analytics) => {
    const found = Object.values(analytics).find((value) => value && typeof value === 'object' && 'items_returned' in value)
    assert.ok(found, `the Dashboard answer has the returns of the period: ${Object.keys(analytics)}`)
    return [found.return_count, found.refund_usd]
  }
  const all = async (count, usd, when) => {
    for (const [place, figure] of Object.entries(await totals())) assert.deepEqual(figure, [count, usd], `${place}, ${when}`)
  }

  await world.run(async () => {
    await sellAndReturnOne(SERUM, 12.5)
    const second = await sellAndReturnOne(BALM, 4.75)
    await all(2, 17.25, 'both sales stand')
    pass('two standing sales: all twelve totals count both returns')

    ok(await shop.cancel(second), 'cancel the second sale')
    await all(1, 12.5, 'the second sale is cancelled')
    pass('a cancelled sale takes its return out of all twelve totals, money and count')

    const marks = (rows) => rows.map((row) => [row.refund_usd ?? row.total_refund_usd, Number(row.sale_cancelled)]).sort((a, b) => a[0] - b[0])
    const listed = [[4.75, 1], [12.5, 0]]
    const list = await get('/api/returns')
    assert.deepEqual(marks(list.rows ?? list.returns ?? list), listed, 'Returns page')
    assert.deepEqual(marks((await get(`/api/reports/business-summary/returns?${range}`)).rows), listed, 'Reports, each return')
    assert.deepEqual(marks((await get(`/api/reports/business-summary/returns?${range}&intent=export&order=desc&pageSize=500`)).rows), listed, 'Reports file')
    const statement = `/api/returns/export?${range}`
    const before = await get(statement)
    assert.deepEqual(marks(before.rows), listed, 'Returns statement')
    pass('the return stays in the four lists, marked')

    ok(await shop.bringBack(second), 'bring the sale back')
    await all(2, 17.25, 'the sale is brought back')
    assert.notEqual((await get(statement)).snapshotToken, before.snapshotToken, 'a statement that is half read notices the change')
    pass('bringing the sale back brings the return back into every total, and a half-read statement starts again')
  })

  // One definition: no file spells the rule itself, and no total of refunds is without it.
  const files = ['routes/compat.ts', 'routes/reports.ts', 'routes/returns.ts', 'routes/sales.ts', 'lib/telegram.ts']
  for (const file of files) {
    const text = fs.readFileSync(path.join(src, file), 'utf8')
    assert.match(text, /NOT \$\{returnSaleCancelledSql\('(returns|r)'\)\}/, `${file} uses the shared rule`)
  }
  pass(`the rule comes from lib/salesAnalytics.ts in all ${files.length} files`)

  world.dispose()
  console.log(`${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
