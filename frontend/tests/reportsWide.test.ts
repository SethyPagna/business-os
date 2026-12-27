// From 1280 px Reports has two sides: the controls at the left and the report at the right (owner, 24 Dec).
// Run: node tests/reportsWide.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { visibleReportViews } from '../src/components/sales/reports/reportModel.ts'
import { STATS_PRESETS } from '../src/components/shared/statsStripPresets.ts'
import { ACCOUNTS, inside, isDialog, listItems, nameOf, openReports, packs, reportTitle } from './reportsMountedKit.ts'
import { propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const sides = (surface: MountedSurface) => surface.findAll((node) => node.hasAttribute('data-reports-side'))
const within = (surface: MountedSurface, attribute: string, tag: string) => surface.findAll((node) => node.tagName === tag && inside(node, (parent) => parent.hasAttribute(attribute)))
const presets = (surface: MountedSurface) => within(surface, 'data-reports-side-presets', 'BUTTON')
const rowNames = (surface: MountedSurface) => surface.findAll((node) => node.hasAttribute('data-reports-side-row')).map((row) => nameOf(row.firstChild as MemoryNode))
const exportIn = (surface: MountedSurface, attribute: string) => within(surface, attribute, 'BUTTON').filter((node) => node.className.includes('reports-export-trigger'))
const press = async (surface: MountedSurface, name: string) => surface.click(listItems(surface).find((node) => nameOf(node) === name)!)

for (const language of ['en', 'km']) {
  const words = packs[language]
  const { harness, surface, calls } = await openReports(ACCOUNTS[0], 1440, { language })
  try {
    assert.equal(sides(surface).length, 1, `${language}: one controls side`)
    assert.deepEqual(listItems(surface).map(nameOf), visibleReportViews(ACCOUNTS[0].perms).map((view) => words[view.labelKey] || view.fallback), `${language}: the same list as everywhere`)
    assert.equal(surface.findAll((node) => node.hasAttribute('data-chip-rail') && node.hasAttribute('data-reports-list')).length, 0, 'the list is not drawn a second time as chips')
    assert.equal(surface.findAll((node) => node.tagName === 'BUTTON' && (nameOf(node) === words.show || node.getAttribute('aria-label') === words.filters)).length, 0, `${language}: no Show and no Filters button`)

    const first = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'this_month', 'last_month']
    assert.deepEqual(presets(surface).map(nameOf), [...first.map((key) => words[key]), words.rpt_more_ranges], `${language}: six presets and More ranges`)
    const more = () => presets(surface).find((node) => nameOf(node) === words.rpt_more_ranges)!
    await surface.click(more())
    assert.equal(presets(surface).length, STATS_PRESETS.length + 1, `${language}: More ranges opens the other nine`)
    await surface.click(presets(surface).find((node) => nameOf(node) === words.last_year)!)
    await surface.click(more())
    assert.equal(presets(surface).length, STATS_PRESETS.length + 1, `${language}: it stays open while the chosen range is one of the nine`)
    assert.equal(propsOf(presets(surface).find((node) => nameOf(node) === words.last_year)!)['aria-pressed'], true)

    assert.deepEqual(rowNames(surface), [words.branch, words.status, words.payment_method, words.display, words.rpt_currency], `${language}: the Overview's filters, name then value`)
    assert.equal(exportIn(surface, 'data-reports-side').length, 1, `${language}: Export at the foot of the side`)
    assert.equal(exportIn(surface, 'data-reports-report').length, 0, `${language}: and only there`)

    await press(surface, words.products)
    assert.equal(surface.findAll(isDialog).length, 0, `${language}: a report shows in the report side, not in a window`)
    assert.equal(reportTitle(surface), words.products)
    assert.equal(calls.filter((call) => call === 'grouped').length, 1, 'read when chosen')
    const columns = within(surface, 'data-reports-report', 'BUTTON').filter((node) => node.getAttribute('title') === words.columns)
    assert.equal(columns.length, 1, `${language}: the column menu is in the report side`)
    assert.ok(inside(columns[0], (parent) => parent.className.includes('reports-frame-header')), `${language}: at the right of the report title`)
    assert.equal(propsOf(listItems(surface).find((node) => nameOf(node) === words.products)!)['aria-current'], 'page', 'the chosen report is marked')

    await press(surface, words.returns)
    assert.deepEqual(rowNames(surface), [words.branch, words.display, words.rpt_currency], `${language}: only the filters this report uses`)
  } finally {
    await harness.close()
  }
}

for (const account of ACCOUNTS.slice(1)) {
  const { harness, surface, calls } = await openReports(account, 1280)
  try {
    assert.equal(sides(surface).length, 1, `${account.name}: two sides from 1280`)
    assert.deepEqual(listItems(surface).map(nameOf), visibleReportViews(account.perms, { branchComparison: account.branches > 1 }).map((view) => packs.en[view.labelKey] || view.fallback), `${account.name}: list`)
    assert.equal(exportIn(surface, 'data-reports-side').length, account.canExport ? 1 : 0, `${account.name}: Export only with permission`)
    assert.equal(rowNames(surface).includes(packs.en.branch), account.branches > 1, `${account.name}: Branch only with more than one branch`)
    assert.deepEqual([...new Set(calls)].sort(), ['branches', 'overview'], `${account.name}: first paint reads are unchanged`)
  } finally {
    await harness.close()
  }
}

{
  const { harness, surface } = await openReports(ACCOUNTS[0], 1279)
  try {
    assert.equal(sides(surface).length, 0, '1279 is still stacked')
  } finally {
    await harness.close()
  }
}

// Turning a tablet or resizing a window across 1280 keeps the report as it is: nothing is read again.
{
  const { harness, surface, calls, resize } = await openReports(ACCOUNTS[0], 1440)
  try {
    await resize(1100)
    assert.equal(sides(surface).length, 0, 'stacked after narrowing')
    await resize(1440)
    assert.equal(sides(surface).length, 1, 'two sides again')
    assert.equal(calls.filter((call) => call === 'overview').length, 1, 'the Overview stayed mounted')
  } finally {
    await harness.close()
  }
}

// The side's look: 272 px, stays in place, scrolls inside itself; presets 28 px with a mouse and 12 px text.
const css = fs.readFileSync(new URL('../src/components/sales/reports/reports-surface.css', import.meta.url), 'utf8')
const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.[\]()]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
assert.match(rule('[data-reports-hub][data-reports-wide]'), /grid-template-columns:\s*272px minmax\(0, 1fr\)/)
assert.match(rule('.reports-side'), /position:\s*sticky/)
assert.match(rule('.reports-side'), /max-height:/)
assert.match(rule('.reports-side-scroll'), /overflow-y:\s*auto/)
assert.match(rule('.reports-side-preset'), /height:\s*32px/, 'touch')
assert.match(rule('.reports-side-preset'), /font-size:\s*12px/)
assert.match(css, /@media \(pointer: fine\)\s*\{\s*\.reports-side-preset\s*\{[^}]*height:\s*28px/, '28 px with a mouse')
assert.match(rule('.reports-wide .reports-overview-statement'), /max-width:\s*44rem;\s*margin-inline:\s*0/, 'the Overview table sits at the left edge')
assert.match(rule('.reports-wide .reports-overview-statement table'), /width:\s*100%/, 'and fills that width')

// The row around each filter is drawn here, the choices are the shared list: the row keeps FilterMenu's look.
const rows = fs.readFileSync(new URL('../src/components/sales/reports/ReportFilterRows.tsx', import.meta.url), 'utf8')
const shared = fs.readFileSync(new URL('../src/components/shared/FilterMenu.tsx', import.meta.url), 'utf8')
for (const piece of [
  'grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-2 gap-y-1 rounded-xl px-2 py-1 ring-1',
  'col-start-1 row-start-1 min-w-0 break-words py-1.5 text-xs font-semibold',
  'col-start-2 row-start-1 flex min-h-8 w-full min-w-0 items-center justify-between gap-1.5 rounded-lg border',
]) assert.ok(shared.includes(piece) && rows.includes(piece), `the filter row matches the shared one: ${piece}`)

console.log('PASS reports two sides from 1280: one list, presets, filters, export, no window, stacked below')
