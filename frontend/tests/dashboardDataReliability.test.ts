import assert from 'node:assert/strict'
import fs from 'node:fs'
import { normalizeDashboardGrossMetrics } from '../src/api/dashboardTransport.ts'

const dashboard = fs.readFileSync(new URL('../src/components/dashboard/Dashboard.tsx', import.meta.url), 'utf8')
const branchesHub = fs.readFileSync(new URL('../src/components/branches/BranchesHubPage.tsx', import.meta.url), 'utf8')
const products = fs.readFileSync(new URL('../src/components/products/Products.tsx', import.meta.url), 'utf8')
const methods = fs.readFileSync(new URL('../src/api/methods.ts', import.meta.url), 'utf8')
const transport = fs.readFileSync(new URL('../src/api/dashboardTransport.ts', import.meta.url), 'utf8')
const compat = fs.readFileSync(new URL('../../cloudflare/src/routes/compat.ts', import.meta.url), 'utf8')
const statsRangeRow = fs.readFileSync(new URL('../src/components/shared/StatsRangeRow.tsx', import.meta.url), 'utf8')
const toolbarStyles = fs.readFileSync(new URL('../src/components/shared/toolbarButtonStyles.ts', import.meta.url), 'utf8')

assert.doesNotMatch(methods, /getDashboard[\s\S]{0,120}\(\)\s*=>\s*\(\{\}\)/, 'dashboard reads should not fall back to an empty object that looks like real data')
assert.doesNotMatch(methods, /getAnalytics[\s\S]{0,200}\(\)\s*=>\s*\(\{\}\)/, 'analytics reads should not fall back to an empty object that looks like real data')

assert.match(dashboard, /function isDashboardSummaryPayload/, 'dashboard should validate summary payloads before rendering them')
assert.match(dashboard, /function isDashboardAnalyticsPayload/, 'dashboard should validate analytics payloads before rendering them')
assert.match(dashboard, /Number\.isFinite\(Number\(totals\?\.revenue_usd\)\)/, 'analytics validation must reject an empty totals object that would render as fake zero revenue')
assert.match(dashboard, /Number\.isFinite\(Number\(totals\?\.tx_count\)\)/, 'analytics validation must use the tx_count field returned by the analytics API')
assert.doesNotMatch(dashboard, /totals\?\.transaction_count/, 'analytics validation must not require the nonexistent transaction_count field')
assert.match(dashboard, /if \(!isDashboardAnalyticsPayload\(data\)\)[\s\S]{0,220}normalizeDashboardAnalyticsPayload\(data\)/, 'dashboard must validate the raw response before filling defaults')
assert.doesNotMatch(dashboard, /setSummary\(\{\}\)/, 'dashboard should preserve the previous summary when refresh fails')
assert.match(dashboard, /const \[summaryError, setSummaryError\]/, 'dashboard should track summary load errors separately')
assert.match(dashboard, /const \[analyticsError, setAnalyticsError\]/, 'dashboard should track analytics load errors separately')
assert.match(dashboard, /Showing saved dashboard totals/, 'dashboard should explain when it is showing saved/stale totals')
assert.match(dashboard, /Analytics unavailable/, 'dashboard should distinguish analytics failures from genuine no-data states')
assert.doesNotMatch(dashboard, /PortalMenu/, 'dashboard detail rows should open directly without an extra menu step')
assert.match(dashboard, /setProductDetail\(\{ \.\.\.p, insightType: 'low_stock' \}\)/, 'dashboard low-stock rows should open direct item details')
assert.match(dashboard, /setProductDetail\(\{ \.\.\.p, insightType: 'out_of_stock' \}\)/, 'dashboard out-of-stock rows should open direct item details')
// Re-anchored to the LIVE BestHourCard wiring: the old `openHourDetail(h,
// i + 1)` string lived only inside a dead `className="hidden"` copy of the
// section, which is now deleted (the pin was passing on zombie markup).
assert.match(dashboard, /onOpenHour=\{openHourDetail\}/, 'dashboard best-hour card should be wired to the hour detail view')
assert.match(dashboard, /onOpenHour\(hour, index \+ 1\)/, 'dashboard best-hour rows should open a detail view')
assert.match(dashboard, /const openInventoryOverview = useCallback\(/, 'dashboard should expose a direct inventory follow-through action')
assert.match(dashboard, /DASHBOARD_INVENTORY_FOCUS_KEY/, 'dashboard should persist a focused inventory handoff when drilling into stock alerts')
assert.match(dashboard, /DASHBOARD_STOCK_ALERT_SCROLL_THRESHOLD_PX/, 'dashboard stock alerts should append another family page near the list bottom')
assert.match(dashboard, /getDashboardStockAlerts\(\{ state, page, pageSize: DASHBOARD_STOCK_ALERT_PAGE_SIZE \}\)/, 'dashboard-only users must load stock alert pages through the dashboard-authorized endpoint')
assert.match(dashboard, /lowStockListRef\.current\.scrollTop = 0[\s\S]{0,120}outOfStockListRef\.current\.scrollTop = 0/, 'leaving an alert page must reset both scroll positions')
assert.match(dashboard, /setLowStockRows\(\[\]\)[\s\S]{0,120}setOutOfStockRows\(\[\]\)/, 'leaving the dashboard must clear both alert lists')
assert.match(statsRangeRow, /triggerClassName=\{compact[\s\S]*?flex h-10 !min-h-10 min-w-0 w-full[\s\S]*?flex h-10 !min-h-10 min-w-0 w-full/, 'both compact and standard shared date pickers use the canonical toolbar height without forcing intrinsic-width overflow')
assert.match(dashboard, /className=\{toolbarIconButtonClassName\}/, 'dashboard export should use the canonical icon action style')
assert.match(toolbarStyles, /toolbarIconButtonClassName = 'inline-flex h-10 min-h-10 w-10/, 'the shared export action should use the canonical toolbar dimensions')
assert.match(statsRangeRow, /data-date-presets/, 'dashboard presets should be owned by the shared Stats row')
// The dashboard's default window is TODAY -- the business day, exactly like
// the list pages (user, 2026-09-03) -- and it governs the FLOW cards only.
assert.doesNotMatch(dashboard, /offsetDate\(-6\)/, 'dashboard must not default to a rolling seven-day window')
assert.match(dashboard, /getDashboardStartup\(query\),\s*label,/, 'summary refresh must receive the canonical range, including exact UTC bounds')
assert.match(dashboard, /getDashboardStartup\(query\),\s*'Dashboard analytics',/, 'analytics refresh must receive the same canonical range')
assert.match(transport, /appendQuery\('\/api\/dashboard', query\)/, 'dashboard summary transport must forward range parameters')
assert.match(compat, /startDate: String\(query\.startDate \|\| today\)/, 'the dashboard API fallback range must be today as well')
// G39 item 1 added a third parameter: the cache context the shared stock
// overview needs (request origin + waitUntil). The selected range is still the
// second, and the route still forwards the request's own query.
assert.match(compat, /async function dashboardSummary\(env: Env, query: Record<string, string>, overviewCtx: DashboardStockOverviewContext\)/, 'dashboard summary must accept the selected range')
assert.match(compat, /dashboardSummary\(c\.env, c\.req\.query\(\), dashboardOverviewContext\(c\)\)/, 'dashboard summary routes must forward the selected range query')
// The selected range scopes the sales/returns tiles and the recent-sales
// feed. It must NOT scope the inventory alert cards: a product that is out of
// stock cannot sell, so restricting them to "products sold in the range"
// emptied the out-of-stock alert exactly when it mattered. See
// cloudflare/scripts/test-compat-dashboard-daterange-pure.cjs for the
// behavioral proof against real sqlite.
assert.doesNotMatch(compat, /productInRangeClause/, 'inventory alert cards must not be scoped to products sold in the selected range')
// The stock block now comes from the shared overview, handed no range, branch
// or params; the overview itself reads the plain active catalog.
assert.match(compat, /loadDashboardStockOverview\(env, overviewCtx\)/, 'dashboard stock block must come from the shared catalog-wide overview with no range argument')
const stockOverview = fs.readFileSync(new URL('../../cloudflare/src/lib/dashboardStockOverview.ts', import.meta.url), 'utf8')
const familyStockStats = fs.readFileSync(new URL('../../cloudflare/src/lib/familyStockStats.ts', import.meta.url), 'utf8')
// the one-pass statement text is in familyStockOverviewSql, which precedes getFamilyStockOverview
const overviewFn = familyStockStats.slice(familyStockStats.indexOf('export function familyStockOverviewSql'))
assert.match(overviewFn, /FROM products p\s+LEFT JOIN products parent ON parent\.id = p\.parent_id\s+WHERE \$\{stockVisibleProductSql\(\)\}\s+GROUP BY 1/, 'dashboard stock stats must stay catalog-wide so the card badges match their lists')
assert.doesNotMatch(overviewFn, /@startDate|@endDate|@branchId|sale_items/, 'dashboard stock stats must not be scoped by the selected range, branch or sales')
// The expiry alerts are one reader for the Dashboard and the bell; it takes how far ahead to look and nothing else.
assert.match(stockOverview, /readExpiringProducts\(db, 'product', \w+\)/, 'dashboard expiry alerts must come from the shared reader')
const expiryAlerts = fs.readFileSync(new URL('../../cloudflare/src/lib/expiryAlerts.ts', import.meta.url), 'utf8')
assert.doesNotMatch(expiryAlerts, /@startDate|@endDate|@branchId|branch_id|sale_items/, 'dashboard expiry alerts must stay catalog-wide')
assert.match(dashboard, /getDashboardSaleItemCount/, 'dashboard sale details should expose a total item count')
assert.match(dashboard, /t\('cashier'\)[\s\S]{0,220}getDashboardSaleItemCount\(recentSaleDetail\)/, 'dashboard sale details should include Cashier and Items')
assert.match(dashboard, /modal-scroll grid grid-cols-2 gap-2 p-4/, 'dashboard sale details should use compact two-per-row facts')
assert.ok(/compact-analytics-legend [^"]*flex-nowrap/.test(dashboard) && (dashboard.match(/<ChartLegend /g) || []).length === 2, 'both analytics legends should stay compact on one row')
assert.doesNotMatch(dashboard, /getBusinessTimezoneOffsetHours/, 'business-hour analytics must not apply the UTC+7 offset twice')
assert.match(dashboard, /summary\?\.expiring_count/, 'expiry preview badge should show the complete backend count, not the ten-row preview length')
assert.match(dashboard, /createPortal\([\s\S]*recentSaleDetail[\s\S]*document\.body/, 'dashboard sale details should portal above the page layer')
assert.match(dashboard, /rpt_pending_credit', 'Not Paid'/, 'Not Paid is a positive revenue annotation in the dashboard drill')
assert.match(dashboard, /normalizeDashboardGrossMetrics\(row\)/, 'period trend rows must use the same pre-discount gross normalization as the headline')
assert.match(dashboard, /analytics: displayAnalytics/, 'dashboard exports must receive the normalized headline and trend metrics')

const normalized = normalizeDashboardGrossMetrics({
  gross_sales_usd: 90,
  item_discount_usd: 10,
  discount_usd: 5,
  total_discount_usd: 15,
  revenue_usd: 85,
  pending_revenue_usd: 25,
})
assert.equal(normalized.gross_sales_usd, 100, 'gross adds recognized item discount exactly once')
assert.equal(normalized.discount_usd, 15, 'discounts use the complete discount field exactly once')
assert.equal(normalized.revenue_usd, 85, 'revenue keeps server kernel arithmetic')
assert.equal(normalized.pending_revenue_usd, 25, 'credit stays included and positive')
assert.equal(normalizeDashboardGrossMetrics({ gross_sales_usd: 90, item_discount_usd: 10, discount_usd: 5 }).discount_usd, 15, 'legacy payloads derive total discounts from invoice plus item discounts')
assert.equal(normalizeDashboardGrossMetrics({ gross_sales_usd: 100, item_discount_usd: 0, discount_usd: 0 }).gross_sales_usd, 100, 'zero discounts may legitimately leave gross equal to revenue')
// Aug 31 2026: the Branches hub's Products slice was removed as redundant
// with the Products page, so the handoff chain is now: Dashboard writes the
// inventory-focus key -> BranchesHubPage consumes it and FORWARDS a
// 'products' drill to the Products page (carrying the stock filter) via the
// products-focus key -> Products.tsx consumes that and applies the filter.
assert.match(branchesHub, /sessionStorage\.getItem\(DASHBOARD_INVENTORY_FOCUS_KEY\)/, 'the Branches hub should consume the dashboard stock-drill handoff')
assert.match(branchesHub, /bos:dashboard:products-focus/, 'the Branches hub should forward a products drill to the Products page')
assert.match(branchesHub, /navigateTo\('products'\)/, 'the Branches hub should navigate the forwarded drill to the Products page')
assert.match(products, /bos:dashboard:products-focus/, 'the Products page should consume the forwarded dashboard stock drill')
assert.match(products, /setStockFilter\(stockState\)/, 'the Products page should apply the forwarded stock filter')

// F1 (Sep 15 2026): cost_usd / profit_usd are admin-only money, gated by the
// SAME reports.ts gateTotals routes/compat.ts's dashboardAnalytics now reuses
// (test-reports-cost-visibility-pure.cjs pins the server side). A non-admin
// dashboard permission gets no profit_usd at all -- never a real 0 -- so the
// Gross Profit card must be omitted rather than print $0.00 or NaN.
assert.match(dashboard, /const aHasProfit = aSeesCost && typeof analytics\?\.totals\?\.profit_usd === 'number'/,
  'the Gross Profit card must be presence-signalled, not defaulted with || 0')
assert.match(dashboard, /\.\.\.\(aHasProfit \? \[\{\s*\n\s*id: 'profit'/,
  'the profit card must be omitted entirely (like Reports hides its profit column) when the server sent no profit_usd')

// p5/losses (Sep 15 2026, owner: "i see the report says row removed has 1
// no cost price. this is impossible find issue and fix"): the unvalued-rows
// note must be gated on the count being > 0, never printed for a 0/absent
// count (which would read as "an unpriced row exists" when none does) and
// never silently skipped when the count IS positive (which would hide the
// exact defect the owner reported).
assert.match(dashboard, /const aRemovalUnvalued = unitsWithoutCost\(analytics\?\.totals\)/,
  'the units without a cost come from the one reader (0 when there are none), so the > 0 gate below is well-defined')
assert.match(dashboard, /const aRemovalLossLabel = aRemovalUnvalued > 0\s*\n\s*\? `\$\{fmtUSD\(aRemovalLoss\)\}, \$\{withoutCostText\(aRemovalUnvalued, translateOr\)\}`/,
  'rpt_note_removal_unvalued must only be appended to the loss label when aRemovalUnvalued > 0')

console.log('PASS dashboard data reliability guards')
