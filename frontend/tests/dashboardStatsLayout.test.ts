import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { withDashboardRangeScope } from '../src/api/dashboardTransport.ts'

const dashboard = readFileSync(new URL('../src/components/dashboard/Dashboard.tsx', import.meta.url), 'utf8')
const statsRangeRow = readFileSync(new URL('../src/components/shared/StatsRangeRow.tsx', import.meta.url), 'utf8')
const datePicker = readFileSync(new URL('../src/components/shared/DateTimeRangePicker.tsx', import.meta.url), 'utf8')
const mainCss = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8')
const transport = readFileSync(new URL('../src/api/dashboardTransport.ts', import.meta.url), 'utf8')
const compat = readFileSync(new URL('../../cloudflare/src/routes/compat.ts', import.meta.url), 'utf8')

assert.match(
  dashboard,
  /<StatsStrip[\s\S]{0,240}range=\{dashboardRange\}[\s\S]{0,120}onRangeChange=\{handleDashboardRangeChange\}/,
  'Dashboard delegates its Stats/date toolbar and preset rail to the shared StatsStrip API',
)
assert.doesNotMatch(
  dashboard,
  /<DateTimeRangePicker/,
  'Dashboard does not render a second page-owned date picker outside the shared Stats row',
)
assert.match(
  dashboard,
  /const dashboardRange = useMemo\(\(\) => resolveDashboardFilterRange\(filterPrefs\)[\s\S]{0,140}const customStart = dashboardRange.startDate[\s\S]{0,80}const customEnd = dashboardRange.endDate/,
  'the visible shared date range is derived from the canonical dashboard dates',
)
assert.match(
  dashboard,
  /const getCurrentDashboardRange = useCallback[\s\S]{0,180}\.\.\.rangeQuery/,
  'Dashboard requests use the same canonical dates shown by the shared range control',
)
assert.match(
  dashboard,
  /const rangeLabel = !customStart && !customEnd[\s\S]{0,180}dashboardRangeLabel\(dashboardRange\)/,
  'Dashboard export labels are derived from the same canonical dates, including All time',
)
assert.match(
  dashboard,
  /rangeActions=\{hasPermission\('dashboard_export'\)[\s\S]{0,300}className=\{toolbarIconButtonClassName\}[\s\S]{0,120}<Download className="h-5 w-5"/,
  'Export is a permission-gated icon-only shared toolbar action',
)
assert.doesNotMatch(
  dashboard,
  /<Download className="h-5 w-5"[^>]*\/>\s*\{exportLabel\}/,
  'Export has no duplicate visible text beside its icon',
)

assert.match(statsRangeRow, /data-stats-range-controls/, 'the shared control row exposes one stable toolbar surface')
assert.match(statsRangeRow, /<ChipRail label=\{rangeLabel/,'the scrolling Stats/date/action row is one shared rail that does not wrap')
assert.match(statsRangeRow, /data-date-presets/, 'date presets render with the control row')
assert.match(statsRangeRow, /<ChipRail label=\{presetLabel\} className=\{beside \? 'min-w-0 flex-1 basis-56' : 'mt-1'\} data-date-presets>/,'date presets remain one horizontally scrollable rail, the shared one')
assert.match(mainCss, /\.page-scroll[\s\S]{0,520}touch-action: pan-x pan-y/, 'the page scroll surface permits nested horizontal touch gestures')
assert.match(mainCss, /:where\(\.chip-rail\)[\s\S]{0,900}touch-action: manipulation/,'the shared rail pans natively on touch and leaves a vertical swipe to the page')
assert.match(
  datePicker,
  /const width = Math\.max\(0, Math\.min\(336, viewportWidth - margin \* 2\)\)[\s\S]*?const left = Math\.min\(Math\.max\(margin, preferredLeft\)[\s\S]*?createPortal\([\s\S]*?className="fixed[^"\n]*overflow-y-auto/,
  'the portaled picker popover is horizontally clamped and vertically scrollable inside the viewport',
)
assert.match(transport, /withDashboardRangeScope[\s\S]{0,420}rangeScope: 'all'/, 'dashboard transport marks explicit empty bounds as all-time')
assert.deepEqual(
  withDashboardRangeScope({ startDate: '', endDate: '', granularity: 'day' }),
  { startDate: '', endDate: '', granularity: 'day', rangeScope: 'all' },
  'explicit empty bounds carry an all-time scope marker through query serialization',
)
assert.deepEqual(withDashboardRangeScope({}), {}, 'legacy requests with missing dates do not opt into all-time')
assert.deepEqual(
  withDashboardRangeScope({ startDate: '2026-09-01', endDate: '' }),
  { startDate: '2026-09-01', endDate: '' },
  'partially specified legacy bounds are not broadened to all-time',
)
assert.match(compat, /const allTime = String\(query\.rangeScope \|\| ''\)[\s\S]*?query\.startDate === ''[\s\S]*?if \(allTime\)/, 'Worker range parsing keeps explicit all-time distinct from its Today fallback')
assert.match(compat, /if \(range\.allTime\) return '1 = 1'/, 'all-time dashboard summary queries omit the date predicate')
assert.match(compat, /localDateRangeClause\(`\$\{alias\}\.created_at`\), \.\.\.shiftWindowWhere\(alias, range\)\.clauses/, 'timed dashboard reads combine day bounds with the continuous interval')
assert.match(compat, /range\.allTime \? Promise\.resolve\(\{\}\) : getSalesTotalsWithoutLosses\(env, previousPeriodFilters\(filters\)\)/, 'all-time analytics does not invent a previous comparison period')
assert.match(dashboard, /if \(prefs\.rangeId === 'custom'\)[\s\S]{0,220}prefs\.customStart[\s\S]{0,220}statsPresetRange\(prefs\.rangeId\)/, 'saved named presets are recomputed while only custom ranges reuse stored dates')
assert.match(dashboard, /const rangeLabel = !customStart && !customEnd[\s\S]{0,100}translateOr\('all_time', 'All time'\)/, 'all-time exports use the same explicit All time label as the dashboard range')
assert.match(dashboard, /const buildDashboardExportContext = useCallback[\s\S]{0,900}rangeLabel/, 'dashboard export context receives the canonical range label')

console.log('PASS dashboard shared stats and range layout')
