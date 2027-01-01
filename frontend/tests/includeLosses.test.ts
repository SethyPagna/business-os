// Owner, 27 Dec 2026: one switch, "Include losses", for the Dashboard, Reports and Sales. Off: revenue and profit as sold. On: the same with the stock losses
// taken off, under their own names. Broken, Lost and their sum stand on their own either way, and only for a person who may see cost.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const src = new URL('../src/', import.meta.url)
const packs = Object.fromEntries(['en', 'km'].map((language) => [language, JSON.parse(readFileSync(new URL(`lang/${language}.json`, src), 'utf8')) as Record<string, string>]))
const tr = (language: string) => (key: string, fallback: string) => packs[language][key] ?? fallback
const read = (file: string) => readFileSync(new URL(file, src), 'utf8').replace(/\r\n/g, '\n')

const stored = new Map<string, string>()
let blocked = false
const target = new EventTarget()
const guard = <T,>(value: T): T => { if (blocked) throw new Error('storage is blocked'); return value }
Object.assign(globalThis, { window: Object.assign(target, { localStorage: { getItem: (key: string) => guard(stored.get(key) ?? null), setItem: (key: string, value: string) => { guard(null); stored.set(key, value) } } }) })

async function load() {
  const out = await build({
    stdin: { contents: "export * from './utils/lossView.ts'\nexport { default as Switch } from './components/shared/IncludeLossesSwitch.tsx'\nexport { buildIncomeStatement, normalizeTotals, sumTotals } from './components/sales/reports/reportModel.ts'\nexport { shiftFigureRows } from './components/shifts/shiftReportModel.ts'\nexport { chartPeriods } from './components/dashboard/chartPeriods.ts'",resolveDir: src.pathname.replace(/^\/([A-Za-z]:)/, '$1'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom'], logLevel: 'silent', define: { 'import.meta.env': '{}' },
  })
  const file = new URL(`./.include-losses-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`, import.meta.url)
  const { writeFileSync, unlinkSync } = await import('node:fs')
  writeFileSync(file, out.outputFiles[0].text)
  try { return await import(file.href) } finally { unlinkSync(file) }
}
const lib = await load()

// 1. The choice: off at first, kept on the device, followed in another tab, and held for the page when storage is blocked.
assert.equal(lib.readIncludeLosses(), false)
const markup = (language: string) => renderToStaticMarkup(createElement(lib.Switch, { tr: tr(language) }))
assert.match(markup('en'), /role="switch" aria-checked="false".*Include losses/)
lib.writeIncludeLosses(true)
assert.deepEqual([lib.readIncludeLosses(), stored.get('bos:ui:include-losses')], [true, '1'])
assert.equal((await load()).readIncludeLosses(), true, 'the next visit on this device starts with it')
assert.ok(markup('km').includes(packs.km.include_losses))
stored.set('bos:ui:include-losses', '0')
assert.equal(lib.readIncludeLosses(), false, 'another tab changed it while no page here listened')
lib.writeIncludeLosses(true)
blocked = true
lib.writeIncludeLosses(false)
assert.equal(lib.readIncludeLosses(), false, 'blocked storage: the choice holds for this page')
assert.equal((await load()).readIncludeLosses(), false)
blocked = false

// 2. The graph: every period that has a loss is there, a quiet one keeps its figures, and the switch only takes the loss of its own period off.
const sold = [
  { period: '2026-12-01', revenue_usd: 100, profit_usd: 40, cost_usd: 60, count: 3 },
  { period: '2026-12-03', revenue_usd: 10, profit_usd: 4, cost_usd: 6, count: 1 },
]
const loss = (period: string, broken: number, lost: number, unsorted = 0) => ({ period, removal_loss_usd: broken + lost + unsorted, removal_loss_qty: 2, removal_loss_unvalued_rows: 0,
  removal_loss_broken_usd: broken, removal_loss_lost_usd: lost, removal_loss_unsorted_usd: unsorted, removal_loss_broken_qty: 1, removal_loss_lost_qty: 1, removal_loss_unsorted_qty: 0 })
const periods = [loss('2026-12-02', 0, 5), loss('2026-12-03', 12, 3)]
const drawn = (include: boolean) => lib.chartRowsWithLosses(sold, periods, include).map((row: Record<string, number>) => [row.period, row.revenue_usd, row.shown_revenue_usd, row.shown_profit_usd, row.removal_loss_broken_usd, row.removal_loss_lost_usd, row.removal_loss_usd, row.count])
assert.deepEqual(drawn(false), [['2026-12-01', 100, 100, 40, 0, 0, 0, 3], ['2026-12-02', 0, 0, 0, 0, 5, 5, 0], ['2026-12-03', 10, 10, 4, 12, 3, 15, 1]])
assert.deepEqual(drawn(true), [['2026-12-01', 100, 100, 40, 0, 0, 0, 3], ['2026-12-02', 0, -5, -5, 0, 5, 5, 0], ['2026-12-03', 10, -5, -11, 12, 3, 15, 1]])
assert.equal(lib.chartRowsWithLosses(sold, undefined, true), sold, 'without the figures the rows are the ones the server sent')

const words = { revenue: 'Revenue', cogs: 'COGS', profit: 'Profit' }
const lines = (rows: unknown, include: boolean, language = 'en') => lib.profitChartLines(rows, include, words, tr(language)).map((line: { key: string; label: string }) => `${line.key}: ${line.label}`)
assert.deepEqual(lines(sold, true), ['revenue_usd: Revenue', 'cost_usd: COGS', 'profit_usd: Profit'], 'no loss figures: the graph of today')
// Owner, 1 Jan 2027: one dashed red line of losses in both money graphs; Broken and Lost are said in the hint of a point, not drawn.
const always = ['removal_loss_usd: Losses (stock removed)']
assert.deepEqual(lines(lib.chartRowsWithLosses(sold, periods, false), false), ['shown_revenue_usd: Revenue', 'cost_usd: COGS', 'shown_profit_usd: Profit', ...always])
assert.deepEqual(lines(lib.chartRowsWithLosses(sold, periods, true), true), ['shown_revenue_usd: Revenue incl. losses', 'cost_usd: COGS', 'shown_profit_usd: Profit incl. losses', ...always])
type Line = { key: string; color: string; label: string; dash?: string; parts?: Array<{ key: string; label: string }> }
const graphs = (rows: unknown, include = false, language = 'en'): Line[][] => [lib.revenueChartLines(rows, include, { gross: 'Gross Sales', refunds: 'Refunds', net: 'Net Revenue' }, tr(language)), lib.profitChartLines(rows, include, words, tr(language))]
for (const include of [false, true]) {
  const both = graphs(lib.chartRowsWithLosses(sold, periods, include), include)
  for (const graph of both) {
    const loss_ = graph.filter((line) => line.key.startsWith('removal_loss'))
    assert.deepEqual(loss_.map((line) => [line.key, line.color, line.dash]), [['removal_loss_usd', '#dc2626', '6 4']], 'one dashed red line')
    assert.deepEqual(loss_[0].parts?.map((part) => part.label), ['Broken', 'Lost'], 'its groups are in the hint')
    assert.equal(new Set(graph.map((line) => line.color)).size, graph.length, 'every line has its own colour')
  }
  assert.equal(both[0].length, 4)
}
assert.deepEqual(graphs(lib.chartRowsWithLosses(sold, [loss('2026-12-03', 1, 1, 2)], false))[0].at(-1)!.parts!.map((part) => part.label), ['Broken', 'Lost', 'Loss, not sorted'])
assert.ok(graphs(sold).every((graph) => !graph.some((line) => line.key.startsWith('removal_loss'))), 'no loss figures, no line')
assert.equal(graphs(lib.chartRowsWithLosses(sold, periods, false), false, 'km')[0].at(-1)!.label, packs.km.rpt_removal_loss)

// The line adds up to the card: a day with a loss and no sale is there, by day and when a long range is drawn by week.
const days = Array.from({ length: 600 }, (_, index) => new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10))
const dayLosses = days.filter((_, index) => index % 3 === 0).map((day, index) => loss(day, (index % 7) + 0.25, index % 5))
const daySales = days.filter((_, index) => index % 4 === 1).map((day) => ({ period: day, revenue_usd: 10, profit_usd: 4, cost_usd: 6, count: 1 }))
const cardSum = dayLosses.reduce((sum, row) => sum + row.removal_loss_usd, 0)
const drawnRows = lib.chartRowsWithLosses(daySales, dayLosses, false)
assert.ok(dayLosses.some((row) => !daySales.some((sale) => sale.period === row.period) && drawnRows.some((point: { period: string; removal_loss_usd: number }) => point.period === row.period && point.removal_loss_usd === row.removal_loss_usd)), 'a loss with no sale is a point of its own')
const weeks = lib.chartPeriods(drawnRows)
assert.ok(weeks.length < drawnRows.length, 'the long range is drawn by week')
for (const points of [drawnRows, weeks]) assert.equal(points.reduce((sum: number, point: { removal_loss_usd?: number }) => sum + (point.removal_loss_usd ?? 0), 0), cardSum)
assert.equal(lib.lossFiguresOf({ removal_loss_usd: cardSum }).usd, cardSum)
// On a phone the legend has the plain name where the switch already says "incl. losses"; the hint and the export keep the whole one.
const incl = graphs(lib.chartRowsWithLosses(sold, periods, true), true) as Array<Array<{ label: string; short?: string }>>
assert.deepEqual(incl.map((graph) => graph.filter((line) => line.short).map((line) => [line.label, line.short])), [[['Revenue incl. losses', 'Net Revenue']], [['Revenue incl. losses', 'Revenue'], ['Profit incl. losses', 'Profit']]])
assert.ok(graphs(lib.chartRowsWithLosses(sold, periods, false)).flat().every((line) => !(line as { short?: string }).short))
assert.match(read('components/dashboard/Dashboard.tsx'), /line\.dash \? <div data-legend-dashed=""[^>]*border-dashed/, 'a dashed line has a dashed mark in the legend')
// Screen, legend and export draw the same lists.
const dashboard = read('components/dashboard/Dashboard.tsx')
assert.equal(dashboard.match(/<(LineChart data=\{chartRenderData\}|ChartLegend) lines=\{(revenueLines|profitLines)\}/g)?.length, 4)
assert.match(read('components/dashboard/dashboardExport.ts'), /lines: ctx\.revenueLines,[\s\S]*lines: ctx\.profitLines,/)

// The revenue graph: an older server sends no losses per day, so revenue is drawn as sold under its own name, never a flat 0.
const revenueLine = (rows: unknown, include: boolean) => { const line = lib.revenueChartLine(rows, include, 'Revenue', tr('en')); return `${line.key}: ${line.label}` }
assert.deepEqual([revenueLine(sold, true), revenueLine(lib.chartRowsWithLosses(sold, periods, true), true), revenueLine(lib.chartRowsWithLosses(sold, periods, false), false)],
  ['revenue_usd: Revenue', 'shown_revenue_usd: Revenue incl. losses', 'revenue_usd: Revenue'])

// 3. The card: the parts, the units, what had no cost, and an older server that sends the sum alone.
const usd = (value: number) => `$${value.toFixed(2)}`
const card = (totals: unknown, language = 'en') => lib.lossCard(lib.lossFiguresOf(totals), { revenueUsd: 7, profitUsd: -1 }, tr(language), usd)
const totals = { ...loss('x', 12, 3), removal_loss_unvalued_rows: 1, removal_loss_unvalued_qty: 2 }
assert.equal(card(totals).sub, 'Broken $12.00 | Lost $3.00')
assert.deepEqual(card(totals).details.map((row: { label: string; value: string }) => `${row.label}: ${row.value}`), [
  'Broken: $12.00 · 1 pc', 'Lost: $3.00 · 1 pc', 'Losses (stock removed): $15.00 · 2 pcs, 2 pcs without a cost', 'Revenue incl. losses: $7.00', 'Profit incl. losses: $-1.00',
])
// Broken goods from returns stand on a line of their own under the sum: in no group, not in the sum, and only when there are any.
for (const language of ['en', 'km']) assert.equal(card(totals, language).hint, packs[language].loss_card_hint, 'the explanation of the card is the one of the language file')
const withReturned = card({ ...totals, removal_loss_returned_usd: 6, removal_loss_returned_qty: 1 })
assert.deepEqual([withReturned.value, withReturned.sub], [card(totals).value, card(totals).sub])
assert.deepEqual(withReturned.details.filter((row: { label: string }) => !card(totals).details.some((other: { label: string }) => other.label === row.label)), [{ label: 'Broken goods from returns, already counted in profit', value: '$6.00 · 1 pc' }])
assert.equal(withReturned.details[3].value, '$6.00 · 1 pc', 'below the groups and their sum')
assert.equal(card({ ...totals, removal_loss_returned_usd: 0, removal_loss_returned_qty: 1, removal_loss_returned_unvalued_rows: 1 }).details[3].value, '$0.00 · 1 pc, 1 pc without a cost')
assert.equal(card({ ...totals, removal_loss_returned_usd: 6, removal_loss_returned_qty: 3, removal_loss_returned_unvalued_rows: 1 }).details[3].value, '$6.00 · 3 pcs, part without a cost', 'some of them: the server knows rows, not units, so no number is made up')
assert.equal(card({ ...totals, removal_loss_returned_usd: 0, removal_loss_returned_qty: 2, removal_loss_returned_unvalued_rows: 1 }).details[3].value, '$0.00 · 2 pcs, part without a cost', 'one of the two may have a recorded cost of $0')
assert.ok(card(totals, 'km').sub.startsWith(`${packs.km.loss_broken} $12.00 | ${packs.km.loss_lost}`))
assert.ok(card({ removal_loss_usd: 9, removal_loss_qty: 4 }).sub.endsWith('Loss, not sorted $9.00'), 'an older server: the sum is a loss that is not sorted')
assert.deepEqual([lib.lossFiguresOf({ revenue_usd: 5 }), lib.lossFiguresOf(null)], [null, null], 'no figures, no card')

// 4. Reports: the parts are lines of the statement either way; the switch decides which profit it leads with. Rows add up.
const report = (row: Record<string, unknown>) => lib.normalizeTotals({ revenue_usd: 100, gross_sales_usd: 100, cost_usd: 60, profit_usd: 40, tx_count: 1, revenue_after_losses_usd: 85, profit_after_losses_usd: 25, ...row })
const sales = report(loss('x', 12, 3))
const statement = (include: boolean, from = sales) => lib.buildIncomeStatement({ sales: from, profitMode: 'gross', includeLosses: include, khrToUsd: () => 0 })
const pickLines = (list: Array<{ key: string; usd: number; kind: string; headline?: boolean }>) => list.filter((line) => /loss|gross_profit/.test(line.key)).map((line) => `${line.key} ${line.usd} ${line.kind}${line.headline ? ' leads' : ''}`)
assert.deepEqual(pickLines(statement(false)), ['gross_profit 40 total leads', 'removal_loss 15 memo', 'removal_loss_broken_usd 12 memo', 'removal_loss_lost_usd 3 memo', 'revenue_after_losses 85 memo', 'profit_after_losses 25 memo'])
assert.deepEqual(pickLines(statement(true)), ['gross_profit 40 total', 'removal_loss 15 memo', 'removal_loss_broken_usd 12 memo', 'removal_loss_lost_usd 3 memo', 'revenue_after_losses 85 total', 'profit_after_losses 25 total leads'])
assert.deepEqual(pickLines(statement(false, report({ ...loss('x', 12, 3), removal_loss_returned_usd: 6 }))).filter((line) => /returned|removal_loss 15|after/.test(line)), ['removal_loss 15 memo', 'removal_loss_returned_usd 6 memo', 'revenue_after_losses 85 memo', 'profit_after_losses 25 memo'])
const noCost = lib.normalizeTotals({ revenue_usd: 100, gross_sales_usd: 100, tx_count: 1 })
assert.deepEqual(statement(true, noCost), statement(false, noCost), 'without the figures the switch changes nothing')
const sum = lib.sumTotals([sales, report(loss('y', 1, 2, 4))])
assert.deepEqual([sum.removal_loss_usd, sum.removal_loss_broken_usd, sum.removal_loss_lost_usd, sum.removal_loss_unsorted_usd], [22, 13, 5, 4])
assert.equal(lib.sumTotals([sales, report({ removal_loss_usd: 3 })]).removal_loss_broken_usd, undefined, 'one period without parts: no part that is too small')

// 5. The shift report prints the parts under the sum.
const shift = { sales_usd: 100, delivery_fee_usd: 0, credit_usd: 0, refunds_usd: 0, delivery_cost: { usd: 0, khr: 0 }, other_expenses: { usd: 0, khr: 0 }, ...loss('x', 12, 3), revenue_after_losses_usd: 85, profit_after_losses_usd: 25 }
assert.deepEqual(lib.shiftFigureRows(shift).map((row: { key: string }) => row.key).filter((key: string) => /loss/.test(key)), ['rpt_removal_loss', 'loss_broken', 'loss_lost', 'rpt_revenue_after_losses', 'rpt_profit_after_losses'])

assert.deepEqual(lib.shiftFigureRows({ ...shift, removal_loss_returned_usd: 6 }).filter((row: { key: string }) => row.key === 'loss_returned').map((row: { usd: number }) => row.usd), [6])

// 6. The switch is on the three screens, and each asks the cost right or the presence of the figures first.
assert.equal(read('components/dashboard/Dashboard.tsx').match(/\{aHasLosses[^}]*\? <IncludeLossesSwitch/g)?.length, 2, 'above the cards and beside the graph')
assert.match(read('components/sales/Sales.tsx'), /canViewAcquisitionCosts\(user\) && lossFiguresOf\(stripData\?\.totals\) \? <IncludeLossesSwitch/)
assert.match(read('components/sales/reports/OverviewReport.tsx'), /hasRemovalLosses\(sales\) \? <IncludeLossesSwitch/)
assert.match(read('components/sales/reports/PeriodReport.tsx'), /showLosses \? <IncludeLossesSwitch/)
assert.match(read('components/dashboard/Dashboard.tsx'), /const includeLosses = useIncludeLosses\(\) && aHasLosses/)
assert.match(read('components/dashboard/Dashboard.tsx'), /aSeesCost \? analytics\?\.lossPeriods : null/)

console.log('PASS includeLosses')
