import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import { createRequire } from 'node:module'
import { returnRangeParams } from '../src/api/returnsReadTransport.ts'
import { reportQueryParams, REPORT_VIEWS } from '../src/components/sales/reports/reportModel.ts'
import { projectExportRows } from '../src/utils/exportOptions.ts'
import { fmtTime } from '../src/utils/formatters.ts'
import { RETURN_STATE_NAMES, SETTLEMENT_NAMES, codeName } from '../src/components/returns/returnNames.ts'
import { refundPartsText, storedRefundParts } from '../src/components/returns/helpers/refundPartsText.ts'
import { returnsStatementRangeOrDefault } from '../src/utils/returnsExportWindow.ts'

const range = { startDate: '2026-09-20', endDate: '2026-09-21', startTime: '22:00', endTime: '02:00' }
const exact = returnRangeParams(range)
assert.deepEqual(exact, { startDate: range.startDate, endDate: range.endDate, createdFrom: '2026-09-20 15:00:00', createdTo: '2026-09-20 19:01:00' })
const report = reportQueryParams({ ...range, branchId: '', status: '', paymentMethod: '' }, REPORT_VIEWS.find(view => view.id === 'returns')!)
assert.equal(exact.createdFrom, report.createdFrom); assert.equal(exact.createdTo, report.createdTo)
assert.deepEqual(returnRangeParams({ ...range, startTime: '00:00', endTime: '23:59' }), { startDate: range.startDate, endDate: range.endDate })
assert.deepEqual(returnRangeParams({ startDate: '', endDate: '', startTime: '', endTime: '' }), { startDate: undefined, endDate: undefined })
for (const invalid of [{ ...range, endDate: range.startDate }, { ...range, startDate: '' }, { ...range, startTime: '25:00' }, { ...range, startDate: '2026-02-30' }]) assert.throws(() => returnRangeParams(invalid), RangeError)

const require = createRequire(import.meta.url)
const read = (file: string) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
const compile = (source: string) => ts.transpileModule(source, { fileName: 'fixture.ts', compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const channels: string[] = [], paths: string[] = []
const transport = { exports: {} as any }
new Function('exports', 'require', 'module', compile(read('api/returnsReadTransport.ts')))(transport.exports, (id: string) => {
  if (id === './http.ts') return {
    route: (key: string, work: () => unknown) => { channels.push(key); return work() },
    apiFetch: async (_method: string, path: string) => { paths.push(path); return [] },
  }
  if (id === './query.ts') return require('../src/api/query.ts')
  if (id.includes('businessTimeBounds')) return require('../src/utils/businessTimeBounds.ts')
  throw new Error(id)
}, transport)
await transport.exports.getReturns(exact)
await transport.exports.getReturns(returnRangeParams({ ...range, startTime: '23:00' }))
await transport.exports.getReturnsReport(exact)
await transport.exports.getReturnsReport(returnRangeParams({ ...range, startTime: '23:00' }))
assert.notEqual(channels[0], channels[1]); assert.notEqual(channels[2], channels[3])
assert.ok(paths.every(path => path.includes('createdFrom=') && path.includes('createdTo=')))

// Execute the actual page's memo, fetch callbacks, pagination reset and export
// menu handlers. Range conversion occurs within request try/catch, not render.
const page = read('components/returns/Returns.tsx')
const ast = ts.createSourceFile('Returns.tsx', page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function nodes(predicate: (node: ts.Node) => boolean): ts.Node[] {
  const found: ts.Node[] = []
  const visit = (node: ts.Node) => { if (predicate(node)) found.push(node); ts.forEachChild(node, visit) }
  visit(ast); return found
}
function variable(name: string): string {
  const node = nodes(node => ts.isVariableDeclaration(node) && node.name.getText(ast) === name)[0] as ts.VariableDeclaration
  assert.ok(node?.initializer, name); return node.initializer.getText(ast)
}
const evaluate = (source: string, scope: Record<string, unknown>) => new Function(...Object.keys(scope), compile(`return (${source})`))(...Object.values(scope))
let rows: any[] = [], stats: any, pageNumber = 4, error: any
let capturedDependencies: unknown[] = []
let suppliedRows = [{ id: 1 }]
const hooks = { useMemo: (fn: () => unknown, deps: unknown[]) => { capturedDependencies = deps; return fn() }, useCallback: (fn: unknown) => fn }
const base = {
  ...hooks, returnRangeParams, scope: 'customer', debouncedSearch: '', isActive: true,
  clearLoadWatchdog: () => {}, loadPromiseRef: { current: null }, returnsRequestRef: {}, loadedOnceRef: { current: true },
  beginTrackedRequest: () => 1, isTrackedRequestCurrent: () => true, RETURNS_LOAD_TIMEOUT_MS: 100,
  setLoading: () => {}, setLoadError: (value: unknown) => { error = value },
  RETURNS_LIST_LIMIT: 1000, setLoadedQuery: () => {},
  withLoaderTimeout: (work: () => unknown) => work(), fetchReturns: async (params: unknown) => { assert.deepEqual(params, { scope: 'customer', ...returnRangeParams(currentRange), limit: 1000 }); return suppliedRows },
  setRows: (value: any[]) => { rows = value }, stripRequestRef: { current: 0 }, setStripLoading: () => {},
  getReturnsReport: async (params: unknown) => { assert.deepEqual(params, { scope: 'customer', ...returnRangeParams(currentRange) }); return { count: suppliedRows.length } },
  setStripData: (value: unknown) => { stats = value }, tr: (key: string) => key, setLoadedSearch: (_value: string) => {},
}
let currentRange = range
const makeRange = () => evaluate(variable('returnsDateRange'), { ...hooks, stripRange: currentRange })
const resetEffect = nodes(node => ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect'
  && node.arguments[0]?.getText(ast).includes('setReturnPage(1)'))[0] as ts.CallExpression
assert.ok(resetEffect)
assert.match(resetEffect.arguments[1].getText(ast), /returnsDateRange/)
const firstRange = makeRange(), firstDeps = capturedDependencies
for (const time of ['22:00', '23:00']) {
  currentRange = { ...range, startTime: time }
  suppliedRows = [{ id: time === '22:00' ? 1 : 2 }]
  const returnsDateRange = makeRange()
  if (time === '23:00') assert.notDeepEqual(capturedDependencies, firstDeps, 'time-only edits invalidate the range memo')
  await evaluate(variable('loadReturns'), { ...base, returnsDateRange })()
  await evaluate(variable('loadStatsStrip'), { ...base, returnsDateRange })()
  assert.deepEqual(rows, suppliedRows); assert.equal(stats.count, 1)
  evaluate(resetEffect.arguments[0].getText(ast), { setReturnPage: (value: number) => { pageNumber = value } })()
  assert.equal(pageNumber, 1)
  const readHeldRows = evaluate(variable('readHeldRows'), { exportReturnRows: (value: unknown) => value, tr: (key: string) => key, canViewCosts: true, fmtUSD: String, fmtKHR: String })
  assert.deepEqual(await readHeldRows(rows, true)(), { rows: suppliedRows, total: suppliedRows.length, stopped: false }, 'the held rows are exported exactly as loaded')
  // The statement's dates step opens on the same timed period as the list.
  assert.deepEqual(returnsStatementRangeOrDefault(returnsDateRange, '2026-09-21').range, returnsDateRange)
}
assert.match(page, /pageRange=\{returnsStatementRangeOrDefault\(returnsDateRange, todayStr\(\)\)\.range\}\s+showTime\s+continuous/)
currentRange = { ...range, startDate: '' }
const invalidDraft = makeRange() // must not throw during render
const originalError = console.error
try {
  console.error = () => {}
  await evaluate(variable('loadReturns'), { ...base, returnsDateRange: invalidDraft })()
  await evaluate(variable('loadStatsStrip'), { ...base, returnsDateRange: invalidDraft })()
} finally { console.error = originalError }
assert.ok(error); assert.equal(stats, null)
assert.deepEqual(firstRange, range)
assert.match(page, /range=\{stripRange\}[\s\S]{0,100}showTime\s+continuous/)
const declared = (name: string) => nodes(node => ts.isFunctionDeclaration(node) && node.name?.text === name)[0].getText(ast)
const named = (_key: string, fallback: string) => fallback
const exporter = evaluate(declared('exportReturnRows'), {
  normalizeScope: (value: unknown) => value, SUPPLIER_SCOPE: 'supplier', customerDisplayName: () => 'General', returnTypeName: () => 'refund',
  codeName, SETTLEMENT_NAMES, RETURN_STATE_NAMES, fmtTime, refundPartsText, storedRefundParts,
})
// How the refund was paid back: the debt and the parts make up the refund; a return from before says nothing.
const paidBack = exporter([
  { return_scope: 'customer', total_refund_usd: 20, owed_reduction_usd: 10, refund_payments: '[{"method":"ABA","amount_usd":5,"amount_khr":0},{"method":"Cash","amount_usd":0,"amount_khr":20400}]' },
  { return_scope: 'customer', total_refund_usd: 20, owed_reduction_usd: 20, refund_payments: '[]' },
  { return_scope: 'customer', total_refund_usd: 20, owed_reduction_usd: 10, refund_payments: null },
], named, false, (value: number) => `$${value.toFixed(2)}`, (value: number) => `${value}៛`)
assert.deepEqual(paidBack.map((row: Record<string, unknown>) => [row.Refund_USD, row.Debt_Lowered_USD, row.Paid_Back_With]), [[20, 10, '$5.00 (ABA) + 20400៛ (Cash)'], [20, 20, ''], [20, '', '']])
const exportSamples = [{ return_scope: 'supplier', supplier_compensation_usd: null, supplier_compensation_khr: 0, supplier_loss_usd: -1.1234 }, { return_scope: 'supplier', supplier_compensation_usd: 0 }]
const permitted = exporter(exportSamples, (key: string) => key, true)
assert.equal(permitted[0].Compensation_USD, '')
assert.equal(permitted[0].Compensation_KHR, 0)
assert.equal(permitted[0].Business_Loss_USD, -1.1234)
assert.equal(permitted[1].Compensation_USD, 0)
assert.ok(exporter(exportSamples, (key: string) => key, false).every((row: object) => !Object.hasOwn(row, 'Compensation_USD') && !Object.hasOwn(row, 'Business_Loss_USD')))
const keys = evaluate(variable('RETURN_EXPORT_KEYS'), {})
const columnNode = nodes(node => ts.isJsxAttribute(node) && node.name.getText(ast) === 'columns' && Boolean(node.initializer?.getText(ast).includes('RETURN_EXPORT_KEYS')))[0] as ts.JsxAttribute
const columnExpression = (columnNode.initializer as ts.JsxExpression).expression!.getText(ast)
const returnColumnLabel = evaluate(declared('returnColumnLabel'), { RETURN_EXPORT_NAMES: evaluate(variable('RETURN_EXPORT_NAMES'), {}) })
const actualColumns = (canViewCosts: boolean) => evaluate(columnExpression, { RETURN_EXPORT_KEYS: keys, canViewCosts, returnColumnLabel, tr: named })
const exportControls = exporter([...exportSamples, { return_scope: 'supplier', supplier_compensation_khr: 5.1244, supplier_loss_khr: -1.1234 }, { return_scope: 'customer', total_refund_usd: 5.1244, created_at: '2026-09-21 12:34:56' }], named, true)
const allowedColumns = actualColumns(true)
const projected = projectExportRows(exportControls, allowedColumns, new Set(allowedColumns.map((column: { key: string }) => column.key)))
assert.equal(projected[0]['Supplier Compensation (KHR)'], 0)
assert.equal(projected[0]['Supplier Compensation (USD)'], '')
assert.equal(projected[1]['Supplier Compensation (USD)'], 0)
assert.equal(projected[2]['Supplier Compensation (KHR)'], 5.1244)
assert.equal(projected[2]['Business Loss (KHR)'], -1.1234)
assert.equal(projected[3]['Refund (USD)'], 5.1244)
assert.equal(projected[3].Date, '21/09/2026, 19:34')
const deniedColumns = actualColumns(false)
assert.ok(deniedColumns.every((column: { key: string }) => !/^(Compensation|Business_Loss)_/.test(column.key)))
assert.ok(projectExportRows(exportControls, deniedColumns, new Set(keys)).every(row => !Object.keys(row).some(key => /^(Supplier Compensation|Business Loss) /.test(key))))
console.log('PASS Returns continuous times: Reports parity, cache identity, actual page request/reset/export flow, safe invalid drafts')

// The list shows exactly what the server (and the statement export) returned for the search: once rows for the current search have arrived, the page does not
// re-filter them locally (the server also matches SKU/barcode/brand, which the loaded rows do not carry). Only the interim preview before they arrive is local.
{
  const skuOnly = [{ id: 1, return_type: 'refund', return_number: 'RET-1', items: [{ product_name: 'Tea' }] }]
  const filteredOf = (loadedSearch: string, debouncedSearch: string) => evaluate(variable('filtered'), {
    ...hooks, rows: skuOnly, typeFilter: 'all', matchesMulti: () => true, getReturnTypeKey: () => 'refund', searchTerms: [['barcode-8851234']], loadedSearch, debouncedSearch,
    buildReturnHaystack: () => 'ret-1 tea', matchesSearchTermGroups: () => false,
  })
  assert.equal(filteredOf('barcode-8851234', 'barcode-8851234').length, 1, 'rows the server returned for this search stay, even when the local haystack cannot see the barcode')
  assert.equal(filteredOf('', 'barcode-8851234').length, 0, 'before the response lands the local preview still narrows')
}
console.log('PASS Returns list is not re-filtered locally once the server answered the same search')
