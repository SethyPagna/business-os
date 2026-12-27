// The app-wide foldable stats strip (user, Aug 30: "for each of data full
// pages ... mini stats cards folded in them, to explain and show more
// stats ... based on date range. default per day ... do so for all
// pages"). Tests the pure range-preset helpers, then pins the rollout:
// every data page renders the SAME shared component (never a bespoke tile
// grid again). Sales/Returns/Fees start Today; Reports begins on an
// actionable Today range so every chosen report has concrete endpoints.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { transformSync } from 'esbuild'
import { statsPresetRange, activeStatsPreset, STATS_PRESETS } from '../src/components/shared/statsStripPresets.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(join(here, '..', rel), 'utf8')

let failed = 0
function test(name: string, fn: () => void): void {
  try { fn(); console.log(`PASS ${name}`) } catch (e) { failed += 1; console.error(`FAIL ${name}`); console.error(e) }
}

test('statsPresetRange: today is a single-day quick-range preset', () => {
  const now = new Date(2026, 7, 30) // Aug 30 2026 local
  const range = statsPresetRange('today', now)
  assert.equal(range.startDate, '2026-08-30')
  assert.equal(range.endDate, '2026-08-30')
  assert.equal(range.startTime, '00:00')
  assert.equal(range.endTime, '23:59')
})

test('statsPresetRange: 7d spans exactly seven calendar days ending today', () => {
  const now = new Date(2026, 7, 30)
  const range = statsPresetRange('7d', now)
  assert.equal(range.startDate, '2026-08-24')
  assert.equal(range.endDate, '2026-08-30')
})

test('statsPresetRange: 30d spans 30 inclusive calendar days across boundaries', () => {
  const cases: Array<[string, Date, string]> = [
    ['month', new Date(2026, 4, 1), '2026-04-02'],
    ['year', new Date(2026, 0, 15), '2025-12-17'],
    ['leap February', new Date(2024, 2, 1), '2024-02-01'],
  ]
  for (const [boundary, now, expectedStart] of cases) {
    const range = statsPresetRange('30d', now)
    assert.equal(range.startDate, expectedStart, `30d start survives the ${boundary} boundary`)
    assert.equal(range.endDate, `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`)
    assert.equal(range.startTime, '00:00')
    assert.equal(range.endTime, '23:59')
  }
})

test('statsPresetRange: month/year anchor to the 1st, and survive month rollovers', () => {
  const now = new Date(2026, 0, 3) // Jan 3 -- 7d crosses a year boundary
  assert.equal(statsPresetRange('month', now).startDate, '2026-01-01')
  assert.equal(statsPresetRange('year', now).startDate, '2026-01-01')
  assert.equal(statsPresetRange('7d', now).startDate, '2025-12-28')
})

test('statsPresetRange: this week starts on Monday and ends today', () => {
  const sunday = new Date(2026, 7, 30)
  assert.equal(statsPresetRange('week', sunday).startDate, '2026-08-24')
  const wednesday = new Date(2026, 7, 26)
  assert.equal(statsPresetRange('week', wednesday).startDate, '2026-08-24')
  assert.equal(statsPresetRange('week', wednesday).endDate, '2026-08-26')
})

test('activeStatsPreset round-trips every preset and rejects a custom range', () => {
  // Wednesday avoids the inherent Sunday overlap between "This week" and
  // "Last 7 days"; the active state is derived from dates alone.
  const now = new Date(2026, 7, 26)
  for (const preset of ['all', 'today', '7d', '30d', 'week', 'month', 'year'] as const) {
    assert.equal(activeStatsPreset(statsPresetRange(preset, now), now), preset)
  }
  assert.equal(activeStatsPreset({ startDate: '2026-08-01', endDate: '2026-08-15', startTime: '', endTime: '' }, now), null)
})

test('activeStatsPreset: 30d follows common precedence and rejects custom times', () => {
  const ordinaryNow = new Date(2026, 7, 26)
  const thirtyDays = statsPresetRange('30d', ordinaryNow)
  assert.equal(
    activeStatsPreset({ ...thirtyDays, startTime: '08:15', endTime: '17:45' }, ordinaryNow),
    null,
    'a partial day must not highlight a full-day preset',
  )

  const monthCollision = new Date(2026, 3, 30)
  assert.deepEqual(statsPresetRange('30d', monthCollision), statsPresetRange('month', monthCollision))
  assert.equal(activeStatsPreset(statsPresetRange('month', monthCollision), monthCollision), '30d', 'first visible matching preset owns the highlight')
})

const REPORT_VIEW_FILES = [
  'src/components/sales/reports/OverviewReport.tsx',
  'src/components/sales/reports/PeriodReport.tsx',
  'src/components/sales/reports/SalesListReport.tsx',
  'src/components/sales/reports/GroupedReport.tsx',
  'src/components/sales/reports/ReturnsReport.tsx',
  'src/components/sales/reports/ExpensesReport.tsx',
]

test('shared stats controls own all-time/today presets and expose time only where endpoints honor it', () => {
  const picker = read('src/components/shared/DateTimeRangePicker.tsx')
  const presets = read('src/components/shared/statsStripPresets.ts')
  assert.match(picker, /STATS_PRESETS\.map/, 'the shared ordered presets include All time and Today inside the picker')
  assert.ok(presets.includes("timeZone: 'Asia/Phnom_Penh'"), 'real quick-range math is anchored to Cambodia business time')
  assert.deepEqual(statsPresetRange('all'), { startDate: '', endDate: '', startTime: '', endTime: '' }, 'All time is the blank/unfiltered range')
  assert.equal((picker.match(/<TimeEntryInput /g) || []).length, 2, 'the shared picker uses two shared 24-hour fields')
  assert.ok(picker.includes('Quick range') && picker.includes('quickRanges.map'), 'quick presets are folded into the opened date/time picker')

  const sales = read('src/components/sales/Sales.tsx')
  assert.match(sales, /<StatsStrip[\s\S]{0,300}range=\{stripRange\}[\s\S]{0,80}onRangeChange=\{setStripRange\}[\s\S]{0,80}showTime/, 'Sales exposes the shared StatsStrip 24-hour control')
  assert.match(sales, /getSalesStatsStrip\(\{[\s\S]{0,180}startTime: stripRange\.startTime[\s\S]{0,80}endTime: stripRange\.endTime/, 'Sales threads the selected time window into its stats request')

  const reports = read('src/components/sales/ReportsHub.tsx')
  assert.ok(reports.includes('showTime={supportsTime}'), 'the Reports hub exposes time only for views whose endpoints honor a clock window')
  assert.ok(reports.includes('const supportsTime = !!view?.supportsTime'), 'the Reports hub derives the clock affordance from the active view definition')
  const model = read('src/components/sales/reports/reportModel.ts')
  assert.ok(/id: 'returns'[^}]*supportsTime: true/.test(model) && /id: 'expenses'[^}]*supportsTime: true/.test(model), 'Returns and Expenses expose their implemented continuous entry-time window')
  assert.ok(model.includes('q.createdFrom = createdFrom') && model.includes('q.createdTo = createdTo'), 'time-capable reports serialize the server endpoint bounds')
  assert.ok(/id: 'sales'[^}]*supportsTime: true/.test(model), 'the per-receipt Sales list keeps the 24-hour window')
})

// ---- rollout pins (cross-file) --------------------------------------------
test('data pages render the ONE shared StatsStrip and use their intended initial range', () => {
  const pages: Array<[string, string]> = [
    ['Sales', 'src/components/sales/Sales.tsx'],
    ['Returns', 'src/components/returns/Returns.tsx'],
    ['Fees', 'src/components/fees/FeesPage.tsx'],
    ['Inventory (also embedded by Branches)', 'src/components/inventory/Inventory.tsx'],
  ]
  for (const [label, rel] of pages) {
    const src = read(rel)
    assert.ok(src.includes('<StatsStrip'), `${label} must render the shared strip`)
    assert.match(src, /useState<DateTimeRange>\(\(\) => (?:todayDateTimeRange\(\)|statsPresetRange\('today'\))\)/, `${label} starts on the current business Today`)
  }
  const reports = read('src/components/sales/ReportsHub.tsx')
  assert.ok(reports.includes('todayDateTimeRange'), 'Reports hub imports the shared business-day range helper')
  assert.ok(reports.includes('useState<DateTimeRange>(() => todayDateTimeRange())'), 'Reports hub starts on an actionable Today range')
  // Dashboard keeps its own range card, so it passes cards only -- but it
  // must still be the SAME component, not the old MiniStat grid or the
  // KPI portal sheet for period cards.
  const dashboard = read('src/components/dashboard/Dashboard.tsx')
  assert.ok(dashboard.includes('<StatsStrip'), 'Dashboard renders the shared strip')
  assert.ok(!dashboard.includes("from './MiniStat'"), 'the bespoke MiniStat grid is gone')
  assert.ok(dashboard.includes('periodKpis.map((kpi): StatCardDef'), 'the KPI set feeds the strip cards')
})

test('a card opens ONE breakdown as a float (Modal) above the page, not an inline panel', () => {
  // User, Aug 31: "for the one stat by one stat, instead of expand options …
  // click to show details another page … a float above layer so it doesn't
  // push down other details." The breakdown moved out of the inline blue
  // panel into a Modal (portalled to document.body), so opening it layers
  // above the list instead of shoving it down.
  const strip = read('src/components/shared/StatsStrip.tsx')
  assert.match(strip, /continuous = false/, 'existing StatsStrip consumers retain their default clock semantics')
  assert.ok(/setOpenKey\(\(current\) => \(current === card\.key \? null : card\.key\)\)/.test(strip), 'tapping toggles ONE open card at a time')
  assert.ok(strip.includes('aria-expanded'), 'the cards announce their state')
  assert.ok(strip.includes('<InfoHint'), 'the float carries the explanation affordance')
  assert.ok(/import Modal from '\.\/Modal\.tsx'/.test(strip), 'the strip imports the shared Modal')
  assert.ok(/statsOpen && openCard \?/.test(strip) && strip.includes('<Modal'), 'the open card renders its breakdown inside a Modal float')
  assert.ok(!strip.includes('max-h-64 overflow-y-auto rounded-xl border border-blue-200'), 'the old inline breakdown panel is gone')
})

test('the whole strip hides behind a click-to-open Stats chip; cards wrap, never scroll sideways', () => {
  // User, Aug 31: "should not do scroll in one row, can do 2 stats per
  // row for smaller screens ... stats should be folded into stats click
  // to open". This SUPERSEDES the earlier one-horizontal-line pin.
  const strip = read('src/components/shared/StatsStrip.tsx')
  assert.ok(/const \[statsOpen, setStatsOpen\] = useState\(false\)/.test(strip), 'the stats block defaults FOLDED — click the chip to open')
  assert.ok(strip.includes("tr('stats', 'Stats')"), "the chip label rides the shared 'stats' pack key (translated in both packs)")
  assert.ok(!strip.includes('overflow-x-auto'), 'stats never ride a sideways-scrolling row')
  // Cards are content-sized and wrap (2-up on phones via a half-width basis,
  // ~10rem from sm up) rather than stretching across a fixed grid — user,
  // Aug 31: "just enough for its own space of stats", don't stretch.
  assert.ok(strip.includes('w-[calc(50%-0.375rem)]') && strip.includes('sm:w-40'), 'cards are content-sized, 2-up on phones, ~10rem from sm')
  assert.ok(!/grid-cols-\d.*grid-cols-6|xl:grid-cols-6/.test(strip), 'no fixed 6-track grid that strands empty tracks on few-card pages')
})

test('compact Stats and range chrome are opt-in, accessible, and preserve full endpoints', () => {
  const strip = read('src/components/shared/StatsStrip.tsx')
  const row = read('src/components/shared/StatsRangeRow.tsx')
  const picker = read('src/components/shared/DateTimeRangePicker.tsx')
  assert.match(strip, /iconOnly = false/, 'existing StatsStrip callers retain their visible label')
  assert.match(strip, /compactRange = false/, 'existing range layout remains the default')
  assert.match(strip, /aria-label=\{iconOnly \? tr\('stats', 'Stats'\) : undefined\}/, 'icon-only Stats keeps a localized accessible name')
  assert.match(strip, /\{iconOnly \? null : tr\('stats', 'Stats'\)\}/, 'only opted-in callers hide the visible Stats word')
  assert.match(strip, /compactRange=\{compactRange\}/, 'StatsStrip forwards the compact range contract')
  assert.match(row, /showCalendarIcon=\{false\}/, 'the shared stats range has no leading calendar')
  assert.match(row, /compactTriggerLabels=\{compactRange\}/, 'compact endpoint rendering reaches the picker')
  assert.match(row, /showQuickRanges=\{!showPresets\}/, 'the picker hides its private presets exactly when the row already renders the external preset rail')
  assert.doesNotMatch(row, /min-w-fit/, 'compact dates must be allowed to shrink inside action-heavy phone rows')
  assert.match(picker, /showCalendarIcon = false/, 'calendar chrome is absent by default across range triggers')
  // P9 (Sep 16 2026): floor bumped from 10px to 11px (owner: dates were
  // "too small and out of bounds" on the phone control rows) -- still a
  // bounded clamp(), never a fixed intrinsic-width floor.
  assert.match(picker, /compactTriggerLabels \? 'text-\[clamp\(11px,3\.35vw,12px\)\]'/, 'compact endpoints use a readable bounded responsive size rather than an intrinsic-width floor')
  assert.match(picker, /data-date-range-trigger-values/, 'both complete endpoint values share one shrinkable three-column track')
  assert.match(picker, /triggerEndpoint\(triggerEndpoints\.start\)/, 'the closed trigger shows the full date, and on timed surfaces its time on the same line')
  assert.match(picker, /<TimeEntryInput value=\{value\.startTime\}/, 'selected time remains editable through the shared field inside the picker')
  assert.doesNotMatch(picker, /min-w-0 truncate/, 'range endpoints must not be silently ellipsized')
})

test('secondary controls stay on the Stats-chip row whether the strip is folded or open', () => {
  // User, Aug 31 (superseding the earlier "merge onto the cards row" pin):
  // "move [the buttons] to same row as the stats so when stat button expands
  // it doesn't affect." The secondary controls (History/Manage/Export) now
  // ALWAYS live on the Stats-chip row (row 1); expanding the strip only adds
  // the date + cards rows BELOW, it never relocates the buttons. The old
  // statsRowActions relocation is gone, and so is the count-based few-card
  // fork before it.
  const strip = read('src/components/shared/StatsStrip.tsx')
  assert.ok(strip.includes('rangeActions'), 'the secondary-controls slot exists')
  assert.ok(!/const fewCards = /.test(strip), 'the count-based few-card fork is gone')
  assert.ok(!/statsRowActions/.test(strip), 'the buttons no longer relocate onto the cards row on expand')
  assert.ok(!strip.includes('rangeRowActions'), 'the date row does not host the secondary buttons either')
  // Row 1 renders the secondary controls then the primary actions, together,
  // regardless of open state.
  assert.ok(/\{rangeActions\}\s*\{actions\}/.test(strip), 'row 1 renders rangeActions + actions together on the chip row')
  assert.ok(!strip.includes('PRESETS.map'), 'the shared strip no longer renders preset chips')
  // Sales, Returns and Expenses feed Shift/export/history through the slot
  // while their primary add actions stay separate and labelled.
  assert.ok(read('src/components/sales/Sales.tsx').includes('rangeActions={('), 'Sales wires History/Manage as rangeActions')
  const returns = read('src/components/returns/Returns.tsx')
  assert.ok(returns.includes('rangeActions={('), 'Returns wires Export/History as rangeActions')
  assert.ok(returns.includes('<ShiftHistoryModal'), 'Returns wires Shift through the stats row')
  assert.ok(returns.includes("tr('add_return', 'Add Return')"), 'Returns add button says Add Return')
  assert.ok(returns.includes("tr('add_supplier_return', 'Add Supplier Return')"), 'supplier scope says Add Supplier Return')
  assert.ok(!/hidden sm:inline">\{tr\('add_return'/.test(returns), 'the add label never hides on phones')
  const fees = read('src/components/fees/FeesPage.tsx')
  assert.ok(fees.includes('<ShiftHistoryModal') && !fees.includes('<CurrentShiftSummary'), 'Expenses wires Shift through the stats row')
})

test('Part 548: report figures remain visible on every viewport without duplicate Overview prose', () => {
  // Detail views retain their compact summary. Overview renders the canonical
  // income-statement rows directly, so a second prose summary cannot drift.
  for (const rel of [
    'src/components/sales/reports/SalesListReport.tsx',
    'src/components/sales/reports/PeriodReport.tsx',
    'src/components/sales/reports/GroupedReport.tsx',
  ]) {
    const src = read(rel)
    // profitLabel (reportModel.ts) is the shared label: rpt_gross_profit, or
    // the goods-only name when the server flagged a cost viewer's profit (L4).
    assert.match(src, /profitLabel\((totals|r), tr\)/, `${rel} renders the shared profit label in its summary`)
    assert.ok(!/hidden sm:inline/.test(src), `${rel} never hides a figure below the sm breakpoint`)
  }
  assert.match(read('src/components/sales/reports/reportModel.ts'), /: tr\('rpt_gross_profit', 'Gross profit'\)\r?\n\}/, 'profitLabel falls back to the shared rpt_gross_profit label')
  const overview = read('src/components/sales/reports/OverviewReport.tsx')
  assert.ok(overview.includes('buildIncomeStatement('), 'Overview retains the canonical profit statement')
  assert.ok(overview.includes('lines.map((l)'), 'Overview renders all permitted statement rows on every viewport')
  assert.doesNotMatch(overview, /summary=\{|summaryNote=/, 'Overview no longer repeats the statement as prose')
  const frame = read('src/components/sales/reports/ReportFrame.tsx')
  assert.ok(frame.includes('data-report-summary'), 'ReportFrame still supports detail-view summaries')
})

test('Part 549/552: the Reports status/method filters are compact rows', () => {
  const report = read('src/components/sales/ReportsHub.tsx')
  // Name at the left, value at the right, in the one filter menu and the wide controls side (owner, 24 Dec).
  assert.ok(report.includes("pickRow('status'") && report.includes("pickRow('payment'"), 'both filters render')
  assert.match(read('src/components/sales/reports/ReportFilterRows.tsx'), /flex min-h-8 w-full[^`'"]*text-xs/, 'the value button keeps the compact filter size')
})

test('Part 564: Sales drops the redundant outside summary; toolbar stays lean', () => {
  const sales = read('src/components/sales/Sales.tsx')
  const strip = read('src/components/shared/StatsStrip.tsx')
  // StatsStrip keeps the optional summary slot for pages that want it, but
  // Sales no longer feeds one: "the outside stats is redundant with the stat
  // in the stat button" (user, Aug 31) — the "N sales · $rev" beside the chip
  // duplicated the strip's own Sales + Revenue cards, so it's gone.
  assert.ok(strip.includes('summary'), 'StatsStrip still exposes an optional summary slot')
  assert.ok(!sales.includes('summary={'), 'Sales no longer passes a redundant summary to the strip')
  // Sort folded INTO the Filters menu; the standalone SortChip is gone.
  assert.ok(!sales.includes('SortChip'), 'the toolbar SortChip is removed (sort lives in the Filters menu)')
  assert.ok(/id: 'sort'/.test(sales), 'the Filters menu carries a Sort section')
  // Group-by dropped; the Period date filter is gone entirely — the Start→End
  // range row (StatsRangeRow → stripRange) is the single date scope and drives
  // the list directly now (user, Aug 31: "drive list + stats together"). There
  // is no second date control folded into the Filters menu.
  assert.ok(!/id: 'grouping'/.test(sales), 'the Group-by filter section is gone')
  assert.ok(!sales.includes('buildPeriodFilterOptions'), 'the year/month Period options are gone')
  assert.ok(!/id: 'period'/.test(sales), 'the separate Period date filter is gone — the date row drives the list')
  // The list reads the SAME stripRange the strip does (one shared date scope).
  assert.ok(/salesDateRange[\s\S]{0,220}stripRange\.startDate/.test(sales), 'the Sales list is scoped by stripRange, not a separate list range')
})

test('Part 564: the top date range drives the LIST too on Sales/Returns/Fees (one date scope)', () => {
  // User, Aug 31: "the number of sales/fees/returns don't match the arrange by
  // date and actual display" → "drive list + stats together". Each page's list
  // fetch is now scoped by the SAME stripRange the strip uses, and the old
  // per-page list date control is gone (Sales listRange, Returns year/month,
  // Fees from/to).
  const sales = read('src/components/sales/Sales.tsx')
  assert.ok(!/const \[listRange/.test(sales), 'Sales no longer keeps a separate listRange')
  const returns = read('src/components/returns/Returns.tsx')
  assert.ok(!/\[yearFilter/.test(returns) && !/\[monthFilter/.test(returns), 'Returns no longer keeps year/month filters')
  assert.ok(/returnsDateRange[\s\S]{0,220}stripRange\.startDate/.test(returns), 'the Returns list is scoped by stripRange')
  const fees = read('src/components/fees/FeesPage.tsx')
  assert.ok(!/const \[fromDate/.test(fees) && !/const \[toDate/.test(fees), 'Fees no longer keeps from/to date state')
  assert.match(fees, /getFeesRequest\(\{[^}]*\.\.\.feeRangeParams\(stripRange\)/, 'the Fees list uses the shared date/time scope')
  assert.match(fees, /getFeesReport\(\{[^}]*\.\.\.feeRangeParams\(stripRange\)/, 'the Fees statistics use the same date/time scope')
  assert.match(fees, /getAllFeesForExport\(scope === 'filtered' \? \{[^}]*\.\.\.feeRangeParams\(stripRange\)/, 'the filtered Fees export uses the same date/time scope')
})

test('Sales statistics keep COGS, gross profit, and permitted expenses visible', () => {
  const sales = read('src/components/sales/Sales.tsx')
  assert.ok(sales.includes("key: 'cogs'"), 'Sales exposes COGS as a stat card')
  assert.ok(sales.includes("key: 'profit'"), 'Sales exposes gross profit as a stat card')
  assert.ok(sales.includes("key: 'expenses'"), 'Sales exposes booked expenses when the viewer may read fees')
  assert.ok(sales.includes('getFeesReport'), 'Sales reads the same dated expense report used by the Fees section')
})

test('Part 564: headline + day-group counts count only what the money counts', () => {
  // The backend count covers the full filtered cohort; day counts cover visible
  // sections. Both include credit and exclude cancelled, unlike total_count.
  const sales = read('src/components/sales/Sales.tsx')
  assert.ok(/isCountedSale = useCallback\(\(sale: SaleRecord\) => isRevenueCountedSale\(sale\)/.test(sales),
    'Sales takes the money-counting predicate from the shared kernel mirror')
  assert.ok(!/isCountedSale[\s\S]{0,200}'awaiting_payment'/.test(sales),
    'and no longer restates it as a local list that drops the cohort the kernel counts')
  const declarations = ['isCountedSale', 'revenueCount'].map(name => {
    const matches = [...sales.matchAll(new RegExp(`^\\s*const ${name}\\b[^\\r\\n]*`, 'gm'))]
    assert.equal(matches.length, 1, `one actual Sales ${name} declaration`)
    return matches[0][0]
  })
  const require = createRequire(import.meta.url)
  const { isRevenueCountedSale } = require('../src/utils/statsFormulas.ts')
  const filtered = [{ sale_status: 'completed' }, { sale_status: 'awaiting_payment' }, { sale_status: 'cancelled' }]
  const execute = new Function('salesStats', 'filtered', 'useCallback', 'isRevenueCountedSale',
    `${transformSync(declarations.join('\n'), { loader: 'ts', target: 'es2022' }).code};return { revenueCount, isCountedSale }`)
  const project = (salesStats: Record<string, unknown> | null | undefined) => execute(salesStats, filtered, (callback: unknown) => callback, isRevenueCountedSale)
  const ready = project({ revenue_count: 85, total_count: 100 })
  assert.equal(filtered.filter(ready.isCountedSale).length, 2, 'visible day count includes credit and excludes cancelled')
  assert.equal(ready.revenueCount, 85, 'headline count uses the backend cohort, not the loaded page or total_count')
  for (const unavailable of [null, undefined, {}]) {
    assert.equal(project(unavailable).revenueCount, null, 'unavailable aggregate count stays unknown despite loaded rows')
  }
  assert.equal(project({ revenue_count: 0, total_count: 15 }).revenueCount, 0, 'authoritative zero remains zero when the cohort contains only cancelled sales')
  const salesSurface = read('src/components/sales/SalesListSurface.tsx')
  assert.match(salesSurface, /\{revenueCount === null \? '—' : revenueCount\}/, 'the footer distinguishes unknown aggregate count from genuine zero')
  assert.ok(/section\.items\.filter\(isCountedSale\)/.test(salesSurface), 'Sales day headers show the money-counting count')
  const returnsSurface = read('src/components/returns/ReturnsListSurface.tsx')
  assert.ok(/section\.items\.filter\(isCountedReturn\)/.test(returnsSurface), 'Returns day headers exclude cancelled from the count')

  const returnsPage = read('src/components/returns/Returns.tsx')
  const counted = returnsPage.match(/const isCountedReturn = useCallback\(\(ret: ReturnRow\) => (.+), \[\]\)/)
  assert.ok(counted, 'the page says which returns count')
  const counts = new Function('ret', `return ${counted[1].replace(/\(ret as \{ status\?: string \}\)/, 'ret')}`) as (ret: object) => boolean
  assert.deepEqual([{}, { status: 'completed', sale_cancelled: 0 }, { status: 'cancelled' }, { status: 'completed', sale_cancelled: 1 }].map((ret) => counts(ret)), [true, true, false, false],
    'a day counts neither a cancelled return nor a return whose sale was cancelled, as the totals do')
  assert.equal((returnsSurface.match(/<SaleCancelledTag ret=\{ret\} tr=\{tr\} \/>/g) || []).length, 2, 'the row says so, on a phone and on a computer')
  assert.match(returnsPage, /syncChannel\.channel === 'returns' \|\| syncChannel\.channel === 'sales'\) void loadStatsStrip\(\)/, 'cancelling a sale reloads the totals of the Returns page')
})

test('Part 552: report headers keep exactly four controls; hub tabs fit; branch merges', () => {
  // The plain report title shares one row with Filter, Show and the report's
  // export menu; the report is chosen from the one list above. View-specific mode and
  // history controls remain functional on the secondary rail below.
  for (const rel of REPORT_VIEW_FILES) {
    const src = read(rel)
    assert.ok(src.includes('<ReportFrame'), `${rel} renders inside a ReportFrame`)
    assert.ok(!/<ReportFrame[\s\S]{0,800}\bactions=\{/.test(src), `${rel} does not put a mixed action group in the four-control header`)
  }
  const hub = read('src/components/sales/ReportsHub.tsx')
  assert.ok(!/<Icon className="h-4 w-4" \/> \{label\}/.test(hub), 'ReportsHub no longer renders its own standalone section title row')
  const compoundTitle = hub.slice(hub.indexOf('const reportControlRow'), hub.indexOf('const viewProps'))
  assert.match(compoundTitle, /\{filtersButton\}[\s\S]*trh\('show', 'Show'\)/, 'the report title row contributes Filter and Show in order')
  assert.match(hub, /titleControl: wide \? undefined : reportControlRow/, 'every report receives the shared compound title')
  const frame = read('src/components/sales/reports/ReportFrame.tsx')
  assert.match(frame, /const exportButton = menuAction \? <span className="reports-frame-menu">\{menuAction\}<\/span> : null[\s\S]*\{titleControl\}\{slots\.exportSlot === undefined \? exportButton : null\}/, 'the last header control is only the report menu')
  assert.match(frame, /secondaryActions \? <ChipRail label=\{secondaryLabel\}>\{secondaryActions\}<\/ChipRail> : null/, 'mode and history controls remain on the secondary rail, the shared ChipRail')
  // The branch select rides the shared control row's filters slot, not its own line.
  assert.ok(/const filterRows: ReportFilterRow\[\] = \[\s*\.\.\.\(showsBranchHistoryFilter\(branchRows\) \? \[pickRow\('branch'/.test(hub), 'the branch filter is one of the filter rows')
  // Part 586: the selects no longer sit inline on wide screens at all -- they
  // are in the one filter menu at every width (user: "the various options
  // into filtermenu"), which is what gave the search box back its room. The
  // invariant that still matters is that they reach the user through the
  // shared ControlRow's menu rather than being dropped; reportsHub.test.ts
  // pins the "nothing is dropped at any tier" side of it.
  assert.ok(hub.includes('<ControlRow'), 'the hub renders the shared ControlRow')
  assert.ok(/rows=\{filterRows\}/.test(hub), 'the branch/status/method choices reach the user through the filter menu')

  // The hub tab row fits one row on phones: equal grid cells with complete,
  // wrapping labels, including Khmer, instead of hiding Reports with an
  // ellipsis or pushing it beyond the iPhone viewport.
  // Since Section 6 the strip is rendered by the shared HubSectionNav (every
  // hub gets the same phone treatment); the invariant is pinned there.
  const shell = read('src/components/sales/SalesHubPage.tsx')
  assert.ok(shell.includes('<HubSectionNav'), 'the Sales hub renders its tab strip through HubSectionNav')
  const nav = read('src/components/shared/HubSectionNav.tsx')
  assert.ok(nav.includes('className="hub-section-pills chip-rail-tall">'), 'the chip row is the shared ChipRail: viewport bounded and scrolling inside its own box (owner choice, 5 Oct 2026; pinned in chipRail.test.ts)')
  const sidebar = read('src/components/navigation/Sidebar.tsx')
  assert.ok(sidebar.includes('grid min-w-0 grid-cols-2'), 'inline mobile group children use two bounded columns')
  assert.ok(sidebar.includes('flex min-h-16 min-w-0 flex-col items-center justify-center'), 'mobile leaf tiles keep a 64px touch target with icon above title')
  assert.ok(sidebar.includes('<SectionIcon className="h-5 w-5 shrink-0" aria-hidden="true" />'), 'subpage icons stay decorative inside the mobile page-selection menu')
  assert.ok(sidebar.includes('<span className="min-w-0 max-w-full break-words text-center leading-tight">{sectionLabel(section)}</span>'), 'English and Khmer mobile leaf titles fully wrap instead of clipping')
  assert.ok(nav.includes('if (layered || visible.length <= 1) return <>{content}</>'), 'default mobile mode enters the stable keyed body directly, without another tile page')
})

test('Part 553/554: report sections render selected-currency money + a CSV export', () => {
  // Money now flows through the display-currency-aware fmtMoney (Part 554,
  // utils/reportMoney.ts) so a KHR fee never reads as "$0.00" and the
  // selected report currency is honored. Each section also offers an Export
  // action (user: "no actions to choose export etc"). Deeper reportMoney
  // behavior is pinned in tests/reportMoney.test.ts.
  for (const rel of REPORT_VIEW_FILES) {
    const src = read(rel)
    assert.ok(src.includes('fmtMoney('), `${rel} renders money via fmtMoney`)
    if (rel.endsWith('/SalesListReport.tsx')) {
      // Sales prepares a verified full-cohort document, then a fresh preview
      // button delegates CSV publication. Pin those real call sites rather
      // than requiring the old browse-page downloader to return.
      const assertSalesWiring = (source: string) => {
        assert.match(source, /const exporter = useSalesListExport\(/)
        assert.match(source, /const exportCsv = \(\) => \{ void exporter\.prepare\(\) \}/)
        assert.match(source, /exportMenuItems\(tr, p\.canExport, exportCsv, exportPrint,/)
        assert.match(source, /onClick=\{exporter\.csv\}/)
        // Owner, 13 Oct 2026: the receipt rows print 4 places, through the
        // same selected-currency rules (fmtRow = fmtBucketMoney ?? fmtMoney).
        assert.match(source, /const fmtRow = p\.fmtBucketMoney \?\? fmtMoney/)
        assert.match(source, /document: \(result\) => \([\s\S]*?language: language \|\| 'en', fmtMoney: fmtRow,/,
          'the completed document retains the selected-currency formatter')
        assert.doesNotMatch(source, /downloadCSV\(/, 'Sales must not publish its loaded browse page directly')
      }
      assertSalesWiring(src)
      for (const [from, to] of [
        ['void exporter.prepare()', 'void exporter.csv()'],
        ['onClick={exporter.csv}', 'onClick={() => {}}'],
        ["language: language || 'en', fmtMoney: fmtRow,", "language: language || 'en', fmtMoney: String,"],
      ]) {
        const broken = src.replace(from, to)
        assert.notEqual(broken, src, 'Sales wiring negative control must apply')
        assert.throws(() => assertSalesWiring(broken), 'a disconnected or currency-losing delegate must fail')
      }
    } else {
      assert.ok(src.includes('downloadCSV('), `${rel} exports CSV`)
    }
    assert.ok(src.includes('exportMenuItems('), `${rel} offers Export CSV / Print on its title row`)
  }
  // The hub threads its explicit report-currency fmtMoney into every view.
  const hub = read('src/components/sales/ReportsHub.tsx')
  assert.ok(/const viewProps[\s\S]{0,400}fmtMoney,/.test(hub), 'ReportsHub passes fmtMoney to the views')
  assert.ok(/const viewProps[\s\S]{0,400}fmtBucketMoney,/.test(hub), 'ReportsHub passes the 4-place split-row formatter to the views')
  assert.ok(hub.includes('displayCurrency: options.currency'), 'report currency is display-only and defaults independently to USD')
  assert.ok(!hub.includes("options.currency === 'setting'"), 'the removed App setting choice cannot remain active invisibly')
})

test('Sales CSV delegate executes with the frozen selected-currency formatter and canonical total', () => {
  const require = createRequire(import.meta.url)
  const source = read('src/components/sales/reports/salesListExport.ts')
  const doc = {
    filename: 'sales', rows: [{ revenue: 1.25 }], totals: { revenue: 2.5 },
    columns: [{ key: 'revenue', label: 'Revenue', kind: 'money', value: (row: { revenue: number }) => row.revenue }],
    fmtMoney: (usd: number) => `KHR ${(usd * 4000).toFixed(0)}`,
  }
  const executeCsv = (hookSource: string) => {
    const downloads: unknown[] = []
    const mod = { exports: {} as Record<string, any> }
    const compiled = transformSync(hookSource, { loader: 'ts', format: 'cjs' }).code
    new Function('require', 'module', 'exports', compiled)((id: string) => {
      if (id === 'react') return {
        useRef: (value: unknown) => ({ current: value }), useEffect: () => {},
        useState: () => [{ key: 'KHR', generation: 0, document: doc, current: () => true }, (state: { error?: unknown }) => { if (state.error) throw state.error }],
      }
      if (id.endsWith('/csv.ts')) return { downloadCSV: (name: string, rows: unknown) => downloads.push({ name, rows }) }
      if (id === './salesReportExport.ts') return require('../src/components/sales/reports/salesReportExport.ts')
      if (id.endsWith('/actorReadScope.ts')) return { captureActorReadScope: () => ({ authority: 'fixture' }) }
      // Preparation, actor capture and print are deliberately outside this
      // publication probe; salesListExport.test.ts executes their lifecycle.
      return {}
    }, mod, mod.exports)
    mod.exports.useSalesListExport({ key: 'KHR', query: {}, canExport: () => true, document: () => doc }).csv()
    assert.deepEqual(downloads, [{ name: 'sales.csv', rows: [{ Revenue: 'KHR 5000' }, { Revenue: 'KHR 10000' }] }],
      'real CSV hook uses display currency for both receipt and authoritative footer, not their row sum')
  }
  executeCsv(source)
  const rawUsd = source.replace('saleExportObjects(document, true)', 'saleExportObjects(document, false)')
  assert.notEqual(rawUsd, source, 'negative control must switch display values to raw USD')
  assert.throws(() => executeCsv(rawUsd), 'dropping selected-currency formatting must fail')
})

test('old bespoke stat surfaces are really gone (no zombie tile grids)', () => {
  assert.ok(!read('src/components/returns/Returns.tsx').includes('ReturnStatTile'), 'Returns tile grid removed')
  const inventory = read('src/components/inventory/Inventory.tsx')
  assert.ok(!inventory.includes('InventoryStatDetailModal'), 'Inventory stat drill modal removed')
  assert.ok(!inventory.includes("getReturns({ scope: 'all' })"), 'the all-rows client-side returns sum is gone (range endpoints instead)')
})

test('Part 560: StatsStrip owns one stable date/action row and a one-row preset rail', () => {
  // The shared strip owns the range surface for migrated data pages. It
  // delegates that surface to StatsRangeRow itself, so pages cannot drift by
  // composing another page-owned row beside it. Presets stay visible while
  // Stats is folded and scroll in one non-wrapping rail on narrow screens.
  const rangeRow = read('src/components/shared/StatsRangeRow.tsx')
  assert.ok(rangeRow.includes('<DateTimeRangePicker'), 'StatsRangeRow carries the shared Start→End picker')
  assert.ok(rangeRow.includes('STATS_PRESETS.map') && rangeRow.includes('<ChipRail label={presetLabel}'), 'presets are restored in a single scroll rail (the shared ChipRail: no wrap, overflow-x auto, pinned in chipRail.test.ts)')
  assert.ok(rangeRow.includes('<ChipRail label={rangeLabel') && rangeRow.includes('data-stats-range-controls'), 'date controls and presets never wrap: the scrolling layout is one ChipRail')
  const strip = read('src/components/shared/StatsStrip.tsx')
  assert.match(strip, /<StatsRangeRow range=\{range\} onRangeChange=\{onRangeChange\}/, 'StatsStrip owns the shared date row when its range contract is supplied')
  assert.ok(strip.includes('leading={statsTrigger}') && !strip.includes('statsOpen && range'), 'range stays visible beside Stats while cards are folded')
  assert.match(strip, /showTime=\{showTime\} continuous=\{continuous\} showPresets=\{showPresets\}/, 'StatsStrip forwards the clock, continuous interval and preset contract to the shared row')
  // Sales, Returns, and Expenses pass their one range state to StatsStrip and
  // no longer render a sibling StatsRangeRow. Inventory retains a separate
  // range surface for its mixed embedded/product modes and is not used as a
  // reason to pin the obsolete page-owned pattern onto migrated pages.
  for (const rel of [
    'src/components/sales/Sales.tsx',
    'src/components/returns/Returns.tsx',
    'src/components/fees/FeesPage.tsx',
  ]) {
    const src = read(rel)
    const statsAt = src.indexOf('<StatsStrip')
    assert.ok(statsAt >= 0, `${rel} renders StatsStrip`)
    const statsEnd = src.indexOf('\n      />', statsAt)
    assert.ok(statsEnd > statsAt, `${rel} closes its StatsStrip call at page indentation`)
    const statsCall = src.slice(statsAt, statsEnd + '\n      />'.length)
    assert.match(statsCall, /range=\{stripRange\}/, `${rel} gives StatsStrip the list/stats range`)
    assert.match(statsCall, /onRangeChange=\{setStripRange\}/, `${rel} lets StatsStrip change the shared range`)
    assert.doesNotMatch(src, /<StatsRangeRow[^>]*range=\{stripRange\}/, `${rel} must not restore a sibling page-owned range row`)
  }
})

test('preset buttons execute the shared date-only and timestamp range callbacks', () => {
  const require = createRequire(import.meta.url)
  const mod = { exports: {} as Record<string, any> }
  const compiled = transformSync(read('src/components/shared/StatsRangeRow.tsx'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  new Function('require', 'module', 'exports', compiled)((id: string) => {
    if (id.includes('DateTimeRangePicker')) return () => null
    if (id.includes('ChipRail')) return { __esModule: true, default: 'ChipRail', RailChip: 'RailChip' }
    if (id.includes('railFold')) return { useRailFolds: () => true }
    if (id.includes('statsStripPresets')) return require('../src/components/shared/statsStripPresets.ts')
    return require(id)
  }, mod, mod.exports)
  for (const showTime of [false, true]) {
    let changed: ReturnType<typeof statsPresetRange> | null = null
    const tree = mod.exports.default({ range: statsPresetRange('all'), t: (key: string) => key, showTime, onRangeChange: (value: ReturnType<typeof statsPresetRange>) => { changed = value } })
    assert.equal(tree.props.children[0].props.children.props.children[1].props.continuous, false, 'shared row does not silently change existing consumers')
    const continuousTree = mod.exports.default({ range: statsPresetRange('today'), t: (key: string) => key, showTime, continuous: true, onRangeChange: () => {} })
    assert.equal(continuousTree.props.children[0].props.children.props.children[1].props.continuous, true,'explicit continuous semantics reach the actual picker')
    const rail = tree.props.children[1]
    const buttons = rail.props.children
    assert.deepEqual(buttons.map((button: { key: string }) => button.key), STATS_PRESETS.map(({ id }) => id))
    for (const [index, { id }] of STATS_PRESETS.entries()) {
      buttons[index].props.onClick()
      const expected = statsPresetRange(id)
      assert.deepEqual(changed, showTime ? expected : { ...expected, startTime: '', endTime: '' }, `${id} applies canonical date/time endpoints`)
    }
  }
})

test('actual StatsStrip detail opts into guarded keyboard handling and a named scroll focus target', () => {
  const require = createRequire(import.meta.url)
  const ModalProbe = () => null
  const state: unknown[] = [true, 'keyboard-detail']
  let stateIndex = 0
  const mod = { exports: {} as Record<string, any> }
  const compiled = transformSync(read('src/components/shared/StatsStrip.tsx'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  new Function('require', 'module', 'exports', compiled)((id: string) => {
    if (id === 'react') return {
      useEffect: () => {},
      useState: (initial: unknown) => {
        const index = stateIndex++
        if (index >= state.length) state[index] = initial
        return [state[index], (next: unknown) => { state[index] = typeof next === 'function' ? next(state[index]) : next }]
      },
    }
    if (id === './Modal.tsx') return ModalProbe
    if (id === 'react/jsx-runtime' || id.includes('statsStripPresets')) return require(id === 'react/jsx-runtime' ? id : '../src/components/shared/statsStripPresets.ts')
    return () => null
  }, mod, mod.exports)
  const find = (node: any, matches: (element: any) => boolean): any => {
    if (!node || typeof node !== 'object') return null
    if (matches(node)) return node
    for (const child of [node.props?.children].flat(Infinity)) {
      const found = find(child, matches)
      if (found) return found
    }
    return null
  }
  const render = () => {
    stateIndex = 0
    return mod.exports.default({ cards: [{ key: 'keyboard-detail', label: 'Keyboard detail', value: '1', details: [{ label: 'Read-only amount', value: '$1.00' }] }], t: (key: string) => key })
  }
  const modal = find(render(), element => element.type === ModalProbe)
  assert.ok(modal, 'execute the actual open-card detail rather than a duplicated fixture component')
  assert.equal(modal.props.keyboard, true, 'Escape, Tab containment and focus return use the existing Modal contract')
  assert.equal(modal.props.unsavedChanges, 'read-only', 'detail closing cannot discard page work')
  const region = find(modal.props.children, element => element.props?.role === 'region')
  assert.equal(region?.props.tabIndex, 0, 'keyboard users can reach the long breakdown body after Close')
  assert.equal(region.props['aria-label'], 'Keyboard detail', 'the focus target is named by the actual stat')
  modal.props.onClose()
  assert.deepEqual(state, [true, null], 'closing clears only the selected detail; the stats strip remains open')
  assert.equal(find(render(), element => element.type === ModalProbe), null)
})

if (failed > 0) {
  console.error(`${failed} test(s) failed`)
  process.exit(1)
}
console.log('\nAll statsStrip tests passed')
