// The Reports hub's page order and the compact fold-away filter card, from
// the owner's old-POS reference (Sep 5 2026, screenshots #3 / #4): filters
// first, results second, nothing above the filters; once SHOW is pressed the
// filter panel collapses behind a handle and the results take the screen.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => fs.readFileSync(path.join(rootPath, rel), 'utf8')
const hub = read('src/components/sales/ReportsHub.tsx')
const overview = read('src/components/sales/reports/OverviewReport.tsx')
const render = hub.slice(hub.lastIndexOf('  return ('))

// Order on the page: controls, then exactly one selected report body.
const at = (needle: string) => {
  const i = render.indexOf(needle)
  assert.ok(i >= 0, `render block contains ${needle}`)
  return i
}
const controls = at(' : stackedControls}')
const body = at('{body}')
assert.ok(controls < body, 'controls come before the report')
assert.match(hub, /view\.id === 'shift' \? <ShiftReport/, 'Shift is selectable through the same report switch')
assert.doesNotMatch(hub, /CurrentShiftSummary|ShiftHistoryPanel/, 'no shift overview is appended beneath every report')

// The one report list sits between the controls and the report; the Overview repeats no choices and no prose summary.
assert.match(hub, /\{reportList\}\s*<\/>/, 'the report list closes the stacked controls')
assert.ok(controls < body, 'the report list is above the report')
const overviewRender = overview.slice(overview.lastIndexOf('  return ('))
assert.doesNotMatch(overview, /ChipRail/, 'the Overview holds no second list of reports')
assert.doesNotMatch(overviewRender, /summary=\{|summaryNote=/, 'Overview does not render the redundant summary prose')

// Compact tier: Show folds only the date/search card. The report list, the title,
// Filters and Show stay.
assert.match(hub, /const \[controlsFolded, setControlsFolded\] = useState\(false\)/, 'the card starts open')
assert.match(hub, /if \(compact\) setControlsFolded\(true\)/, 'Show folds the compact date card')
assert.match(hub, /\{compact \? \(controlsFolded \? foldedControls : \(/, 'only the compact tier folds')
const folded = hub.slice(hub.indexOf('const foldedControls'), hub.indexOf('  return (', hub.indexOf('const foldedControls')))
assert.match(folded, /className="reports-mobile-controls"/, 'the folded line keeps the sticky card chrome')
assert.match(folded, /aria-expanded=\{false\}/)
assert.match(folded, /onClick=\{\(\) => setControlsFolded\(false\)\}/, 'the handle unfolds')
assert.match(folded, /rangeSubtitle\(filters, trh\)/, 'and the range, through the shared subtitle helper')
assert.doesNotMatch(folded, /view\.labelKey|\{filtersButton\}/, 'the folded date handle does not duplicate the active title or Filters')
// The fold shrinks the content, never the tap area: 44px like the rest of
// the compact tier (a2 measured 18-20px targets on the first cut, Sep 6 2026).
assert.match(folded, /<button\s+type="button"\s+className="flex min-h-\[44px\] min-w-0 flex-1/, 'the handle keeps a 44px tap height')
assert.match(hub, /import \{[^}]*rangeSubtitle[^}]*\} from '\.\/reports\/reportTypes\.ts'/)

const reportControl = hub.slice(hub.indexOf('const reportControlRow'), hub.indexOf('const viewProps'))
assert.match(hub, /const views = useMemo\(\(\) => visibleReportViews\(perms, reportScope\), \[perms, reportScope\]\)/, 'report views remain derived from effective permissions (and the branch rows, for the Branches report)')
assert.match(hub, /views\.map\(\(v\) => \(\s*<RailChip key=\{v\.id\}/, 'the list offers every permission-scoped view and its translated label')
assert.match(reportControl, /\{filtersButton\}[\s\S]*trh\('show', 'Show'\)/, 'Filters and Show are in one ordered row')
assert.match(hub, /titleControl: wide \? undefined : reportControlRow/, 'all report types receive that same row')
const frameSource = read('src/components/sales/reports/ReportFrame.tsx')
assert.doesNotMatch(
  frameSource,
  /import InfoHint|infoHint=\{/,
  'the removed report Info trigger does not return beside the selected report option',
)
assert.doesNotMatch(frameSource, /count=\{count\}/, 'result counts stay out of the four-control report header')
assert.match(frameSource, /const exportButton = menuAction \? <span className="reports-frame-menu">\{menuAction\}<\/span> : null[\s\S]*\{titleControl\}\{slots\.exportSlot === undefined \? exportButton : null\}/, 'the page controls and the report menu occupy the header action slot')
assert.match(frameSource, /secondaryActions \? <ChipRail label=\{secondaryLabel\}>\{secondaryActions\}<\/ChipRail> : null/, 'mode chips and Shift History move to the secondary rail, which is the shared ChipRail')
assert.match(frameSource, /title=\{title\}/)

// Between a phone and 1280 px: search, dates and quick ranges in one short row that stays in sight (owner, 30 Dec: more room for the report).
assert.match(hub, /reports-desktop-controls report-segment">\s*\{searchInput \? <div className="reports-desktop-search">\{searchInput\}<\/div> : null\}\s*\{rangePicker\}\s*\{presetControls\}\s*<\/div>/)
assert.equal((hub.match(/\{presetControls\}/g) || []).length, 3, 'both stacked tiers and the report window offer the same presets')
assert.match(hub, /showQuickRanges=\{false\}/, 'the picker does not repeat the external preset rail')

// Both packs carry the handle's label.
const en = JSON.parse(read('src/lang/en.json')) as Record<string, string>
const km = JSON.parse(read('src/lang/km.json')) as Record<string, string>
assert.equal(en.show_filters, 'Show filters')
assert.ok(km.show_filters && km.show_filters.trim(), 'km.json carries show_filters')

console.log('PASS report hub layout order')
