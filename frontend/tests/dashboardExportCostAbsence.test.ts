// R2 area review, finding 5 (13 Oct 2026): the Worker OMITS cost_usd / profit_usd for a caller
// without the cost grant and never sends 0 for "hidden". The Dashboard's own cards already leave
// the profit card out (aHasProfit); its exports wrote `|| 0` / priceCsv(undefined) instead, so a
// reader without the grant downloaded a "COGS 0.00 / Profit 0.00" file that reads as a period that
// broke even. The REAL export module runs here with only the browser sinks (xlsx download, zip
// download, report HTML) replaced by recorders.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const entry = new URL('../src/components/dashboard/dashboardExport.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

const stubs: Record<string, string> = {
  'xlsxExport': 'export const downloadXLSX = (name, rows) => { (globalThis.__cap.xlsx ??= {})[name] = rows }',
  'csv': 'export const buildCSV = (rows) => rows\nexport const downloadZipFilesAsync = async (name, files) => { globalThis.__cap.zip = { name, files } }',
  'exportReports': 'export const buildStandaloneReportHtml = (options) => { globalThis.__cap.report = options; return "" }',
  'exportPackage': 'export const buildReportManifestRows = (entries) => entries.map((entry) => ({ Section: "Manifest", Metric: entry.metric, Value: entry.value }))\nexport const buildReportPackageFiles = (options) => options.csvFiles',
}
const bundled = await build({
  entryPoints: [entry], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent',
  plugins: [{
    name: 'browser-sinks',
    setup(b) {
      b.onResolve({ filter: /utils\/(xlsxExport|csv|exportReports|exportPackage)(\.tsx?)?$/ }, (args) => ({ path: args.path.match(/(xlsxExport|csv|exportReports|exportPackage)/)![1], namespace: 'sink' }))
      b.onLoad({ filter: /.*/, namespace: 'sink' }, (args) => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})
type Cap = { xlsx?: Record<string, Array<Record<string, unknown>>>; zip?: { name: string; files: Array<{ name: string; content: Array<Record<string, unknown>> }> }; report?: { charts: Array<{ title: string }> } }
const cap = (): Cap => (globalThis as unknown as { __cap: Cap }).__cap
const mod = { exports: {} as Record<string, (ctx: unknown) => unknown> }
new Function('module', 'exports', 'require', bundled.outputFiles[0].text)(mod, mod.exports, require)
const api = mod.exports

const period = (extra: Record<string, number>) => [{ date: '2026-10-05', gross_sales_usd: 50, discount_usd: 0, tax_usd: 0, delivery_usd: 0, refund_usd: 0, revenue_usd: 42, count: 2, ...extra }]
const totalsFor = (extra: Record<string, number>) => ({ tx_count: 2, gross_sales_usd: 50, revenue_usd: 42, discount_usd: 0, store_discount_usd: 0, tax_usd: 0, delivery_usd: 0, avg_order_usd: 21, ...extra })
const context = (costKeys: Record<string, number>) => {
  const rows = period(costKeys)
  return {
    activeChart: 'revenue', exportStamp: 'T', periodShort: '1d', rangeLabel: '2026-10-05', lowStockCount: 0, outOfStockCount: 0,
    lowStock: {}, collectedExampleText: '', collectedFormulaText: '', revenueExampleText: '', revenueFormulaText: '',
    grossSalesLabel: 'Gross', netRevenueLabel: 'Net', refundsLabel: 'Refunds', profitLabel: 'Profit', periodKpis: [], topList: [], topMode: 'revenue',
    fmtUSD: (value: unknown) => `$${(Number(value) || 0).toFixed(2)}`, translateOr: (_key: string, fallback: string) => fallback,
    chartData: rows, revenueLines: [] as Array<{ key: string }>,
    analytics: { totals: totalsFor(costKeys), periodData: rows, periodReturns: {}, periodSupplierReturns: {}, byPayment: [], byBranch: [], topProducts: [], topProductsQty: [], topCustomers: [] },
    summary: { product_count: 1, in_stock_count: 1, stock_value_usd: 10, low_stock: [], out_of_stock: [], recent_sales: [] },
  }
}
const costReader = context({ cost_usd: 12, profit_usd: 28 })
const plainReader = context({})
const run = async (name: string, ctx: unknown): Promise<Cap> => {
  ;(globalThis as unknown as { __cap: Cap }).__cap = {}
  await (api[name](ctx) as unknown)
  return cap()
}
const mentionsCost = (value: unknown) => /COGS|Profit|cost_usd|profit_usd/i.test(JSON.stringify(value))

let passed = 0
async function test(name: string, check: () => void | Promise<void>) { await check(); passed += 1; console.log(`PASS ${name}`) }

await test('control: a cost reader exports COGS and profit in every file', async () => {
  const kpi = (await run('exportDashboardKpis', costReader)).xlsx!['dashboard-kpi-T.xlsx']
  assert.ok(kpi.some((row) => row.Metric === 'COGS (USD)') && kpi.some((row) => row.Metric === 'Est. Profit (USD)'))
  const stats = (await run('exportDashboardStats', costReader)).xlsx!['dashboard-stats-T.xlsx']
  assert.ok(stats.some((row) => row.Metric === 'Estimated profit'))
  const chart = (await run('exportDashboardSalesChart', costReader)).xlsx!['dashboard-sales-T.xlsx']
  assert.deepEqual([chart[0].COGS_USD, chart[0].Profit_USD], [12, 28])
  const pkg = await run('exportDashboardPackage', costReader)
  assert.ok(pkg.report!.charts.some((entry) => entry.title === 'Revenue vs COGS vs Profit'))
  assert.ok(pkg.zip!.files.find((file) => file.name === 'dashboard-sales-T.csv')!.content.every((row) => 'COGS_USD' in row && 'Profit_USD' in row))
})

await test('the losses are in every file under their own names, with broken goods from returns and what had no cost', async () => {
  const { chartRowsWithLosses } = await import('../src/utils/lossView.ts')
  const reader = context({ cost_usd: 12, profit_usd: 28, removal_loss_usd: 5, removal_loss_broken_usd: 3, removal_loss_lost_usd: 2, removal_loss_unsorted_usd: 0, removal_loss_returned_usd: 4, removal_loss_unvalued_qty: 3, removal_loss_unvalued_rows: 1, removal_loss_returned_unvalued_rows: 2, revenue_after_losses_usd: 37, profit_after_losses_usd: 23 })
  for (const name of ['exportDashboardKpis', 'exportDashboardFull']) {
    const rows = Object.values((await run(name, reader)).xlsx!)[0], value = (metric: string) => rows.find((row) => row.Metric === metric)?.Value
    assert.deepEqual([value('Broken (USD)'), value('Lost (USD)'), value('Losses, stock removed (USD)'), value('Broken goods from returns, already in profit (USD)'), value('Revenue incl. losses (USD)'), value('Profit incl. losses (USD)')].map(Number), [3, 2, 5, 4, 37, 23], name)
    assert.deepEqual([value('Losses without a cost (pcs)'), value('Broken goods from returns without a recorded cost (rows)')], [3, 2], name)
  }
  // The rows as the page makes them: sales by day, joined with the losses by day; the 6th had nothing but goods brought back broken.
  const day = (period: string, returned: number, usd: number) => ({ period, removal_loss_usd: usd, removal_loss_broken_usd: usd, removal_loss_lost_usd: 0, removal_loss_unsorted_usd: 0, removal_loss_returned_usd: returned })
  const rows = chartRowsWithLosses(period({ cost_usd: 12, profit_usd: 28 }).map((row) => ({ ...row, period: row.date })), [day('2026-10-05', 4, 5), day('2026-10-06', 2.5, 0)], false)
  const chart = (await run('exportDashboardSalesChart', { ...reader, chartData: rows, analytics: { ...reader.analytics, periodData: rows } })).xlsx!['dashboard-sales-T.xlsx']
  assert.deepEqual(chart.map((row) => Number(row.Broken_From_Returns_In_Profit_USD)), [4, 2.5])
  assert.deepEqual([chart[0].Losses_USD, chart[0].Broken_From_Returns_In_Profit_USD, chart[0].Profit_Incl_Losses_USD].map(Number), [5, 4, 23])
})

await test('the exported revenue graph says it holds the losses only when it draws them', async () => {
  const subtitle = async (revenueLines: Array<{ key: string }>) => ((await run('exportDashboardPackage', { ...costReader, revenueLines })).report!.charts as Array<{ title: string; subtitle?: string }>).find((chart) => chart.title === 'Revenue flow over time')!.subtitle
  assert.equal(await subtitle([{ key: 'revenue_usd' }, { key: 'removal_loss_usd' }]), 'Gross sales, refunds, net revenue, and losses (stock removed)')
  assert.equal(await subtitle([{ key: 'revenue_usd' }]), 'Gross sales, refunds, and net revenue')
})

await test('a reader without the cost grant gets no COGS or profit row, column or chart in any export', async () => {
  for (const name of ['exportDashboardKpis', 'exportDashboardStats', 'exportDashboardFull', 'exportDashboardSalesChart']) {
    const files = (await run(name, plainReader)).xlsx!
    assert.equal(Object.keys(files).length, 1, name)
    assert.equal(mentionsCost(Object.values(files)[0]), false, `${name} must not mention COGS or profit`)
  }
  const kpi = (await run('exportDashboardKpis', plainReader)).xlsx!['dashboard-kpi-T.xlsx']
  assert.ok(kpi.some((row) => row.Metric === 'Revenue (USD)'), 'the money a reader may see is still exported')
  const pkg = await run('exportDashboardPackage', plainReader)
  assert.equal(pkg.report!.charts.some((entry) => entry.title === 'Revenue vs COGS vs Profit'), false)
  for (const file of pkg.zip!.files) assert.equal(mentionsCost(file.content), false, `${file.name} must not mention COGS or profit`)
})

await test('presence decides, not value: a cost reader with a genuinely zero window still exports 0', async () => {
  const kpi = (await run('exportDashboardKpis', context({ cost_usd: 0, profit_usd: 0 }))).xlsx!['dashboard-kpi-T.xlsx']
  assert.equal(kpi.find((row) => row.Metric === 'COGS (USD)')?.Value, '0.00')
})

await test('the stock value is cost-derived too: the Worker omits it without the cost grant, so the KPI file leaves the row out instead of writing 0.00', async () => {
  const withStock = (await run('exportDashboardKpis', costReader)).xlsx!['dashboard-kpi-T.xlsx']
  assert.equal(withStock.find((row) => row.Metric === 'Stock Value (USD)')?.Value, '10.00', 'control: a reader whose summary carries stock_value_usd gets the row')
  const { stock_value_usd: _omitted, ...summaryWithoutCost } = (plainReader as { summary: Record<string, unknown> }).summary
  const without = (await run('exportDashboardKpis', { ...plainReader, summary: summaryWithoutCost })).xlsx!['dashboard-kpi-T.xlsx']
  assert.equal(without.some((row) => row.Metric === 'Stock Value (USD)'), false)
  assert.ok(without.some((row) => row.Metric === 'Products'), 'the rest of the summary is still exported')
})

console.log(`${passed} dashboard export cost-absence tests passed`)
