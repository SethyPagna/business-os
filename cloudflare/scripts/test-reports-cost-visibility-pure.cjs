const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const file = path.join(root, 'src', 'routes', 'reports.ts')
const originalLoad = Module._load
const harmless = new Proxy(() => undefined, { get: () => harmless, apply: () => undefined })

require.extensions['.ts'] = (module, filename) => {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
}
Module._load = function(request, parent, isMain) {
  if (request === '../lib/saleTotals') return { round2: (value) => Math.round(Number(value) * 100) / 100 }
  if (request === '../lib/auth') return { requireAuth: async (c, next) => {
    const role = c.req.header('x-admin') === '1' ? 'admin' : 'employee'
    c.set('user', { id: role === 'admin' ? 1 : 2, role, role_code: role,
      permissions: JSON.stringify({ product_cost_view: c.req.header('x-cost-view') === '1', ...(c.req.header('x-courier') === '1' ? { sales: true } : {}) }) })
    return next()
  } }
  if (request === '../lib/permissions') return {
    getActionTier: (_user, area) => area === 'sales' ? 'full' : 'none',
    isAdminControlUser: (user) => user.role === 'admin',
  }
  if (request === '../lib/db') return { getDb: () => ({}) }
  if (request === '../lib/acquisitionCostAccess' || request === '../lib/courierCostAccess' || request === '../lib/reportExport' || request === '../lib/reportProfitView') return originalLoad.call(this, request, parent, isMain)
  if (request === '../lib/salesAnalytics') return new Proxy({
    SALES_GROUP_KEYS: ['branch'], BUCKET_MONEY_PLACES: 4, reportMoneyDiagnostic: () => null,
    getSalesTotals: async () => ({ ...totals }), previousPeriodFilters: () => ({}),
    getSalesGroupedReport: async () => ({ rows: [{ key: 'main', label: 'Main', ...totals }], total_groups: 1, totals: { ...totals } }),
    getSalesOverviewBlocks: async () => ({ totals: { ...totals }, couriers: [{ ...courier }],
      paymentMethods: { rows: [{ key: 'cash', label: 'Cash', ...totals }], total_groups: 1, totals: { ...totals } } }),
    getProductSalesReport: async () => ({ rows: [{ product_id: 1, product_name: 'P', line_sales_usd: 20, ...productSensitive }], total_groups: 1,
      totals: { line_sales_usd: 20, ...productSensitive } }),
    getDeliveryContactTotals: async () => [{ ...courier }],
    getBusinessSummaryPeriodRows: async () => [{ period: '2026-09-13', tx_count: 1, ...totals }],
    getBusinessSummarySalesRows: async () => [{ id: 1, cursor_at: '2026-09-13 00:00:00', receipt_number: 'R1', revenue_usd: 20, net_revenue_usd: 21, delivery_usd: 2, ...saleSensitive }],
    readSalesReportSnapshot: async () => ({ sales: [{ id: 1 }], items: [], returns: [], returnItems: [] }),
    businessSummarySalesRowsFromSnapshot: () => [{ id: 1, cursor_at: '2026-09-13 00:00:00', receipt_number: 'R1', revenue_usd: 20, net_revenue_usd: 21, delivery_usd: 2, ...saleSensitive }],
    salesTotalsFromSnapshot: () => ({ ...totals }),
    whereActiveSales: () => ({ sql: '1=1', params: {} }),
  }, { get: (target, key) => key in target ? target[key] : harmless })
  if (request === '../lib/reportMoneyPrecision') return { ReportMoneyPrecisionError: class extends RangeError {}, reportMoneyHttpError: () => ({ status: 422, message: 'bad' }) }
  if (request === '../lib/phoneSearchGuard' || request === '../lib/phoneAccess' || request === '../lib/phoneMask') return require('./harness/phone_real_modules.cjs').phoneModule(request)
  if (request.startsWith('../lib/') || request === '../index') return new Proxy({}, { get: () => harmless })
  return originalLoad.call(this, request, parent, isMain)
}

const reports = require(file)
Module._load = originalLoad

const sensitiveTotals = [
  'cost_usd','profit_usd','cost_missing_snapshot_lines','pending_cost_usd','pending_profit_usd',
  'unvalued_cost_usd','returned_cost_usd','returned_cost_shortfall_usd','delivery_actual_cost_usd',
  'delivery_actual_cost_count','delivery_margin_usd','delivery_net_usd','recognized_delivery_cost_usd',
  'pending_delivery_cost_usd','margin_pct',
  // P3-L5 (owner, Sep 14 2026): stock removed entirely, priced at COST. All
  // five leave by the cost/profit door -- including revenue_after_losses_usd,
  // because revenue_usd itself stays visible and the pair would hand a
  // non-admin the loss (and therefore the cost) by subtraction.
  'removal_loss_usd','removal_loss_qty','removal_loss_unvalued_qty','removal_loss_unvalued_rows',
  'removal_loss_broken_usd','removal_loss_lost_qty','removal_loss_unsorted_usd','removal_loss_returned_usd','removal_loss_returned_qty',
  'revenue_after_losses_usd','profit_after_losses_usd',
  'money_precision_mode','money_complete','money_unknown_cost_lines','money_contributing_rows',
]
const totals = { revenue_usd: 20, recognized_delivery_usd: 3, pending_delivery_usd: 2 }
for (const [index, key] of sensitiveTotals.entries()) totals[key] = index + 0.125
Object.assign(totals, { money_precision_mode: 'canonical_v1', money_complete: false,
  money_unknown_cost_lines: 2, money_contributing_rows: 9 })
const productSensitive = { cost_usd: 7, profit_usd: 13, cost_missing_snapshot_lines: 2, margin_pct: 65,
  money_precision_mode: 'canonical_v1', money_complete: false, money_unknown_cost_lines: 2, money_contributing_rows: 9 }
const saleSensitive = { cost_usd: 7, cost_before_floor_usd: 7, cost_missing_snapshot_lines: 2, gross_profit_usd: 13,
  money_precision_mode: 'canonical_v1', money_complete: false, money_unknown_cost_lines: 2, money_contributing_rows: 9 }

for (const input of [totals, JSON.parse(JSON.stringify(totals))]) {
  const employee = reports.gateTotals(input, false, false)
  assert.equal(employee.revenue_usd, 20)
  assert.equal(employee.recognized_delivery_usd, 3, 'customer-charged delivery remains ordinary report money')
  assert.equal(employee.pending_delivery_usd, 2)
  for (const key of sensitiveTotals) assert.equal(Object.hasOwn(employee, key), false, `${key} must be absent, not zero`)
}
const admin = reports.gateTotals(totals, true, true)
for (const key of sensitiveTotals.filter((key) => key !== 'margin_pct')) {
  assert.equal(Object.hasOwn(admin, key), true, `admin retains ${key}`)
}
assert.equal(Object.hasOwn(admin, 'margin_pct'), true)

// The kernel OMITS the removal-loss block when the window cannot be matched to
// stock movements (a payment-method/status filter, a grouped row). The gate
// must carry that absence through instead of printing "$0.00 of losses" for a
// question nobody asked -- the same absence-is-the-contract rule above.
{
  const noLosses = { revenue_usd: 20, cost_usd: 5, profit_usd: 15 }
  const adminNoLosses = reports.gateTotals(noLosses, true, true)
  for (const key of ['removal_loss_usd', 'removal_loss_qty', 'removal_loss_unvalued_rows',
    'revenue_after_losses_usd', 'profit_after_losses_usd']) {
    assert.equal(Object.hasOwn(adminNoLosses, key), false, `${key} stays absent when the kernel sent none`)
  }
  // ...and a real ZERO loss is still reported, so "no removals happened" and
  // "not applicable" stay distinguishable on the wire.
  const adminZero = reports.gateTotals({
    ...noLosses, removal_loss_usd: 0, removal_loss_qty: 0, removal_loss_unvalued_rows: 0,
    revenue_after_losses_usd: 20, profit_after_losses_usd: 15,
  }, true, true)
  assert.equal(adminZero.removal_loss_usd, 0)
  assert.equal(adminZero.profit_after_losses_usd, 15)
}

// routes/reports.ts is not the only door these figures leave by. routes/sales.ts
// keeps its OWN non-admin gate, gateSalesReportMoney, and /api/sales/day-report
// reaches it with the removal block populated (getSalesDayReport carries it).
// A key added to one gate and not the other is a live leak, not a theoretical
// one -- this is exactly how it shipped broken once. Pin both.
{
  const salesSource = fs.readFileSync(path.join(root, 'src', 'routes', 'sales.ts'), 'utf8')
  const start = salesSource.indexOf('export function gateSalesReportMoney')
  assert.ok(start > 0, 'gateSalesReportMoney still exists in routes/sales.ts')
  const end = salesSource.indexOf('...named}=row', start)
  assert.ok(end > start, 'the end of the list of hidden keys')
  const body = salesSource.slice(start, end)
  for (const key of ['removal_loss_usd', 'removal_loss_qty', 'removal_loss_unvalued_rows',
    'revenue_after_losses_usd', 'profit_after_losses_usd']) {
    assert.ok(new RegExp(`\\b${key}\\b`).test(body), `routes/sales.ts gateSalesReportMoney must also strip ${key} for non-admins`)
  }
  // The control: a public key the gate deliberately does NOT strip fails the
  // same check, so a pattern that matched anything would be caught here.
  assert.equal(/\btx_count\b/.test(body), false,
    'the transaction count stays public -- the checks above discriminate')
}

// routes/compat.ts's /api/compat/analytics and /api/compat/dashboard/startup
// are a THIRD door for the same cost_usd/profit_usd/removal-loss block
// (getSalesTotals is their source too). F1 (Sep 15 2026): this endpoint used
// to run its OWN five-key-only strip (gateRemovalLosses) that never touched
// cost_usd / profit_usd, so any role holding only the 'dashboard' permission
// -- not 'reports' or 'sales' -- still received COGS and profit on the
// Dashboard. Pin that it reuses THIS gate instead of a second bespoke one, so
// the two surfaces cannot drift apart again.
{
  const compatSource = fs.readFileSync(path.join(root, 'src', 'routes', 'compat.ts'), 'utf8')
  assert.match(compatSource, /import \{ gateTotals \} from '\.\/reports'/,
    'routes/compat.ts must reuse reports.ts gateTotals, not a second bespoke gate')
  assert.match(compatSource, /totals: gateTotals\(/, 'dashboardAnalytics totals must be gated through gateTotals')
  assert.match(compatSource, /prevTotals: gateTotals\(/, 'dashboardAnalytics prevTotals must be gated through gateTotals')
  assert.equal(/function gateRemovalLosses/.test(compatSource), false,
    'the old five-key-only gate must be retired, not left beside gateTotals as a second door')
}

for (const input of [productSensitive, JSON.parse(JSON.stringify(productSensitive))]) {
  const employee = reports.gateProductRow({ line_sales_usd: 20, ...input }, false)
  for (const key of Object.keys(productSensitive)) assert.equal(Object.hasOwn(employee, key), false, `product ${key} hidden`)
}
for (const input of [saleSensitive, JSON.parse(JSON.stringify(saleSensitive))]) {
  const employee = reports.gateBusinessSummarySaleRow({ revenue_usd: 20, ...input }, false, false)
  for (const key of Object.keys(saleSensitive)) assert.equal(Object.hasOwn(employee, key), false, `sale ${key} hidden`)
  const adminSale = reports.gateBusinessSummarySaleRow({ revenue_usd: 20, ...input }, true, true)
  for (const key of Object.keys(saleSensitive)) assert.equal(Object.hasOwn(adminSale, key), true, `admin sale retains ${key}`)
}

const courier = {
  delivery_contact_name: 'Courier', deliveries: 4, charged_fee_usd: 5, absorbed_fee_usd: 1,
  actual_cost_usd: 3, actual_cost_count: 4, linked_expense_count: 2, linked_expense_usd: 2,
  linked_expense_khr: 8000, last_expense_at: '2026-09-13', delivery_margin_usd: 2,
}
for (const input of [courier, JSON.parse(JSON.stringify(courier))]) {
  const employee = reports.gateCourierRow(input, false)
  for (const key of ['actual_cost_usd','actual_cost_count','linked_expense_count','linked_expense_usd','linked_expense_khr','last_expense_at','delivery_margin_usd']) {
    assert.equal(Object.hasOwn(employee, key), false, `courier ${key} must be absent for employee`)
  }
  assert.equal(employee.charged_fee_usd, 5)
}
assert.deepEqual(reports.gateCourierRow(courier, true), courier)

// The courier's actual cost is its own permission (sales:view_courier_cost), independent of the product-cost grant:
// the six courier keys follow canViewCourier, every cost/profit key follows canViewCosts, and an administrator holds both.
{
  const courierKeys = ['delivery_actual_cost_usd', 'delivery_actual_cost_count', 'delivery_margin_usd', 'delivery_net_usd',
    'recognized_delivery_cost_usd', 'pending_delivery_cost_usd']
  const costKeys = sensitiveTotals.filter((key) => !courierKeys.includes(key))
  const courierOnly = reports.gateTotals(totals, false, false, 2, true)
  for (const key of courierKeys) assert.equal(Object.hasOwn(courierOnly, key), true, `courier permission alone retains ${key}`)
  for (const key of costKeys) assert.equal(Object.hasOwn(courierOnly, key), false, `courier permission alone never opens ${key}`)
  assert.equal(courierOnly.revenue_usd, 20)
  assert.equal(courierOnly.delivery_actual_cost_usd, Math.round(totals.delivery_actual_cost_usd * 100) / 100, 'the figure is the kernel figure at cents, not a restated one')
  const costOnly = reports.gateTotals(totals, false, true, 2, false)
  for (const key of courierKeys) assert.equal(Object.hasOwn(costOnly, key), false, `cost grant alone never opens ${key}`)
  assert.equal(costOnly.profit_excludes_delivery, true, 'a cost grant without the courier permission still gets goods profit')
  const both = reports.gateTotals(totals, false, true, 2, true)
  for (const key of sensitiveTotals) assert.equal(Object.hasOwn(both, key), true, `cost grant plus courier permission retains ${key}`)
  assert.equal(Object.hasOwn(both, 'profit_excludes_delivery'), false, 'both grants read the full profit')
  assert.deepEqual(both, reports.gateTotals(totals, true, true), 'both grants read what an administrator reads')
  assert.deepEqual(reports.gateTotals(totals, false, false, 2, false), reports.gateTotals(totals, false, false), 'neither grant: the public row')

  const receipt = { revenue_usd: 20, ...saleSensitive }
  assert.equal(reports.gateBusinessSummarySaleRow(receipt, false, true, true).gross_profit_usd, 13, 'both grants read the receipt profit with the courier cost in it')
  assert.equal(reports.gateBusinessSummarySaleRow({ ...receipt, net_revenue_usd: 21 }, false, true, false).gross_profit_usd, 14, 'a cost grant alone reads goods profit')
  assert.equal(Object.hasOwn(reports.gateBusinessSummarySaleRow(receipt, false, false, true), 'gross_profit_usd'), false, 'the courier permission alone opens no receipt profit')
  assert.deepEqual(reports.gateCourierRow(courier, true), courier, 'a non-administrator with the permission reads the courier report row')
}

async function request(pathname, admin, costView = false, courierView = false) {
  const response = await reports.default.request(`http://local${pathname}`, { headers: { 'x-admin': admin ? '1' : '0', 'x-cost-view': costView ? '1' : '0', 'x-courier': courierView ? '1' : '0' } }, {})
  assert.equal(response.status, 200, pathname)
  return response.json()
}
function assertNoSensitive(value, label) {
  const text = JSON.stringify(value)
  for (const key of [...sensitiveTotals, ...Object.keys(productSensitive), ...Object.keys(saleSensitive),
    'actual_cost_usd','linked_expense_usd','linked_expense_khr','delivery_margin_usd']) {
    assert.equal(text.includes(`"${key}"`), false, `${label} leaks ${key}`)
  }
}

;(async () => {
  for (const [pathname, pick] of [
    ['/overview', (body) => body.sales], ['/periods?granularity=day', (body) => body.rows],
    ['/grouped?by=branch', (body) => body.rows], ['/grouped?by=product', (body) => body.rows],
    ['/grouped?by=courier', (body) => body.rows], ['/business-summary/sales?pageSize=10', (body) => body.rows],
    ['/business-summary/sales?intent=export&pageSize=10', (body) => body.rows],
  ]) {
    assertNoSensitive(pick(await request(pathname, false)), pathname)
    const adminBody = pick(await request(pathname, true))
    assert.match(JSON.stringify(adminBody), /"cost_usd"|"actual_cost_usd"/, `${pathname} admin retains sensitive detail`)
  }
  // Owner, 17 Nov 2026: product cost and profit follow the product_cost_view grant (one switch for both), admin by default. Owner, 16 Nov 2026: the
  // courier's actual cost is its own permission (sales:view_courier_cost, on for staff). The administrator is the control (asserted in the loop above);
  // the four cells cover every cost x courier combination. With the cost grant but no courier permission, profit is restated on goods only.
  const everyGrant = [[false, false], [true, false], [false, true], [true, true]]
  const courierKeys = ['delivery_actual_cost_usd', 'delivery_actual_cost_count', 'delivery_margin_usd', 'delivery_net_usd', 'recognized_delivery_cost_usd', 'pending_delivery_cost_usd']
  for (const pathname of ['/business-summary/sales?pageSize=10', '/business-summary/sales?intent=export&pageSize=10']) {
    const denied = await request(pathname, false)
    for (const [cost, courier] of everyGrant) {
      const granted = await request(pathname, false, cost, courier)
      assert.equal(granted.is_admin, false, 'a cost grant does not grant administrator control')
      assert.equal(granted.rows.length, 1)
      assert.equal(granted.rows[0].revenue_usd, denied.rows[0].revenue_usd, 'public revenue is unchanged by the grant')
      const label = `${pathname} cost=${cost} courier=${courier}`
      if (!cost) {
        assertNoSensitive(granted.rows, label)
        assert.equal(Object.hasOwn(granted.rows[0], 'profit_excludes_delivery'), false, label + ': no profit at all, so no flag')
      } else {
        for (const key of Object.keys(saleSensitive)) assert.equal(Object.hasOwn(granted.rows[0], key), true, label + ': the cost grant retains ' + key)
        // AL finding L4 (13 Oct 2026): a receipt's gross profit carries its courier cost (fee - courier), so a cost viewer without the courier
        // permission gets the goods profit -- net revenue 21 less cost 7 = 14, not the 13 that included delivery.
        assert.equal(granted.rows[0].gross_profit_usd, courier ? 13 : 14, label + ': profit is the full receipt profit only with the courier permission')
        assert.equal(Object.hasOwn(granted.rows[0], 'profit_excludes_delivery'), !courier, label + ': goods-only profit says so')
      }
      if (pathname.includes('intent=export')) {
        const text = JSON.stringify(granted.totals)
        for (const key of ['cost_usd', 'profit_usd']) assert.equal(text.includes('"' + key + '"'), cost, label + ': export totals carry ' + key + ' exactly when the cost grant is held')
        for (const key of courierKeys) assert.equal(Object.hasOwn(granted.totals, key), courier, label + ': export totals carry ' + key + ' exactly when the courier permission is held')
      }
    }
    assert.equal((await request(pathname, true)).rows[0].gross_profit_usd, 13, `${pathname}: the administrator keeps the full receipt profit`)
    if (pathname.includes('intent=export')) {
      assert.match((await request(pathname, true)).export_token, /^[a-f0-9]{64}$/)
      assert.notEqual((await request(pathname, true)).export_token, denied.export_token, 'actual export tokens bind the visible cost authority')
      assert.notEqual((await request(pathname, false, true, true)).export_token, denied.export_token, 'the token of a cost-grant holder binds the cost authority too')
      assert.equal((await request(pathname, true)).totals.cost_usd, 0.125, 'authorized export totals carry the 4-place sum of the rows')
    }
  }
  for (const [pathname, pick] of [['/overview', (body) => body.sales.totals], ['/periods?granularity=day', (body) => body.rows[0]],
    ['/grouped?by=branch', (body) => body.rows[0]]]) {
    for (const [cost, courier] of everyGrant) {
      const seen = pick(await request(pathname, false, cost, courier))
      const label = `${pathname} cost=${cost} courier=${courier}`
      for (const key of ['cost_usd', 'profit_usd', 'margin_pct', 'removal_loss_usd']) {
        assert.equal(Object.hasOwn(seen, key), cost, `${label}: ${key} follows the cost grant alone`)
      }
      assert.equal(Object.hasOwn(seen, 'profit_excludes_delivery'), cost && !courier, `${label}: goods-only profit is flagged exactly for a cost viewer without the courier permission`)
      for (const key of courierKeys) {
        assert.equal(Object.hasOwn(seen, key), courier, `${label}: ${key} follows the courier permission alone`)
      }
    }
    const adminSeen = pick(await request(pathname, true))
    for (const key of ['cost_usd', 'profit_usd', ...courierKeys]) assert.equal(Object.hasOwn(adminSeen, key), true, `${pathname}: the administrator reads ${key}`)
    assert.equal(Object.hasOwn(adminSeen, 'profit_excludes_delivery'), false, `${pathname}: the administrator's profit is the full figure`)
  }
  for (const pathname of ['/overview', '/grouped?by=courier']) {
    const rows = (body) => body.sales ? body.sales.couriers : body.rows
    for (const [cost, courier] of everyGrant) {
      assert.equal(Object.hasOwn(rows(await request(pathname, false, cost, courier))[0], 'actual_cost_usd'), courier, `${pathname} cost=${cost} courier=${courier}: the courier row cost follows the courier permission alone`)
    }
    assert.equal(Object.hasOwn(rows(await request(pathname, true))[0], 'actual_cost_usd'), true, `${pathname}: the administrator does`)
  }
  console.log('PASS product cost and profit follow the cost grant on every report (cost and profit together); the courier cost follows its own permission')
  console.log('PASS mounted overview/day/group/export employee and admin payload parity')
  console.log('PASS report totals/day/group/export gates hide actual and derived delivery costs for employees and retain them for admins')
})().catch((error) => { console.error(error); process.exitCode = 1 })

const source = fs.readFileSync(file, 'utf8')
assert.match(source, /out\.sales = \{[\s\S]*totals: gateTotals\(totals[\s\S]*previous: previous \? gateTotals/)
assert.match(source, /periodRows\.map\(\(r\) => gateTotals/)
assert.match(source, /getSalesGroupedReport[\s\S]*\.map\(\(r\) => gateTotals/)
assert.match(source, /totals = gateTotals\(report\.totals/)
assert.match(source, /totals = gateProductRow\(report\.totals/)
assert.match(source, /getDeliveryContactTotals[\s\S]*\.map\(\(row\) => gateCourierRow/)
// L3 (17 Nov 2026): no gate may default the cost flag to "is an administrator"; every caller passes the helper's answer (typecheck proves it).
assert.doesNotMatch(source, /canViewCosts = isAdmin/, 'reports.ts gates take the cost flag from the caller')
assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'sales.ts'), 'utf8'), /canViewCosts\s*=\s*isAdmin/, 'sales.ts gateSalesReportMoney takes the cost flag from the caller')
