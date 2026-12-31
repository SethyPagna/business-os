// The daily allowance governor's route classes (lib/readBudgetRoutes.ts): every /api template the bundled Worker registers has exactly one class, no class
// names a route that is not registered, the three lists do not overlap, the class of a request follows its date range and the stock sort, and the stage
// rule refuses exactly what the owner's words say (amber nothing; red the reports; black everything but selling, payments, returns, shifts, sign-in,
// receipts, POS lookups and receiving stock). The registered templates come from read-budget/routes.cjs (Hono's own route table): no second route parser.
// Mutation hook: READ_BUDGET_ROUTES_SOURCE points the loader at another copy of lib/readBudgetRoutes.ts.
// Run: node scripts/test-read-budget-routes-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { registeredRoutes } = require('./read-budget/routes.cjs')

function load(sourcePath) {
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)(require, mod, mod.exports)
  return mod.exports
}
const routes = load(process.env.READ_BUDGET_ROUTES_SOURCE || path.join(__dirname, '../src/lib/readBudgetRoutes.ts'))
const PLAN = { governorLongRangeDays: 31 }

function coverageProblems(table, registered) {
  const problems = []
  const keys = new Set(registered.map((r) => `${r.method} ${r.route}`))
  for (const key of keys) if (!Object.hasOwn(table, key)) problems.push(`no class: ${key}`)
  for (const key of Object.keys(table)) if (!keys.has(key)) problems.push(`not registered: ${key}`)
  return problems
}

const tests = []
const check = (name, fn) => tests.push({ name, fn })

check('every registered /api template has a class and every class names a registered template', async () => {
  const registered = (await registeredRoutes()).filter((r) => r.route.startsWith('/api/') && r.method !== 'ALL')
  assert.ok(registered.length > 400, `expected hundreds of templates, found ${registered.length}`)
  assert.deepEqual(coverageProblems(routes.ROUTE_READ_CLASS, registered), [])
})

check('positive control: the coverage check does fail for a template with no class and for a class with no template', async () => {
  const registered = (await registeredRoutes()).filter((r) => r.route.startsWith('/api/') && r.method !== 'ALL')
  const missing = { ...routes.ROUTE_READ_CLASS }
  delete missing['POST /api/sales']
  assert.deepEqual(coverageProblems(missing, registered), ['no class: POST /api/sales'])
  assert.deepEqual(coverageProblems({ ...routes.ROUTE_READ_CLASS, 'GET /api/nowhere': 'N' }, registered), ['not registered: GET /api/nowhere'])
})

check('the three lists do not overlap and each key is written once', () => {
  const all = [...routes.P_ROUTES, ...routes.H_ROUTES, ...routes.N_ROUTES]
  const dup = all.filter((key, i) => all.indexOf(key) !== i)
  assert.deepEqual(dup, [])
  assert.equal(Object.keys(routes.ROUTE_READ_CLASS).length, all.length)
})

check('owner stage 95: selling, payments, returns, shifts, sign-in, receipts, POS lookups and receiving stock are P', () => {
  const must = [
    'POST /api/sales', 'POST /api/sales/discount-requests', 'GET /api/sales/discount-requests/:id', 'PATCH /api/sales/:id/status', 'POST /api/sales/:id/amendments', 'POST /api/sales/:id/status-receipt', 'GET /api/sales/create-receipt',
    'POST /api/returns', 'POST /api/returns/quote', 'POST /api/shifts/open', 'POST /api/shifts/close', 'GET /api/shifts/current',
    'POST /api/auth/login', 'GET /api/auth/me', 'GET /api/auth/bootstrap', 'POST /api/auth/logout',
    'GET /api/products/search', 'GET /api/products/bootstrap', 'GET /api/customers', 'POST /api/customers', 'GET /api/batches/picker-lots',
    'POST /api/inventory/sessions', 'POST /api/inventory/fast-stock-in/commit', 'POST /api/inventory/stock-in-lines/:movementId/edit', 'POST /api/products', 'POST /api/batches', 'POST /api/suppliers',
    'PUT /api/runtime/read-switches',
  ]
  for (const key of must) assert.equal(routes.ROUTE_READ_CLASS[key], 'P', key)
})

check('owner stage 85: big reports, exports and the check stock sort are H; the ordinary lists are N', () => {
  const heavy = ['GET /api/dashboard/startup', 'GET /api/reports/overview', 'GET /api/sales/daily-report', 'GET /api/sales/export', 'GET /api/returns/export', 'GET /api/suppliers/reports/ap-invoices', 'GET /api/inventory/summary', 'GET /api/notifications/summary']
  for (const key of heavy) assert.equal(routes.ROUTE_READ_CLASS[key], 'H', key)
  for (const key of ['GET /api/files', 'POST /api/products/bulk-import', 'GET /api/sales', 'GET /api/inventory-checks/products']) assert.equal(routes.ROUTE_READ_CLASS[key], 'N', key)
})

check('a request is H when its date range is missing, half open, unreadable or longer than the plan; the 31st day is still short', () => {
  const sales = (query) => routes.routeClassOf('GET', '/api/sales', query, PLAN)
  assert.equal(sales({ startDate: '2026-12-01', endDate: '2026-12-01' }), 'P', 'the unpaid sale has to be found before it can be paid')
  assert.equal(sales({ startDate: '2026-12-01', endDate: '2026-12-31' }), 'P', '31 days')
  assert.equal(sales({ startDate: '2026-12-01', endDate: '2027-01-01' }), 'H', '32 days')
  assert.equal(sales({}), 'H', 'no range')
  assert.equal(sales({ startDate: '2026-12-01' }), 'H', 'open end')
  assert.equal(sales({ startDate: 'x', endDate: 'y' }), 'H')
  assert.equal(routes.routeClassOf('GET', '/api/products/7/detail-report', { startDate: '2026-12-01', endDate: '2026-12-02' }, PLAN), 'N')
  assert.equal(routes.routeClassOf('GET', '/api/products/7/detail-report', {}, PLAN), 'H')
  assert.equal(routes.routeClassOf('GET', '/api/sales/stats', { startDate: '2026-01-01', endDate: '2026-12-01' }, { governorLongRangeDays: 400 }), 'N', 'the number is the plan\'s')
  assert.equal(routes.routeClassOf('POST', '/api/sales', {}, PLAN), 'P', 'a write route never reads the range')
})

check('a sale read by id (the Sales page confirming a payment or status change) is protected, never a long range; an empty id is not a lookup', () => {
  const sales = (query) => routes.routeClassOf('GET', '/api/sales', query, PLAN)
  assert.equal(sales({ id: '7', limit: '2' }), 'P')
  assert.equal(sales({ id: '7', startDate: '2026-01-01', endDate: '2026-12-31' }), 'P', 'the id wins over any range')
  assert.equal(sales({ id: '' }), 'H', 'no id and no range is still the long listing')
  assert.equal(sales({ id: 'x' }), 'H', 'an id the route drops (parseSaleIdFilter keeps numbers only) lists everything: still the long listing')
  assert.equal(sales({ id: 'x,y' }), 'H')
  assert.equal(sales({ id: 'x,7' }), 'P', 'one numeric id survives')
  assert.equal(sales({ id: '7, 8' }), 'P')
  assert.equal(sales({ id: 'x', startDate: '2026-12-01', endDate: '2026-12-01' }), 'P', 'a short range with a dropped id is the short listing')
  assert.equal(sales({}), 'H')
  assert.equal(routes.routeClassOf('GET', '/api/returns', { id: '7' }, PLAN), 'H', 'only the Sales read is a lookup')
})

check('what a payment or a return reads first is protected: the unpaid sales of any age, the returns of one sale, a short list of either', () => {
  const of = (path, query) => routes.routeClassOf('GET', path, query, PLAN)
  assert.equal(of('/api/sales', { status: 'awaiting_payment' }), 'P')
  assert.equal(of('/api/sales', { status: 'awaiting_payment', startDate: '2026-01-01', endDate: '2026-12-31' }), 'P')
  assert.equal(of('/api/sales', { status: 'completed' }), 'H')
  assert.equal(of('/api/sales', { search: 'cream' }), 'H', 'a text search over every sale is the dearest list there is')
  assert.equal(of('/api/returns', { saleId: '77' }), 'P')
  assert.equal(of('/api/returns', { saleId: ' ' }), 'H')
  assert.equal(of('/api/returns', { startDate: '2026-12-01', endDate: '2026-12-31' }), 'P')
  assert.equal(of('/api/returns', { startDate: '2026-12-01', endDate: '2027-01-01' }), 'H')
  assert.equal(of('/api/sales/stats', { saleId: '77', status: 'awaiting_payment' }), 'H', 'the totals are no list')
})

check('a movements request with createdFrom and createdTo is classed by its real span, not as a long range by default', () => {
  const moves = (query) => routes.routeClassOf('GET', '/api/inventory/movements', query, PLAN)
  assert.equal(moves({ createdFrom: '2026-12-01T10:00:00.000Z', createdTo: '2026-12-01T11:00:00.000Z' }), 'N', 'one hour')
  assert.equal(moves({ createdFrom: '2026-12-01', createdTo: '2026-12-31' }), 'N', '31 days')
  assert.equal(moves({ createdFrom: '2026-12-01', createdTo: '2027-01-01' }), 'H', '32 days')
  assert.equal(moves({ createdFrom: '2026-12-01T10:00:00.000Z' }), 'H', 'half open')
  const ledger = (query) => routes.routeClassOf('GET', '/api/products/stock-ledger', query, PLAN)
  assert.equal(ledger({ createdFrom: '2026-12-01', createdTo: '2026-12-02' }), 'H', 'the stock ledger ignores createdFrom/createdTo, so they are no range there')
  assert.equal(ledger({ startDate: '2026-12-01', endDate: '2026-12-02' }), 'N', 'its own range keys still count')
  assert.equal(routes.routeClassOf('GET', '/api/sales', { createdFrom: '2026-12-01', createdTo: '2026-12-02' }, PLAN), 'H', 'and no other long-range route reads them')
  assert.equal(moves({}), 'H')
})

check('U5 the movements route gives createdFrom and createdTo precedence over startDate/endDate, and reads start_date/end_date; the class follows what the route reads', () => {
  const moves = (query) => routes.routeClassOf('GET', '/api/inventory/movements', query, PLAN)
  assert.equal(moves({ startDate: '2026-12-01', endDate: '2026-12-02', createdFrom: '2020-01-01T00:00:00Z', createdTo: '2026-12-02T00:00:00Z' }), 'H', 'the route reads about six years: the short startDate/endDate are ignored')
  assert.equal(moves({ startDate: '2020-01-01', endDate: '2026-12-02', createdFrom: '2026-12-01T00:00:00Z', createdTo: '2026-12-02T00:00:00Z' }), 'N', 'a short created window beats a long startDate/endDate')
  assert.equal(moves({ startDate: '2026-12-01', endDate: '2026-12-02', createdFrom: '2020-01-01T00:00:00Z' }), 'N', 'one half of the pair is no window (the route answers 400): startDate/endDate stand')
  assert.equal(moves({ start_date: '2026-12-01', end_date: '2026-12-02' }), 'N', 'the movements route reads the snake-case spellings')
  assert.equal(moves({ startDate: '', start_date: '2026-12-01', endDate: '', end_date: '2026-12-02' }), 'N', 'an empty startDate falls through to start_date, as the route does')
})

check('U5 from and to are read by no long-range route, and start_date/end_date by none but movements: they are not a range there', () => {
  for (const route of ['/api/sales', '/api/sales/stats', '/api/sales/stats-strip', '/api/returns', '/api/products/stock-ledger', '/api/products/7/detail-report']) {
    assert.equal(routes.routeClassOf('GET', route, { from: '2026-12-01', to: '2026-12-01' }, PLAN), 'H', `${route}: from/to`)
    assert.equal(routes.routeClassOf('GET', route, { start_date: '2026-12-01', end_date: '2026-12-01' }, PLAN), 'H', `${route}: start_date/end_date`)
    assert.equal(routes.routeClassOf('GET', route, { startDate: '2026-12-01', endDate: '2026-12-01' }, PLAN), route === '/api/sales' || route === '/api/returns' ? 'P' : 'N', `${route}: startDate/endDate`)
  }
  assert.equal(routes.routeClassOf('GET', '/api/inventory/movements', { from: '2026-12-01', to: '2026-12-01' }, PLAN), 'H', 'nor movements')
})

check('the stock-check stock sort is H, any other sort is N', () => {
  assert.equal(routes.routeClassOf('GET', '/api/inventory-checks/products', { sortBy: 'stock' }, PLAN), 'H')
  assert.equal(routes.routeClassOf('GET', '/api/inventory-checks/products', { sortBy: 'name' }, PLAN), 'N')
  assert.equal(routes.routeClassOf('GET', '/api/inventory-checks/list', { sortBy: 'stock' }, PLAN), 'H')
})

check('matching: parameter segments, the static route over the parameter one, trailing slash, unknown template is N', () => {
  assert.equal(routes.templateOf('GET', '/api/sales/123/records'), 'GET /api/sales/:id/records')
  assert.equal(routes.templateOf('GET', '/api/sales/create-receipt'), 'GET /api/sales/create-receipt')
  assert.equal(routes.templateOf('GET', '/api/customers/check-duplicate/'), 'GET /api/customers/check-duplicate')
  assert.equal(routes.templateOf('GET', '/api/nowhere/at-all'), null)
  assert.equal(routes.routeClassOf('GET', '/api/nowhere/at-all', {}, PLAN), 'N')
})

check('the stage rule: green and amber refuse nothing, red pauses H, black pauses H and N, P is never refused', () => {
  const serve = { serve: true }
  for (const zone of ['green', 'amber']) for (const cls of ['P', 'N', 'H']) assert.deepEqual(routes.admissionOf(cls, zone), serve, `${zone} ${cls}`)
  assert.deepEqual(routes.admissionOf('P', 'red'), serve)
  assert.deepEqual(routes.admissionOf('N', 'red'), serve)
  assert.deepEqual(routes.admissionOf('H', 'red'), { serve: false, code: 'read_budget_shed' })
  assert.deepEqual(routes.admissionOf('P', 'black'), serve)
  assert.deepEqual(routes.admissionOf('N', 'black'), { serve: false, code: 'read_budget_reserved' })
  assert.deepEqual(routes.admissionOf('H', 'black'), { serve: false, code: 'read_budget_reserved' })
})

;(async () => {
  let failed = 0
  for (const t of tests) {
    try { await t.fn(); console.log('ok - ' + t.name) } catch (error) { failed += 1; console.log('not ok - ' + t.name + '\n' + (error && error.message ? error.message.split('\n').slice(0, 6).join('\n') : error)) }
  }
  console.log(`${tests.length - failed}/${tests.length} passed`)
  process.exitCode = failed ? 1 : 0
})()
