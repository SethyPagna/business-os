// On a phone a report opens in a window over the Overview and closing returns to it (owner, 24 Dec). With more room it takes the
// Overview's place on the page (owner, 30 Dec: on a tablet the window hid the menu and the list of reports).
// Run: node tests/reportWindow.test.ts
import assert from 'node:assert/strict'
import { REPORT_STORAGE_KEYS } from '../src/components/sales/reports/reportModel.ts'
import { ACCOUNTS, closeButtons, inside, isDialog, listItems, nameOf, openReports, packs, reportTitle } from './reportsMountedKit.ts'
import type { MountedSurface } from './mountedComponentHarness.ts'

const en = packs.en
const dialogs = (surface: MountedSurface) => surface.findAll(isDialog)
const pageTitle = (surface: MountedSurface) => nameOf(surface.find((node) => node.tagName === 'H2', 'the page report title'))
const open = async (surface: MountedSurface, name: string) => surface.click(listItems(surface).find((node) => nameOf(node) === name)!)
const count = (calls: string[], name: string) => calls.filter((call) => call === name).length

for (const width of [800, 1024, 1279]) {
  const { harness, surface, calls } = await openReports(ACCOUNTS[0], width)
  try {
    await open(surface, en.rpt_payments)
    assert.equal(dialogs(surface).length, 0, `${width}: no window`)
    assert.equal(pageTitle(surface), en.rpt_payments, `${width}: the report stands on the page`)
    assert.ok(listItems(surface).some((node) => nameOf(node) === en.rpt_overview), `${width}: the list of reports stays`)
    assert.equal(count(calls, 'grouped'), 1, `${width}: the report is read once`)
    await open(surface, en.rpt_overview)
    assert.equal(pageTitle(surface), en.rpt_overview, `${width}: one press leads back`)
  } finally {
    await harness.close()
  }
}

for (const width of [360, 767]) {
  const { harness, surface, calls } = await openReports(ACCOUNTS[0], width)
  try {
    assert.equal(dialogs(surface).length, 0, `${width}: no window at first`)
    await open(surface, en.rpt_payments)
    assert.equal(dialogs(surface).length, 1, `${width}: a press opens one window`)
    assert.equal(reportTitle(surface), en.rpt_payments)
    assert.equal(pageTitle(surface), en.rpt_overview, `${width}: the Overview stays behind it`)
    assert.equal(count(calls, 'grouped'), 1, `${width}: the report is read when it opens`)
    await surface.click(closeButtons(surface)[0])
    assert.equal(dialogs(surface).length, 0, `${width}: close returns to the Overview`)
    assert.equal(pageTitle(surface), en.rpt_overview)
    assert.equal(count(calls, 'overview'), 1, `${width}: the Overview is not read again`)
  } finally {
    await harness.close()
  }
}

// A report that can be searched keeps its search box and filters inside the window.
{
  const { harness, surface } = await openReports(ACCOUNTS[0], 390)
  try {
    await open(surface, en.rpt_sales_list)
    const inWindow = (predicate: Parameters<MountedSurface['findAll']>[0]) => surface.findAll((node) => predicate(node) && inside(node, isDialog))
    assert.equal(inWindow((node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'search').length, 1, 'the search box is in the window')
    assert.equal(inWindow((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.filters).length, 1, 'Filters is in the window')
    assert.equal(inWindow((node) => node.tagName === 'BUTTON' && nameOf(node) === en.last_year).length, 1, 'the time presets are in the window')
  } finally {
    await harness.close()
  }
}

// A stored report opens in the window; the Overview behind is read only once it is shown.
{
  const { harness, surface, calls } = await openReports(ACCOUNTS[0], 390, { localStorage: { [REPORT_STORAGE_KEYS.view]: JSON.stringify('returns') } })
  try {
    assert.equal(reportTitle(surface), en.returns)
    assert.equal(count(calls, 'overview'), 0, 'first paint reads what it read before: the stored report only')
    await surface.click(closeButtons(surface)[0])
    assert.equal(pageTitle(surface), en.rpt_overview)
    assert.equal(count(calls, 'overview'), 1)
  } finally {
    await harness.close()
  }
}

// What may close the window: its X, a press on the page or its own backdrop, Escape and Back with nothing above it.
const { reportWindowShouldClose } = await import('../src/components/sales/reports/reportWindowClose.ts')
const node = (name: string, children: unknown[] = []) => ({ name, contains(target: unknown): boolean { return target === this || children.includes(target) } })
const onPage = node('page control')
const appRoot = node('root', [onPage])
const backdrop = node('backdrop')
const panel = { ...node('panel'), parentElement: backdrop }
const elsewhere = node('a menu or a row detail drawn outside the app')
const ctx = { appRoot, panel, layerAbove: false, historyState: null as unknown }
const allows = (type: string, target: unknown, extra: Partial<typeof ctx> = {}) => reportWindowShouldClose({ type, target }, { ...ctx, ...extra })
assert.equal(allows('click', null), true, 'the X closes it')
assert.equal(allows('mousedown', onPage), true, 'a press on the page behind closes it')
assert.equal(allows('touchstart', backdrop), true, 'a press on its own backdrop closes it')
assert.equal(allows('mousedown', elsewhere), false, 'a press in a menu, a row detail or an export preview above it does not')
assert.equal(allows('keydown', null), true, 'Escape closes it when nothing is above it')
assert.equal(allows('keydown', null, { layerAbove: true }), false, 'Escape closes the layer above first')
assert.equal(allows('popstate', null), true, 'the browser Back button closes it')
assert.equal(allows('popstate', null, { historyState: { __businessOsFold: true } }), false, 'closing a row detail steps back to the window entry, which keeps the window open')
assert.equal(reportWindowShouldClose(undefined, ctx), true)

console.log('PASS report window below 1280: opens over the Overview, closes back to it, survives layers above it')
