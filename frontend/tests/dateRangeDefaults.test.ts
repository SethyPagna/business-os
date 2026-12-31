import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { transformSync } from 'esbuild'
import ts from 'typescript'
import { STATS_PRESETS, statsPresetRange } from '../src/components/shared/statsStripPresets.ts'
import { buildInventoryProductsSearchParams } from '../src/components/inventory/inventoryProductsQuery.ts'
import { withDashboardRangeScope } from '../src/api/dashboardTransport.ts'
import { buildQueryString } from '../src/api/query.ts'
import { feeRangeParams } from '../src/api/feesTransport.ts'
import { returnRangeParams } from '../src/api/returnsReadTransport.ts'
import { buildAuditRequestParams, initialAuditViewState } from '../src/utils/auditLogView.ts'
import { continuousRangeParams } from '../src/utils/continuousRangeParams.ts'
import { invoiceRangeParams } from '../src/utils/invoiceRangeParams.ts'
import { picksParam } from '../src/utils/filterPicks.ts'

// Execute the production initializers, preference functions and request
// expressions. No duplicate date-policy implementation lives in the fixture.
const read = (file: string) => readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
const parse = (source: string) => ts.createSourceFile('fixture.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function find(source: string, predicate: (node: ts.Node) => boolean): ts.Node[] {
  const found: ts.Node[] = []
  const visit = (node: ts.Node) => { if (predicate(node)) found.push(node); ts.forEachChild(node, visit) }
  visit(parse(source))
  return found
}
function variable(source: string, name: string): string {
  const node = find(source, (node) => ts.isVariableDeclaration(node) && node.name.getText() === name)[0] as ts.VariableDeclaration
  assert.ok(node?.initializer, `production variable ${name} exists`)
  return node.initializer.getText()
}
function fn(source: string, name: string): string {
  const node = find(source, (node) => ts.isFunctionDeclaration(node) && node.name?.text === name)[0]
  assert.ok(node, `production function ${name} exists`)
  return node.getText()
}
function evaluate(code: string, context: Record<string, unknown> = {}) {
  const compiled = transformSync(`return (${code})`, { loader: 'tsx', format: 'cjs' }).code
  return new Function(...Object.keys(context), compiled)(...Object.values(context))
}
function requestArgs(source: string, callee: string): string[] {
  return find(source, (node) => ts.isCallExpression(node) && node.expression.getText().endsWith(callee))
    .map((node) => (node as ts.CallExpression).arguments[0].getText())
}
function stateCell(source: string, stateName: string, context: Record<string, unknown> = {}) {
  let current: any
  const useState = (initializer: any) => {
    current = typeof initializer === 'function' ? initializer() : initializer
    return [current, (next: any) => { current = typeof next === 'function' ? next(current) : next }]
  }
  const [initial, set] = evaluate(variable(source, stateName), { useState, ...context })
  return { initial, set, current: () => current }
}
function jsxHandler(source: string, attributeName: string, contains: string): string {
  for (const candidate of find(source, (node) => ts.isJsxAttribute(node) && node.name.getText() === attributeName)) {
    const attribute = candidate as ts.JsxAttribute
    if (!attribute.initializer || !ts.isJsxExpression(attribute.initializer) || !attribute.initializer.expression) continue
    const expression = attribute.initializer.expression
    const declaration = ts.isIdentifier(expression)
      ? find(source, (node) => ts.isVariableDeclaration(node) && node.name.getText() === expression.getText())[0] as ts.VariableDeclaration | undefined
      : undefined
    const handler = declaration?.initializer?.getText() || expression.getText()
    if (handler.includes(contains)) return handler
  }
  throw new Error(`production ${attributeName} handler containing ${contains} exists`)
}
const hooks = { useMemo: (fn: () => unknown) => fn(), useCallback: (fn: unknown) => fn }
let now = new Date(2026, 8, 11, 12)
const preset = (id: Parameters<typeof statsPresetRange>[0]) => statsPresetRange(id, now)
const dashboard = read('dashboard/Dashboard.tsx')
const store = new Map<string, string>()
const storageReads: string[] = []
const windowMock = { localStorage: {
  getItem: (key: string) => { storageReads.push(key); return store.get(key) ?? null },
  setItem: (key: string, value: string) => { store.set(key, value) },
} }
const helperNames = ['getDashboardFilterStorageKey', 'todayDashboardFilterPrefs', 'validDashboardCustomDates',
  'readDashboardFilterPrefs', 'normalizeDashboardRangeId', 'resolveDashboardFilterRange', 'dashboardPrefsForSelection']
const helperCode = transformSync(`${helperNames.map((name) => fn(dashboard, name)).join('\n')}; return { ${helperNames.join(',')} }`, { loader: 'ts', format: 'cjs' }).code
const { dashboardRangeQuery } = await import('../src/components/dashboard/dashboardRange.ts')
const helpers = new Function('window', 'DASHBOARD_FILTER_STORAGE_PREFIX', 'statsPresetRange', 'todayStr', 'dashboardRangeQuery', 'STATS_PRESETS', helperCode)(
  windowMock, 'bos_dashboard_filters:', preset, () => preset('today').startDate, dashboardRangeQuery, STATS_PRESETS,
)
const key = helpers.getDashboardFilterStorageKey({ id: 17 })
const day1 = '2026-09-11'
const day2 = '2026-09-12'
const expectDates = (range: any, start: string, end = start) => {
  assert.equal(range.startDate, start)
  assert.equal(range.endDate, end)
}
const persistence = find(dashboard, (node) => ts.isCallExpression(node) && node.expression.getText() === 'useEffect'
  && node.arguments[0]?.getText().includes('JSON.stringify(filterPrefs)'))[0] as ts.CallExpression
assert.ok(persistence, 'production account preference persistence effect exists')
function persist(prefs: unknown, storageKey = key) {
  evaluate(persistence.arguments[0].getText(), { window: windowMock, filterPrefs: prefs, dashboardFilterStorageKey: storageKey })()
}
function selectDashboard(range: unknown, source?: string) {
  let state: any
  evaluate(variable(dashboard, 'handleDashboardRangeChange'), {
    ...hooks, dashboardPrefsForSelection: helpers.dashboardPrefsForSelection,
    dashboardFilterStorageKey: key, setFilterSelection: (next: unknown) => { state = next },
  })(range, source)
  assert.equal(state.storageKey, key)
  return state.prefs
}
function reload() { return helpers.readDashboardFilterPrefs(key) }
const invalidPrefs = [null, 'broken json', '{}', '[]', 'null', '{"rangeId":"invalid"}',
  '{"rangeId":"90d"}', '{"rangeId":"custom","customStart":"","customEnd":""}',
  '{"rangeId":"all"}', '{"rangeId":"custom","customStart":"2026-09-11","customEnd":"2026-09-11"}',
  '{"version":3,"rangeId":"all"}', '{"version":2,"rangeId":"custom","customStart":"2026-02-30","customEnd":"2026-03-01"}',
  '{"version":2,"rangeId":"custom","customStart":"2026-09-12","customEnd":"2026-09-11"}',
  '{"version":2,"rangeId":"custom","customStart":"2026-09-11","customEnd":""}',
  '{"version":2,"rangeId":"custom","customStart":"2026-9-11","customEnd":"2026-09-11"}']
for (const raw of invalidPrefs) {
  now = new Date(2026, 8, 11, 12)
  store.clear()
  if (raw !== null) store.set(key, raw)
  const prefs = reload()
  assert.equal(prefs.rangeId, 'today', String(raw))
  expectDates(helpers.resolveDashboardFilterRange(prefs), day1)
  persist(prefs)
  assert.equal(JSON.parse(store.get(key)!).rangeId, 'today', 'automatic Today is never serialized as custom')
  now = new Date(2026, 8, 12, 12)
  expectDates(helpers.resolveDashboardFilterRange(reload()), day2)
}
for (const rangeId of ['today', 'yesterday', '7d', '30d', 'week', 'month', 'year', 'all'] as const) {
  now = new Date(2026, 8, 11, 12)
  persist(selectDashboard(preset(rangeId), rangeId))
  now = new Date(2026, 8, 12, 12)
  const prefs = reload()
  assert.equal(prefs.rangeId, rangeId)
  assert.deepEqual(helpers.resolveDashboardFilterRange(prefs), { ...preset(rangeId), startTime: '', endTime: '' })
}
// An explicit fixed custom day equal to Today must NOT become relative.
now = new Date(2026, 8, 11, 12)
persist(selectDashboard(preset('today'), 'custom'))
now = new Date(2026, 8, 12, 12)
assert.equal(reload().rangeId, 'custom')
expectDates(helpers.resolveDashboardFilterRange(reload()), day1)
assert.equal(helpers.dashboardPrefsForSelection({ startDate: '', endDate: '' }, 'custom'), null)
assert.equal(helpers.dashboardPrefsForSelection({ startDate: '2026-02-30', endDate: '2026-03-01' }), null)
// A trusted legacy named selection retains identity through migration, while
// equal dates cannot collapse a named Month into a rolling 30-day selection.
store.set(key, JSON.stringify({ rangeId: 'month', customStart: '', customEnd: '' }))
persist(reload())
assert.equal(reload().rangeId, 'month')
now = new Date(2026, 3, 30, 12)
assert.deepEqual(preset('month'), preset('30d'))
persist(selectDashboard(preset('month'), 'month'))
now = new Date(2026, 4, 1, 12)
expectDates(helpers.resolveDashboardFilterRange(reload()), '2026-05-01')
store.set('bos_dashboard_filters:last', JSON.stringify({ version: 2, rangeId: 'all' }))
store.set('bos_dashboard_filters:guest', JSON.stringify({ version: 2, rangeId: 'all' }))
storageReads.length = 0
assert.equal(helpers.readDashboardFilterPrefs(helpers.getDashboardFilterStorageKey({ id: 18 })).rangeId, 'today')
assert.equal(helpers.readDashboardFilterPrefs(helpers.getDashboardFilterStorageKey(null)).rangeId, 'today')
assert.deepEqual(storageReads, ['bos_dashboard_filters:18'], 'no unowned fallback or guest preference is read')
const currentAccountPrefs = evaluate(variable(dashboard, 'filterPrefs'), {
  filterSelection: { storageKey: key, prefs: { version: 2, rangeId: 'all' } },
  dashboardFilterStorageKey: 'bos_dashboard_filters:18', initialFilterPrefs: helpers.todayDashboardFilterPrefs(),
})
assert.equal(currentAccountPrefs.rangeId, 'today', 'account change masks previous selection before effects')
console.log('PASS Dashboard preference validation, account isolation, and two-business-day round trips')

const pages = [
  ['sales/Sales.tsx', '[stripRange, setStripRange]'],
  ['returns/Returns.tsx', '[stripRange, setStripRange]'],
  ['fees/FeesPage.tsx', '[stripRange, setStripRange]'],
  ['branches/BranchesHubPage.tsx', '[sharedDateRange, setSharedDateRange]'],
  ['branches/Branches.tsx', '[localBranchDateRange, setLocalBranchDateRange]'],
  ['inventory/Inventory.tsx', '[localStripRange, setLocalStripRange]'],
] as const
for (const [file, stateName] of pages) {
  now = new Date(2026, 8, 11, 12)
  let current: any
  const useState = (init: () => unknown) => { current = init(); return [current, (next: unknown) => { current = next }] }
  const [, select] = evaluate(variable(read(file), stateName), { useTodayRange: () => useState(() => preset('today')) })
  expectDates(current, day1)
  select(preset('all'))
  expectDates(current, '')
}

// Evaluate the actual first request expressions with the selected production
// state. URL serialization proves All time drops both bounds in list APIs.
const common = { search: '', debouncedSearch: '', typeFilter: 'all', scope: 'customer', branchFilter: '',
  page: 1, pageSize: 20, exportPage: 1, exportPageSize: 500, transferPage: 1, transferPageSize: 20, transferFromFilter: 'all', transferToFilter: 'all', showConsolidationTransfers: false,
  deferredSearch: '', searchMode: 'auto', productsPage: 1, productsPageSize: 20, typeParam: undefined, branchParam: undefined }

// Secondary list/report surfaces execute the same Today policy on first
// render. Each request expression below is production code evaluated with a
// fixed business-day helper; clear/custom controls and paging cursors are
// exercised separately so a default correction cannot erase those paths.
function todayPair(file: string, fromState: string, toState: string) {
  const source = read(file)
  const initialToday = evaluate(variable(source, 'initialToday'), { todayStr: () => day1 })
  assert.equal(initialToday, day1, `${file} gets Today from the business calendar helper`)
  const from = stateCell(source, fromState, { initialToday })
  const to = stateCell(source, toState, { initialToday })
  assert.equal(from.initial, day1, `${file} start initializer is Today`)
  assert.equal(to.initial, day1, `${file} end initializer is Today`)
  return { source, from: from.initial, to: to.initial }
}

const stockLedger = todayPair('products/StockChangeSection.tsx', '[startDate, setStartDate]', '[endDate, setEndDate]')
// the interactive list reads through the pager (StockLedgerPager), which takes the server filter as one 'scope' object
const stockLedgerRequest = evaluate(variable(stockLedger.source, 'scope'), {
  view: 'all', page: 1, PAGE_SIZE: 20, debouncedSearch: '', branchId: 0,
  startDate: stockLedger.from, endDate: stockLedger.to, startTime: '', endTime: '', supplierId: 0,
})
assert.deepEqual([stockLedgerRequest.startDate, stockLedgerRequest.endDate], [day1, day1])

const products = read('products/Products.tsx')
const productQuery = evaluate(variable(products, 'productQuery'), {
  productPage: 1, productPageSize: 20, cleanedSearchQuery: '', searchMode: 'AND',
  catFilter: new Set(), brandFilter: new Set(), supplierFilter: new Set(), unitFilter: '',
  branchFilter: 'all', effectiveStockState: 'all', groupFilter: 'all', initialFilter: 'all',
  issueFilter: 'all', promoFilter: 'all', mergedFilter: 'all', productSortDirection: 'name_asc',
  // G37: the search part of the request comes from productSearchRequest();
  // an empty search yields no params at all.
  productSearchParamsKey: '{}', searchLabelRef: { current: {} },
})
// The same request with a ranked search swaps the text for ranked ids and
// still carries no date window.
const rankedProductQuery = evaluate(variable(products, 'productQuery'), {
  productPage: 1, productPageSize: 20, cleanedSearchQuery: 'pallet', searchMode: 'AND',
  catFilter: new Set(), brandFilter: new Set(), supplierFilter: new Set(), unitFilter: '',
  branchFilter: 'all', effectiveStockState: 'all', groupFilter: 'all', initialFilter: 'all',
  issueFilter: 'all', promoFilter: 'all', mergedFilter: 'all', productSortDirection: 'name_asc',
  productSearchParamsKey: JSON.stringify({ rankIds: '7,3', rankTiers: '0,1' }), searchLabelRef: { current: {} },
})
assert.equal(rankedProductQuery.rankIds, '7,3', 'a ranked Products search sends the ranked ids')
assert.ok(!('query' in rankedProductQuery), 'a ranked Products search does not also send the text')
assert.ok(!('batchDateFrom' in rankedProductQuery) && !('batchDateTo' in rankedProductQuery), 'a ranked Products search stays all-time')
const productRequest = evaluate(requestArgs(products, 'searchProducts').at(-1)!, { productQuery })
assert.ok(!('batchDateFrom' in productRequest), 'Products catalog request is all-time, not Today-scoped')
assert.ok(!('batchDateTo' in productRequest), 'Products catalog request carries no received-date upper bound')
assert.doesNotMatch(products, /createdDateFrom|createdDateTo|CreatedDateFilter/, 'Products owns no received-date filter state or UI')

// Operational ledgers keep the Today default: they are fed by live receipts,
// so the current business day is the useful first screen.
const todayInvoiceSurfaces = [
  { file: 'contacts/StockInInvoicesSection.tsx', endpoint: 'getStockInInvoiceReport', context: { branchId: 'all', supplierKey: 'all' } },
  { file: 'review/LegacyDeletedSalesSection.tsx', endpoint: 'getLegacyDeletedSales', context: { search: '', cashier: 'all' } },
] as const
for (const surface of todayInvoiceSurfaces) {
  const dates = todayPair(surface.file, '[fromDate, setFromDate]', '[toDate, setToDate]')
  const requestSource = surface.endpoint === 'getStockInInvoiceReport'
    ? read('contacts/useStockInInvoiceReport.ts') : dates.source
  const request = evaluate(requestArgs(requestSource, surface.endpoint)[0], {
    ...surface.context, fromDate: dates.from, toDate: dates.to, page: 1, pageSize: 20,
    ...continuousRangeParams({ startDate: dates.from, endDate: dates.to, startTime: '', endTime: '' }),
    createdFrom: undefined, createdTo: undefined,
  })
  assert.deepEqual([request.from, request.to], [day1, day1], `${surface.endpoint} first request is Today`)
  assert.equal(request.createdFrom, undefined)
  assert.equal(request.createdTo, undefined)
}

// P3-10. The AP and AR ledgers are the opposite case and must NOT open on
// Today. Both tables hold imported legacy finance documents only -- nothing in
// the running app ever writes a row dated today -- so the Today default made
// them open empty on every visit, which is what the owner reported as "for
// invoice, i see only one or none for both suppliers and customer ... it seems
// to only show today". They default to ALL TIME: both bounds empty, which
// contactReadTransport's buildQueryString drops from the URL, so the Worker's
// invoice_date conditions never get added and the whole ledger comes back.
const allTimeInvoiceSurfaces = [
  { file: 'contacts/ArInvoicesSection.tsx', endpoint: 'getCustomerReceivables', context: { customerPicks: [], statusPicks: [], picksParam } },
  { file: 'contacts/ApInvoicesSection.tsx', endpoint: 'getSupplierApInvoices', context: { branchPicks: [], supplierPicks: [], statusPicks: [], picksParam } },
] as const
for (const surface of allTimeInvoiceSurfaces) {
  const source = read(surface.file)
  assert.doesNotMatch(source, /todayStr/, `${surface.file} must not reach for the business-day helper at all`)
  const from = stateCell(source, '[fromDate, setFromDate]')
  const to = stateCell(source, '[toDate, setToDate]')
  const startClock = stateCell(source, '[startTime, setStartTime]')
  const endClock = stateCell(source, '[endTime, setEndTime]')
  assert.equal(from.initial, '', `${surface.file} start initializer is All time`)
  assert.equal(to.initial, '', `${surface.file} end initializer is All time`)
  assert.equal(startClock.initial, '')
  assert.equal(endClock.initial, '')
  const request = evaluate(requestArgs(source, surface.endpoint)[0], {
    ...surface.context, fromDate: from.initial, toDate: to.initial, page: 1, pageSize: 20,
    invoiceRangeParams, startTime: startClock.initial, endTime: endClock.initial,
  })
  assert.deepEqual([request.from, request.to], ['', ''], `${surface.endpoint} first request carries no date bounds`)
  // Choosing Today from the preset chips must still bound the request, so the
  // all-time default is a default and not a dropped filter.
  const today = preset('today')
  const bounded = evaluate(requestArgs(source, surface.endpoint)[0], {
    ...surface.context, fromDate: today.startDate, toDate: today.endDate, page: 1, pageSize: 20,
    invoiceRangeParams, startTime: '', endTime: '',
  })
  assert.deepEqual([bounded.from, bounded.to], [day1, day1], `${surface.endpoint} still honours a chosen range`)
  assert.equal(bounded.createdFrom, undefined)
  assert.equal(bounded.createdTo, undefined)
  const timed = evaluate(requestArgs(source, surface.endpoint)[0], {
    ...surface.context, fromDate: today.startDate, toDate: today.endDate, page: 1, pageSize: 20,
    invoiceRangeParams, startTime: '09:00', endTime: '11:00',
  })
  assert.equal(timed.createdFrom, `${day1} 02:00:00`)
  assert.equal(timed.createdTo, `${day1} 04:01:00`)
}
// The mechanism the all-time default depends on: empty values never reach the
// query string, so "no bound" really means "no bound" at the Worker.
assert.match(
  readFileSync(new URL('../src/api/contactReadTransport.ts', import.meta.url), 'utf8'),
  /if \(value == null \|\| value === ''\) continue/,
  'contactReadTransport must drop empty query values, or an all-time default would send from=&to=',
)

// The Audit Log opens on Today through its view state (scope All, preset
// Today) and asks the Worker for exactly that business day; the page hands the
// business calendar's today to the request builder rather than the device's.
{
  const audit = read('utils-settings/AuditLog.tsx')
  assert.match(audit, /useState<AuditViewState>\(\(\) => initialAuditViewState\(\)\)/, 'AuditLog starts from the initial view state (Today)')
  assert.match(audit, /const today = todayStr\(\)/, 'AuditLog takes today from the business calendar helper')
  assert.match(audit, /buildAuditRequestParams\(view, \{ today \}\)/, 'AuditLog builds its first request from the view state and that today')
  const auditParams = buildAuditRequestParams(initialAuditViewState(), { today: day1 })
  assert.deepEqual([auditParams.startDate, auditParams.endDate], [day1, day1])
  const auditRequest = evaluate(requestArgs(audit, 'getAuditLogsRequest')[0], { params: auditParams })
  assert.deepEqual([auditRequest.startDate, auditRequest.endDate], [day1, day1])
}

// DeliveryContactReportModal still opens on Today, same [range, setRange] shape
// as the rest of the app's stats surfaces.
{
  const file = 'contacts/DeliveryContactReportModal.tsx'
  const endpoint = 'getDeliveryContactReport'
  const source = read(file)
  const cell = stateCell(source, '[range, setRange]', { todayDateTimeRange: () => preset('today') })
  expectDates(cell.initial, day1)
  const params = evaluate(variable(source, 'params'), { range: cell.initial, contactId: 17 })
  const request = evaluate(requestArgs(source, endpoint)[0], { params })
  assert.deepEqual([request.startDate, request.endDate], [day1, day1], `${endpoint} first request is Today`)
  cell.set({ startDate: '2026-08-01', endDate: '2026-08-31', startTime: '', endTime: '' })
  expectDates(cell.current(), '2026-08-01', '2026-08-31')
  cell.set(preset('all'))
  expectDates(cell.current(), '')
}

// P10-21 (owner: "customers purchases are doing default date start and date
// end, remove that to show all"): CustomerPurchasesReportModal deliberately
// dropped the shared [range, setRange]/Today default for two independent
// `fromDate`/`toDate` strings that start EMPTY (all-time), matching its
// SupplierPurchasesModal sibling. The old assertion here (same shape as
// Delivery, opens on Today) pinned exactly the behaviour the owner asked
// removed; this proves the new rule instead: first request carries no
// startDate/endDate, and picking a range narrows it.
{
  const file = 'contacts/CustomerPurchasesReportModal.tsx'
  const source = read(file)
  const fromCell = stateCell(source, '[fromDate, setFromDate]')
  const toCell = stateCell(source, '[toDate, setToDate]')
  assert.equal(fromCell.initial, '', 'CustomerPurchasesReportModal opens with no start bound (all-time)')
  assert.equal(toCell.initial, '', 'CustomerPurchasesReportModal opens with no end bound (all-time)')
  // The production `params` builder for getCustomerSalesReport, executed for
  // real (lifted verbatim from `const params = ... }` through the last
  // `params.<field> = <field>` line): startDate/endDate are only ever ADDED
  // when the field is non-empty, never defaulted, so an all-time open sends
  // neither key.
  const paramsStart = source.indexOf('const params: Record')
  const paramsEnd = source.indexOf('const response = await getCustomerSalesReport')
  assert.ok(paramsStart >= 0 && paramsEnd > paramsStart, 'CustomerPurchasesReportModal still builds params before calling getCustomerSalesReport')
  const paramsBuilderBody = source.slice(paramsStart, paramsEnd)
  const buildParams = evaluate(`(fromDate, toDate, startTime = '', endTime = '') => { ${paramsBuilderBody} return params }`, { customerId: 17, page: 1, pageSize: 20 })
  const firstRequestParams = buildParams(fromCell.initial, toCell.initial)
  assert.equal('startDate' in firstRequestParams, false, 'getCustomerSalesReport first request carries no startDate')
  assert.equal('endDate' in firstRequestParams, false, 'getCustomerSalesReport first request carries no endDate')
  fromCell.set('2026-08-01')
  toCell.set('2026-08-31')
  const rangedParams = buildParams(fromCell.current(), toCell.current())
  assert.deepEqual([rangedParams.startDate, rangedParams.endDate], ['2026-08-01', '2026-08-31'], 'a chosen range still narrows the request')
  const recurringParams = buildParams('', '', '09:00', '11:00')
  assert.deepEqual([recurringParams.startTime, recurringParams.endTime], ['09:00', '11:00'])
  assert.equal('startDate' in recurringParams, false)
  assert.equal('endDate' in recurringParams, false)
}

const salesExport = read('sales/ExportModal.tsx')
const exportRange = stateCell(salesExport, '[range, setRange]', { todayDateTimeRange: () => preset('today') })
const exportDates = (range: unknown) => evaluate(variable(salesExport, 'validateDates'), {
  range, tr: (_key: string, fallback: string) => fallback,
})()
const initialExportDates = exportDates(exportRange.initial)
assert.deepEqual(initialExportDates, { start: day1, end: day1, startTime: '00:00', endTime: '23:59' })
const detailedExportRequest = evaluate(requestArgs(salesExport, 'getSalesExport')[1], { dates: initialExportDates })
assert.deepEqual([detailedExportRequest.startDate, detailedExportRequest.endDate], [day1, day1])
assert.deepEqual([detailedExportRequest.startTime, detailedExportRequest.endTime], ['00:00', '23:59'])
assert.equal(detailedExportRequest.detailsOnly, 'true')
exportRange.set({ startDate: '2026-08-01', endDate: '2026-08-31', startTime: '22:00', endTime: '02:00' })
assert.deepEqual(exportDates(exportRange.current()), { start: '2026-08-01', end: '2026-08-31', startTime: '22:00', endTime: '02:00' })
const cursorRequest = evaluate(requestArgs(salesExport, 'getSalesExport')[2], {
  dates: initialExportDates, page: { snapshot_max_id: 91 }, cursor: { created_at: '2026-09-11T04:00:00Z', id: 44 },
})
assert.deepEqual([cursorRequest.snapshotMaxId, cursorRequest.afterCreatedAt, cursorRequest.afterId],
  ['91', '2026-09-11T04:00:00Z', '44'], 'export paging cursor remains independent from the default range')
assert.deepEqual([cursorRequest.startTime, cursorRequest.endTime], ['00:00', '23:59'])

const lineRequest = evaluate(requestArgs(read('contacts/useStockInInvoiceReport.ts'), 'getStockInInvoiceLines')[0], {
  group: { supplier_key: 'supplier:7', received_day: '2026-08-31' }, branchId: 'all',
  linePage: 3, LINE_PAGE_SIZE: 100,
})
assert.deepEqual([lineRequest.day, lineRequest.page], ['2026-08-31', 3], 'expanded invoice cursor/date stays group-owned')

// P3-10 moved the three contacts ledgers onto the shared StatsRangeRow, whose
// change attribute is `onRangeChange`; the rest still pass `onChange` straight
// to DateTimeRangePicker. Either way the handler must clear to All time.
for (const [file, fromSetter, toSetter, attribute] of [
  ['products/StockChangeSection.tsx', 'setStartDate', 'setEndDate', 'onRangeChange'],
  ['contacts/ArInvoicesSection.tsx', 'setFromDate', 'setToDate', 'onRangeChange'],
  ['contacts/ApInvoicesSection.tsx', 'setFromDate', 'setToDate', 'onRangeChange'],
  ['contacts/StockInInvoicesSection.tsx', 'setFromDate', 'setToDate', 'onRangeChange'],
  ['review/LegacyDeletedSalesSection.tsx', 'setFromDate', 'setToDate', 'onRangeChange'],
] as const) {
  const source = read(file)
  let from = day1
  let to = day1
  const handler = evaluate(jsxHandler(source, attribute, fromSetter), {
    changeFilter: (apply: () => void) => apply(),
    invoiceRangeParams, notify: () => {}, tr: (_key: string, fallback: string) => fallback,
    setStartTime: () => {}, setEndTime: () => {},
    [fromSetter]: (value: string) => { from = value },
    [toSetter]: (value: string) => { to = value },
  })
  handler({ startDate: '', endDate: '' })
  assert.deepEqual([from, to], ['', ''], `${file} picker still clears to All time`)
}

console.log('PASS secondary operational Today initializers and first requests; Products remains all-time; clear/custom and cursor paths preserved')

for (const range of [preset('today'), preset('all')]) {
  const bounded = !!range.startDate
  const checkWire = (params: any, start = 'startDate', end = 'endDate') => {
    const wire = new URLSearchParams(buildQueryString(params))
    assert.equal(wire.get(start), bounded ? day1 : null)
    assert.equal(wire.get(end), bounded ? day1 : null)
  }
  for (const [file, memo] of [['sales/Sales.tsx', 'salesDateRange'], ['returns/Returns.tsx', 'returnsDateRange']] as const) {
    const value = evaluate(variable(read(file), memo), { ...hooks, stripRange: range })
    const params = memo === 'returnsDateRange' ? returnRangeParams(value) : value
    checkWire(params)
    if (memo === 'returnsDateRange') {
      assert.equal(params.createdFrom, undefined, 'Today/All time returns retain business-date bounds')
      assert.equal(params.createdTo, undefined)
    }
  }
  for (const params of requestArgs(read('fees/FeesPage.tsx'), 'getFeesRequest')) {
    const evaluated = evaluate(params, { ...common, feeRangeParams, stripRange: range })
    checkWire(evaluated, 'from', 'to')
    assert.equal(evaluated.createdFrom, undefined, 'Today/All time fees stay on booked dates, not entry timestamps')
    assert.equal(evaluated.createdTo, undefined)
  }
  for (const params of requestArgs(read('branches/Branches.tsx'), 'getTransfers')) {
    const evaluated = evaluate(params, { ...common, continuousRangeParams, picksParam, transferFromFilter: ['1', '2'], transferToFilter: [], branchDateRange: range, pageSize: 500 })
    checkWire(evaluated)
    assert.equal(evaluated.createdFrom, bounded ? '2026-09-10 17:00:00' : undefined)
    assert.equal(evaluated.createdTo, bounded ? '2026-09-11 17:00:00' : undefined)
  }
  const inventoryParams = requestArgs(read('inventory/Inventory.tsx'), 'buildInventoryProductsSearchParams')[0]
  checkWire(buildInventoryProductsSearchParams(evaluate(inventoryParams, { ...common, stripRange: range, salesRange: range, salesFigures: true })))
  for (const [file, endpoint, start, end] of [['returns/Returns.tsx', 'getReturnsReport', 'startDate', 'endDate'], ['fees/FeesPage.tsx', 'getFeesReport', 'from', 'to']] as const) {
    const evaluated = evaluate(requestArgs(read(file), endpoint)[0], { ...common, feeRangeParams, returnRangeParams, returnsDateRange: range, stripRange: range })
    checkWire(evaluated, start, end)
    if (endpoint === 'getFeesReport') {
      assert.equal(evaluated.createdFrom, undefined, 'default fee statistics share the booked-date list scope')
      assert.equal(evaluated.createdTo, undefined)
    }
  }
  const canonical = evaluate(variable(dashboard, 'getCurrentDashboardRange'), { ...hooks, rangeQuery: dashboardRangeQuery(range) })()
  const dashboardReads = requestArgs(dashboard, 'getDashboardStartup')
  assert.equal(dashboardReads.length, 3, 'startup, summary and analytics loaders each send the range')
  for (const args of dashboardReads) {
    const params = evaluate(args, { query: canonical })
    const wire = withDashboardRangeScope(params)
    expectDates(wire, bounded ? day1 : '')
    assert.equal(wire.rangeScope, bounded ? undefined : 'all')
  }
}
console.log('PASS six page initializers and first list/stat/export request bounds; Dashboard startup/summary/analytics parity')

// Execute the source-aware rail callback, including colliding presets.
const require = createRequire(import.meta.url)
const mod = { exports: {} as any }
const railCode = transformSync(read('shared/StatsRangeRow.tsx'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
new Function('require', 'module', 'exports', railCode)((id: string) => {
  if (id.includes('DateTimeRangePicker')) return () => null
  if (id.includes('ChipRail')) return { __esModule: true, default: 'ChipRail', RailChip: 'RailChip' }
  if (id.includes('railFold')) return { useRailFolds: () => true }
  if (id.includes('statsStripPresets')) return require('../src/components/shared/statsStripPresets.ts')
  return require(id)
}, mod, mod.exports)
let selection: any
const rail = mod.exports.default({ range: preset('today'), t: (key: string) => key,
  onRangeChange: (range: unknown, source: string) => { selection = { range, source } } })
for (const button of rail.props.children[1].props.children) {
  button.props.onClick()
  assert.equal(selection.source, button.key)
}
const picker = read('shared/DateTimeRangePicker.tsx')
const manual = evaluate(variable(picker, 'apply'), {
  value: preset('today'), continuous: false, setRangeInvalid: () => {}, onChange: (range: unknown, source: string) => { selection = { range, source } },
})
manual({ startDate: day1, endDate: day1 })
assert.equal(selection.source, 'custom')
assert.equal(helpers.dashboardPrefsForSelection(selection.range, selection.source).rangeId, 'custom')

const inventory = read('inventory/Inventory.tsx')
const cards = [{ key: 'products', value: 17 }, { key: 'stock-value', value: 80 },
  { key: 'revenue', value: 100, sub: 'Profit 20', details: [{ value: 100 }] }]
const masked = evaluate(variable(inventory, 'displayedStripCards'), { stripCards: cards, stripHasRange: false, canViewCosts: true })
assert.equal(masked[0].value, 17)
assert.equal(masked[1].value, 80)
assert.equal(masked[2].value, '—')
assert.equal(masked[2].details, undefined)
assert.equal(masked[2].sub, undefined)
let cleared = 0
let requested = 0
await evaluate(variable(inventory, 'loadStatsStrip'), { ...hooks, isActive: true, stripRange: preset('all'),
  notify: () => {}, tr: (key: string) => key,
  stripRequestRef: { current: 2 }, setStripKernel: () => { cleared++ }, setStripCustomerReturns: () => { cleared++ },
  setStripSupplierReturns: () => { cleared++ }, setStripLoading: () => {}, getSalesStatsStrip: () => { requested++ },
})()
assert.equal(cleared, 3)
assert.equal(requested, 0)
const csvCall = find(inventory, (node) => ts.isCallExpression(node) && node.expression.getText() === 'downloadCSV'
  && node.arguments[0]?.getText().includes('inventory-stats-'))[0] as ts.CallExpression
const exportRows = evaluate(csvCall.arguments[1].getText(), { hasRange: false, canViewCosts: true, startDate: '', endDate: '', range: { startTime: '', endTime: '' },
  totalProducts: 17, inStockCount: 10, lowStockCount: 3, outStockCount: 4, totalValue: 80,
  totals: { revenue_usd: 999 }, cust: { count: 999 }, supp: { count: 999 },
})
assert.equal(exportRows.find((row: any) => row.metric === 'products_current').value, 17)
assert.equal(exportRows.find((row: any) => row.metric === 'revenue_usd').value, '—')
assert.equal(exportRows.find((row: any) => row.metric === 'range_start').value, 'all')
assert.equal(evaluate(variable(read('sales/Sales.tsx'), 'stripStatus'), {
  stripAvailable: true, stripHasRange: false, stripSnapshot: { status: 'ready', data: { revenue_usd: 100 } },
}), 'no-range')
console.log('PASS explicit preset/manual identity and honest unsupported All-time statistics')
