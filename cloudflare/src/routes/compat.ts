import { Hono } from 'hono'
import { ACQUISITION_COST_TEXT_PATTERNS, acquisitionCostResponses, canViewAcquisitionCosts } from '../lib/acquisitionCostAccess'
import { getDb } from '../lib/db'
import { anyOfSql, filterIds } from '../lib/filterPicks'
import { cacheIdentity } from '../lib/cacheKey'
import { requireAuth } from '../lib/auth'
import type { Env } from '../index'
import { getSystemJob, listCloudflareBackups, listSystemJobs, storeSystemJob } from '../lib/backup'
import { buildDriveOauthStartUrl, completeDriveOauth, consumeDriveOauthState, disconnectDrive, driveSyncStatus, updateDrivePreferences } from '../lib/googleDrive'
import { enqueueDriveRestoreStageJob, enqueueDriveSyncJob } from '../lib/driveSyncQueue'
import { canAuthorizeDriveSync } from '../lib/driveSyncAuthority'
import { hasPermission, hasAnyPermission, isAdminControlUser, getActionTier, type PermissionUser } from '../lib/permissions'
import { getPlanLimits, resolvePlanTier } from '../lib/planTier'
import { planGate } from '../lib/planGuard'
import { planHasFeature } from '../lib/productPlan'
import { readAllQuotas } from '../lib/quotaGuard'
import { audit, auditRefusalOnce, buildAuditLogRetentionDeleteSql } from '../lib/audit'
import { decodeAuditCursor } from '../lib/auditLogQuery'
import { canSeeFullPhones } from '../lib/phoneAccess'
import { searchableColumnSql } from '../lib/phoneSearchGuard'
import { readAuditLogPage } from '../lib/auditLogPage'
import { COURIER_COST_TEXT_PATTERN, canViewCourierCost, redactAuditRows } from '../lib/courierCostAccess'
import { getGoogleLoginPublicConfig } from '../lib/googleOauth'
import { BUCKET_MONEY_PLACES, DASHBOARD_TOP_ROWS, applyLiveProductNames, dashboardRankingRows, getSalesTotalsAndPeriodSeries, getSalesTotalsWithoutLosses, reportCustomerNameExpr, returnSaleCancelledSql, previousPeriodFilters, shiftWindowBound, shiftWindowWhere, type DashboardProductRow } from '../lib/salesAnalytics'
import { DASHBOARD_RANKING_ROWS, openDashboardRankingsCache, type DashboardRankingsCacheContext } from '../lib/dashboardRankingsCache'
import { getFamilyStockAlertPage, type FamilyStockAlertState } from '../lib/familyStockStats'
import { loadDashboardStockOverview, type DashboardStockOverviewContext } from '../lib/dashboardStockOverview'
import { readExpiringProducts } from '../lib/expiryAlerts'
import { readSwitch } from '../lib/readSwitches'
import { removedProductsWithStock } from '../lib/removedStock'
import { loadLowStockConfig } from '../lib/lowStockSettings'
import { localRangeClockError, isLocalRangeClock, businessToday, localDateAtOrAfter, localDateAtOrBefore, localDateRangeClause, localTimeRangeClause } from '../lib/businessDateWindow'
import { continuousReadWindowSql, parseContinuousReadWindow } from '../lib/continuousReadWindow'
import { actorSnapshot } from '../lib/actorSnapshot'
import { branchHistoryNameSql } from '../lib/stockInSessionsQuery'
import { secretEncryptionStatus } from '../lib/secretCrypto'
import { gateTotals } from './reports'

const app = new Hono<{ Bindings: Env; Variables: { user: any } }>()
const DASHBOARD_STOCK_ALERT_PAGE_SIZE = 10
const DASHBOARD_STOCK_ALERT_MAX_PAGE_SIZE = 50
app.use('/system/audit-logs', acquisitionCostResponses)
app.use('/dashboard', acquisitionCostResponses)
app.use('/dashboard/*', acquisitionCostResponses)
app.use('/analytics', acquisitionCostResponses)

// Shared gate matching backend's requirePermission/requireAnyPermission for
// the system/backup/audit endpoints below -- previously these only checked
// `requireAuth` (any logged-in user), which let any authenticated account
// (e.g. a cashier role) view full audit logs, disconnect Google Drive, kick
// off backup jobs, etc. Ported to match legacy's actual permission map.
function denyUnless(c: any, ...perms: string[]) {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Authentication required' }, 401)
  if (!hasAnyPermission(user, perms)) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  return null
}

// NOTE: there is deliberately no `app.use('*', requireAuth)` here. That
// existed before and blanket-guarded every route in this file, including
// the ones below that are explicitly meant to be public (organizations
// bootstrap/search, auth capability probes, system bootstrap, etc.) -- it
// made them 401 unconditionally, not just around login/logout. Guard only
// the specific paths that actually need a session, matching what each
// handler further down actually does.
//
// These were written as `app.use('/dashboard*', ...)` -- a bare trailing
// `*`, which Hono does NOT treat as a wildcard. Verified directly against
// the bundled Hono: `/categories*` matches neither `/categories` nor
// `/categories/1`, so all thirteen of these guards were dead code matching
// nothing, and had been since they were written. Most of the paths below
// were protected anyway, by an accident of mount order (routes/lookups.ts,
// contacts.ts, system.ts, notifications.ts, importJobs.ts and friends are
// all mounted BEFORE this router in index.ts and carry their own gates) or
// by each handler's own denyUnless()/requireAuth argument -- but
// `/transfers` was neither, so `GET /api/transfers` returned live
// stock-transfer rows to a completely unauthenticated caller. Found by
// probing all 37 routes in this file with no session; it was the only one
// that answered 200.
//
// `/prefix/*` is the form Hono actually matches, and it covers the bare
// `/prefix` too (also verified). Kept as real guards rather than deleted:
// they are the defence-in-depth layer that should have caught /transfers
// on its own instead of relying on another router happening to be mounted
// first.
for (const prefix of [
  '/categories', '/units', '/dashboard', '/analytics', '/inventory',
  '/notifications', '/system', '/returns', '/customers', '/suppliers',
  '/delivery-contacts', '/import-jobs', '/transfers',
]) {
  app.use(`${prefix}/*`, requireAuth)
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

type DashboardDateRange = {
  startDate: string
  endDate: string
  granularity: string
  allTime: boolean
  createdFrom?: string
  createdTo?: string
}

// Missing dates retain the legacy TODAY default. An explicit rangeScope=all
// is different: it is emitted only when the Dashboard deliberately selects
// All time and leaves both endpoints empty, so it must stay unbounded instead
// of being silently relabelled Today.
function dateRange(query: Record<string, string>): DashboardDateRange {
  const today = businessToday()
  const allTime = String(query.rangeScope || '').trim().toLowerCase() === 'all'
    && query.startDate === ''
    && query.endDate === ''
  const range: DashboardDateRange = {
    startDate: String(query.startDate || today),
    endDate: String(query.endDate || today),
    granularity: ['week', 'month'].includes(String(query.granularity || 'day')) ? String(query.granularity) : 'day',
    allTime,
  }
  if (allTime) {
    range.startDate = ''
    range.endDate = ''
  } else {
    const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
      && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
      && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
    if (Boolean(query.startDate) !== Boolean(query.endDate)
      || !validDate(range.startDate) || !validDate(range.endDate) || range.startDate > range.endDate) {
      throw new Error('startDate and endDate must be valid, ordered YYYY-MM-DD dates supplied together')
    }
  }
  if (query.createdFrom !== undefined || query.createdTo !== undefined) {
    // Dashboard endpoints represent UTC instants, not a recurring daily time
    // mask. Reject rollovers and precision the shared second-resolution SQL
    // cannot preserve. ISO UTC and SQLite UTC shapes are both accepted.
    const validBound = (value: string | undefined) => {
      if (!value || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.000)?Z?$/.test(value)) return null
      const normalized = shiftWindowBound(value)
      return normalized === value.slice(0, 19).replace('T', ' ') ? normalized : null
    }
    const createdFrom = validBound(query.createdFrom)
    const createdTo = validBound(query.createdTo)
    if (allTime || !query.startDate || !query.endDate || !createdFrom || !createdTo || createdFrom >= createdTo) {
      throw new Error('createdFrom and createdTo must be ordered UTC timestamps supplied together with the date range')
    }
    range.createdFrom = createdFrom
    range.createdTo = createdTo
  }
  return range
}

function dashboardRangeError(query: Record<string, string>): string | null {
  try { dateRange(query); return null } catch (error) {
    return error instanceof Error ? error.message : 'Invalid dashboard date range'
  }
}

function dashboardRangeParams(range: DashboardDateRange, branchId?: string | null): Record<string, unknown> {
  return {
    ...(range.allTime ? {} : { startDate: range.startDate, endDate: range.endDate }),
    ...shiftWindowWhere('s', range).params,
    ...(branchId ? { branchId } : {}),
  }
}

function dashboardRangeClause(alias: string, range: DashboardDateRange): string {
  if (range.allTime) return '1 = 1'
  return [localDateRangeClause(`${alias}.created_at`), ...shiftWindowWhere(alias, range).clauses].join(' AND ')
}

function emptySummary() {
  return {
    today_count: 0,
    today_total: 0,
    today_total_khr: 0,
    today_return_count: 0,
    today_return_usd: 0,
    all_total: 0,
    all_total_khr: 0,
    cost_in: 0,
    cost_out: 0,
    cost_in_khr: 0,
    cost_out_khr: 0,
    product_count: 0,
    in_stock_count: 0,
    low_stock_count: 0,
    out_of_stock_count: 0,
    stock_value_usd: 0,
    stock_value_khr: 0,
    low_stock: [],
    out_of_stock: [],
    expiring_products: [],
    expiring_count: 0,
    recent_sales: [],
  }
}

async function dashboardSummary(env: Env, query: Record<string, string>, overviewCtx: DashboardStockOverviewContext) {
  const range = dateRange(query)
  const db = getDb(env)
  // The owner's low-stock switch/amount/scope is read once inside
  // loadDashboardStockOverview and used by BOTH the badge counts and the
  // card's lists below them -- the two are rendered together on
  // Dashboard.tsx, so they must be built from the same number or the card
  // contradicts its own heading. One statement builds both (G39 item 1).
  const branchId = query.branchId || null
  const params = dashboardRangeParams(range, branchId)
  const saleBranchClause = (alias: string) => branchId ? ` AND ${alias}.branch_id = @branchId` : ''
  // The selected Start->End range scopes everything that is a MOVEMENT:
  // sales, returns and the recent-sales feed. It deliberately does NOT
  // scope the STOCK surfaces -- the product/in-stock/low/out counts, the
  // stock value, and the low-stock / out-of-stock / expiring alert lists and
  // their counts -- which report current on-hand state for the whole active
  // catalog. The stock/alert cards are the deliberate exception to the
  // one-range-scopes-list-and-stats convention (user, 2026-09-03): a period
  // figure may appear inside such a card as a secondary line, never as its
  // face value.
  //
  // An earlier revision restricted those to "products that had a recognized
  // sale in the range". That inverts the alert: a product which is out of
  // stock cannot sell, so anything out of stock for the whole window
  // dropped off the out-of-stock card exactly when it mattered most, and
  // the same trap applied more weakly to low stock and expiry. The
  // low-stock/out-of-stock badge counts come from getFamilyStockStats and
  // are rendered directly above those lists (Dashboard.tsx), so they are
  // scoped identically -- a range-scoped badge over a catalog-wide list
  // would disagree with itself.
  // Family-aware counts (see familyStockStats.ts) so this dashboard tile
  // agrees with the family-grouped pagination total on Products/Inventory
  // -- previously a flat COUNT(*)/SUM() here counted every variant row (and
  // group-header placeholder rows) individually, overcounting vs. those
  // listing pages whenever grouped products existed.
  // today_* and all_* below both read the same window-scoped `sales` rows
  // (same WHERE clause, same params) -- historical naming from when they
  // scoped two different windows, kept for API back-compat. Previously two
  // separate queries recomputed the identical SUM twice; one query with a
  // COUNT now backs both.
  // The stock/alert block (stats, low/out previews, expiring list + count) is
  // the catalog-wide, range- and branch-independent half of this response:
  // lib/dashboardStockOverview.ts computes it in one family pass plus two
  // index-served expiry statements, shared and cached under the 'products' +
  // 'stock' cache versions, so a stock write is visible on the next load.
  const [salesTotals, todayReturns, stockOverview, recentSales] = await Promise.all([
    db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(total_usd), 0) AS total_usd, COALESCE(SUM(total_khr), 0) AS total_khr
      FROM sales
      WHERE ${dashboardRangeClause('sales', range)} AND COALESCE(sale_status, 'completed') <> 'cancelled'${saleBranchClause('sales')}
    `).get(params),
    // RETURN-DATE ACTIVITY, customer scope only: "how many refunds were
    // processed in this window, and for how much". It is NOT the kernel
    // reversal of this window's revenue -- a refund belongs to its SALE's
    // bucket -- so nothing may subtract it from a revenue figure.
    //
    // FIXED Sep 6 2026 (owner ask N6): the scope predicate was missing, so a
    // SUPPLIER return (goods sent back to a supplier, no customer money
    // involved) was counted and its total_refund_usd added to what the
    // Dashboard labels customer refunds. Every sibling returns query in this
    // file already carries this predicate; this one did not.
    db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(total_refund_usd), 0) AS total_usd
      FROM returns
      WHERE ${dashboardRangeClause('returns', range)}
        AND COALESCE(return_scope, 'customer') = 'customer'
        AND COALESCE(status, 'completed') <> 'cancelled'${saleBranchClause('returns')}
        AND NOT ${returnSaleCancelledSql('returns')}
    `).get(params),
    loadDashboardStockOverview(env, overviewCtx),
    db.prepare(`
      SELECT id, receipt_number, created_at, sale_status, status_before_return, return_state, delivery_pending, branch_name, ${reportCustomerNameExpr('sales.')} AS customer_name, cashier_name, total_usd, total_khr,
        (SELECT COALESCE(SUM(quantity), 0) FROM sale_items WHERE sale_id = sales.id) AS item_count
      FROM sales
      WHERE ${dashboardRangeClause('sales', range)}${saleBranchClause('sales')}
      ORDER BY created_at DESC, id DESC
      LIMIT 10
    `).all(params),
  ])

  return {
    ...emptySummary(),
    today_count: num((salesTotals as Record<string, unknown>)?.count),
    today_total: num((salesTotals as Record<string, unknown>)?.total_usd),
    today_total_khr: num((salesTotals as Record<string, unknown>)?.total_khr),
    today_return_count: num((todayReturns as Record<string, unknown>)?.count),
    today_return_usd: num((todayReturns as Record<string, unknown>)?.total_usd),
    all_total: num((salesTotals as Record<string, unknown>)?.total_usd),
    all_total_khr: num((salesTotals as Record<string, unknown>)?.total_khr),
    product_count: stockOverview.inventory.total_products,
    in_stock_count: stockOverview.inventory.in_stock,
    low_stock_count: stockOverview.inventory.low_stock,
    out_of_stock_count: stockOverview.inventory.out_of_stock,
    stock_value_usd: stockOverview.inventory.stock_value_usd,
    stock_value_khr: stockOverview.inventory.stock_value_khr,
    low_stock: stockOverview.low.items,
    out_of_stock: stockOverview.out.items,
    low_stock_preview_limit: stockOverview.low.pageSize,
    out_of_stock_preview_limit: stockOverview.out.pageSize,
    low_stock_preview_truncated: stockOverview.low.hasMore,
    out_of_stock_preview_truncated: stockOverview.out.hasMore,
    expiring_products: stockOverview.expiring || [],
    expiring_count: num(stockOverview.expiringCount),
    // When the stock figures above were computed (UTC ISO): they may be a few minutes old, and the Dashboard says so.
    stock_as_of: stockOverview.asOf,
    recent_sales: (recentSales || []).map((sale) => ({
      ...sale,
      // The relational sale_items table is canonical.  Do not derive this
      // from the legacy sales.items JSON, which was empty for older and some
      // recent writes and caused real sales to display as 0 items.
      item_count: num((sale as Record<string, unknown>).item_count),
    })),
  }
}

function omitSupplierReturnMoney(row: unknown): Record<string, unknown> {
  const { supplier_compensation_usd: _compensation, loss_usd: _loss, ...rest } = (row || {}) as Record<string, unknown>
  return rest
}

async function dashboardAnalytics(env: Env, query: Record<string, string>, user: PermissionUser, rankingsContext: DashboardRankingsCacheContext) {
  const isAdmin = isAdminControlUser(user)
  const canViewCosts = canViewAcquisitionCosts(user)
  const canViewCourier = canViewCourierCost(user)
  const db = getDb(env)
  const range = dateRange(query)
  const { startDate, endDate, granularity, createdFrom, createdTo } = range
  const filters = { startDate, endDate, createdFrom, createdTo, branchId: query.branchId || null }
  const analyticsParams = dashboardRangeParams(range, filters.branchId)
  const branchClause = (alias: string) => filters.branchId ? ` AND ${alias}.branch_id = @branchId` : ''
  // Opened first: the versions it keys on must not be newer than the snapshot the rankings come from.
  const rankingsCache = await openDashboardRankingsCache(env, rankingsContext, filters)
  const [
    { totals, periodSeries: periodData, lossPeriods, byPayment, byBranch, topCustomers: rankedCustomers = [], hourlyDist, topProducts: rankedProducts = [], topProductsQty: rankedProductsQty = [] },
    prevTotals,
    periodReturns,
    periodSupplierReturns,
  ] = await Promise.all([
    // The payment-method and branch cards, the top customers, top products (by revenue and by quantity) and busy
    // hours are more views of that one snapshot (kernel buckets, 4 places), not SQL of their own.
    //
    // P11-14: totals and periodData are the SAME window read twice through
    // independent full snapshot fetches before this change -- readSalesReportSnapshot
    // keyset-pages sales/sale_items/returns/return_items TWICE each as a
    // concurrent-write guard, so the pair cost four full paginated reads of
    // identical rows. Over an all-time window that serialized into enough D1
    // round trips to exceed the request budget before finishing, which showed
    // up as a hang rather than a fast, honest error. One shared snapshot read
    // now backs both figures (see getSalesTotalsAndPeriodSeries).
    getSalesTotalsAndPeriodSeries(env, filters, granularity as 'day' | 'week' | 'month', DASHBOARD_RANKING_ROWS),
    // The card compares revenue and sale count with the previous period; the removal-loss block is not part of that.
    range.allTime ? Promise.resolve({}) : getSalesTotalsWithoutLosses(env, previousPeriodFilters(filters)),
    db.prepare(`
      WITH matching_returns AS (
        SELECT r.id, r.total_refund_usd
        FROM returns r
        WHERE ${dashboardRangeClause('r', range)}
          AND COALESCE(r.return_scope, 'customer') = 'customer'
          AND COALESCE(r.status, 'completed') <> 'cancelled'${branchClause('r')}
          AND NOT ${returnSaleCancelledSql('r')}
      )
      SELECT COUNT(*) AS return_count,
             COALESCE(SUM(total_refund_usd), 0) AS refund_usd,
             COALESCE((SELECT SUM(ri.quantity) FROM return_items ri JOIN matching_returns mr2 ON mr2.id = ri.return_id), 0) AS items_returned
      FROM matching_returns
    `).get(analyticsParams),
    db.prepare(`
      SELECT COUNT(*) AS return_count,
             COALESCE(SUM(r.supplier_compensation_usd), 0) AS supplier_compensation_usd,
             COALESCE(SUM(r.supplier_loss_usd), 0) AS loss_usd
      FROM returns r
      WHERE ${dashboardRangeClause('r', range)}
        AND COALESCE(r.return_scope, 'customer') = 'supplier'
        AND COALESCE(r.status, 'completed') <> 'cancelled'${branchClause('r')}
    `).get(analyticsParams),
  ])
  // The "view more" lists are these same rankings, deeper: hand them on, keep the card's top rows.
  rankingsCache?.write('top_customers', rankedCustomers)
  rankingsCache?.write('top_products', rankedProducts)
  rankingsCache?.write('top_products_qty', rankedProductsQty)
  const topCustomers = rankedCustomers.slice(0, DASHBOARD_TOP_ROWS)
  // Products show under their CURRENT name (a merged or renamed product), one lookup for both lists.
  const [topProducts, topProductsQty] = await applyLiveProductNames(env, [rankedProducts.slice(0, DASHBOARD_TOP_ROWS), rankedProductsQty.slice(0, DASHBOARD_TOP_ROWS)])
  return {
    // cost_usd / profit_usd and the removal-loss pair are the SAME admin-only
    // money reports.ts's gateTotals already gates -- reused rather than
    // re-implemented so the two surfaces cannot drift apart (F1, Sep 15
    // 2026: this endpoint previously ran its own five-key strip and left
    // cost_usd / profit_usd ungated, so a non-admin dashboard permission
    // still saw COGS and profit).
    totals: gateTotals((totals || {}) as unknown as Record<string, unknown>, isAdmin, canViewCosts, 2, canViewCourier),
    prevTotals: gateTotals((prevTotals || {}) as unknown as Record<string, unknown>, isAdmin, canViewCosts, 2, canViewCourier),
    periodReturns: periodReturns || {},
    // Supplier loss and compensation reconstruct the acquisition cost: omitted (not zeroed) unless cost is visible (View product costs; owner, 17 Nov 2026).
    periodSupplierReturns: canViewCosts ? (periodSupplierReturns || {}) : omitSupplierReturnMoney(periodSupplierReturns),
    // The period rows are the same money as the totals above, so they pass
    // the same gate (AL finding L4: they used to reach every dashboard caller
    // with cost, profit and the courier cost intact). 4-place bucket rows.
    periodData: (periodData || []).map((row) => gateTotals(row as unknown as Record<string, unknown>, isAdmin, canViewCosts, BUCKET_MONEY_PLACES, canViewCourier)),
    // Broken, lost and not sorted per period, for the graph. Cost money: absent for everyone else, so that not even the day of a loss shows.
    ...(canViewCosts && lossPeriods ? { lossPeriods } : {}),
    byPayment: byPayment || [],
    byBranch: byBranch || [],
    topProducts: topProducts || [],
    topProductsQty: topProductsQty || [],
    topCustomers,
    hourlyDist: hourlyDist || [],
  }
}

// P11-16: every dashboard card whose row is truncated for the compact grid
// (recent sales, expiring products, top products/customers) offered a "View
// more" float, but the float replayed the SAME already-truncated array the
// card itself received -- only the low-stock/out-of-stock cards actually
// fetched more. This endpoint gives every other card a real full-list read,
// same window/branch scope as /dashboard and /analytics, bounded generously
// (not literally unbounded -- see DASHBOARD_INSIGHT_LIST_LIMIT) so a float
// can never trigger the kind of unbounded scan P11-14 removed elsewhere.
type DashboardInsightKind = 'recent_sales' | 'expiring_products' | 'top_products' | 'top_products_qty' | 'top_customers'
const DASHBOARD_INSIGHT_LIST_LIMIT = DASHBOARD_RANKING_ROWS

async function dashboardInsightList(env: Env, query: Record<string, string>, kind: DashboardInsightKind, rankingsContext: DashboardRankingsCacheContext) {
  const db = getDb(env)
  const range = dateRange(query)
  const branchId = query.branchId || null

  if (kind === 'recent_sales') {
    const params = dashboardRangeParams(range, branchId)
    const saleBranchClause = branchId ? ' AND sales.branch_id = @branchId' : ''
    const rows = await db.prepare(`
      SELECT id, receipt_number, created_at, sale_status, status_before_return, return_state, delivery_pending, branch_name, ${reportCustomerNameExpr('sales.')} AS customer_name, cashier_name, total_usd, total_khr,
        (SELECT COALESCE(SUM(quantity), 0) FROM sale_items WHERE sale_id = sales.id) AS item_count
      FROM sales
      WHERE ${dashboardRangeClause('sales', range)}${saleBranchClause}
      ORDER BY created_at DESC, id DESC
      LIMIT ${DASHBOARD_INSIGHT_LIST_LIMIT}
    `).all(params)
    const items = (rows || []).map((sale) => ({ ...(sale as Record<string, unknown>), item_count: num((sale as Record<string, unknown>).item_count) }))
    return { items, truncated: items.length >= DASHBOARD_INSIGHT_LIST_LIMIT }
  }

  if (kind === 'expiring_products') {
    // Same catalog-wide scope as the card -- not range/branch scoped, see
    // dashboardSummary's own comment on why the expiry alert is deliberately
    // the exception to the one-range-scopes-everything convention.
    const { rows, total } = await readExpiringProducts(db, 'product', DASHBOARD_INSIGHT_LIST_LIMIT)
    return { items: rows, truncated: total > rows.length }
  }

  // top_products / top_products_qty / top_customers: the same verified snapshot
  // and the same kernel rankings dashboardAnalytics reads for these three cards,
  // just with more rows kept, so the list can never disagree with its card. The
  // card has just stored them (lib/dashboardRankingsCache.ts); with nothing stored
  // the list reads one snapshot and builds only the ranking it shows.
  const filters = { startDate: range.startDate, endDate: range.endDate, createdFrom: range.createdFrom, createdTo: range.createdTo, branchId }
  const rankingsCache = await openDashboardRankingsCache(env, rankingsContext, filters)
  let rows = await rankingsCache?.read(kind) ?? null
  if (!rows) {
    rows = await dashboardRankingRows(env, filters, kind, DASHBOARD_INSIGHT_LIST_LIMIT)
    rankingsCache?.write(kind, rows)
  }
  const items = kind === 'top_customers' ? rows : (await applyLiveProductNames(env, [rows as DashboardProductRow[]]))[0]
  return { items, truncated: items.length >= DASHBOARD_INSIGHT_LIST_LIMIT }
}

// The shared stock overview's cache key lives on this request's origin, and
// its cache write runs after the response (waitUntil). A context without an
// execution context (a pure test calling app.request) simply skips the wait.
// The asker (organisation, the branch the Dashboard was opened on, whether they may see costs) is what read switch dash_overview_5m keys its
// five-minute copy on, so a body is shared only between askers who may see the same thing; the switch OFF never reads these.
function dashboardOverviewContext(c: { req: { url: string; query(name: string): string | undefined }; env: Env; get(key: 'user'): any; executionCtx: { waitUntil(promise: Promise<unknown>): void } }): DashboardStockOverviewContext & DashboardRankingsCacheContext {
  return {
    requestUrl: c.req.url,
    user: c.get('user') as DashboardRankingsCacheContext['user'],
    waitUntil(promise) {
      try { c.executionCtx.waitUntil(promise) } catch { void promise.catch(() => {}) }
    },
    org: cacheIdentity(c).org,
    branchScope: String(c.req.query('branchId') || '').trim(),
    costGrant: canViewAcquisitionCosts(c.get('user')) ? 'cost' : 'nocost',
  }
}

// NOTE: /users and /roles routes moved to routes/users.ts (proper admin-
// control/self-service permission model, primary-admin guardrails, and
// duplicate-identity checks that this file's old generic
// insertTableRow/updateTableRow stub never had). See index.ts's mount
// order -- routes/users.ts is mounted before this file so it wins.
app.get('/dashboard', async (c) => {
  const denied = denyUnless(c, 'dashboard')
  if (denied) return denied
  const rangeError = dashboardRangeError(c.req.query())
  if (rangeError) return c.json({ error: rangeError }, 400)
  return c.json(await dashboardSummary(c.env, c.req.query(), dashboardOverviewContext(c)))
})
app.get('/dashboard/stock-alerts', async (c) => {
  const denied = denyUnless(c, 'dashboard')
  if (denied) return denied
  const rawState = String(c.req.query('state') || '').toLowerCase()
  if (rawState !== 'low' && rawState !== 'out') {
    return c.json({ error: 'state must be low or out' }, 400)
  }
  const page = Math.max(1, Number.parseInt(c.req.query('page') || '1', 10) || 1)
  const pageSize = Math.min(
    DASHBOARD_STOCK_ALERT_MAX_PAGE_SIZE,
    Math.max(1, Number.parseInt(c.req.query('pageSize') || String(DASHBOARD_STOCK_ALERT_PAGE_SIZE), 10) || DASHBOARD_STOCK_ALERT_PAGE_SIZE),
  )
  const listWalk = await readSwitch(c.env, 'list_walk')
  const result = await getFamilyStockAlertPage({
    db: getDb(c.env),
    lowStock: await loadLowStockConfig(c.env),
    state: rawState as FamilyStockAlertState,
    page,
    pageSize,
    listWalk,
    removed: listWalk ? await removedProductsWithStock(c.env) : null,
  })
  return c.json(result)
})
app.get('/analytics', async (c) => {
  const denied = denyUnless(c, 'dashboard')
  if (denied) return denied
  const rangeError = dashboardRangeError(c.req.query())
  if (rangeError) return c.json({ error: rangeError }, 400)
  return c.json(await dashboardAnalytics(c.env, c.req.query(), c.get('user'), dashboardOverviewContext(c)))
})
app.get('/dashboard/insight-list', async (c) => {
  const denied = denyUnless(c, 'dashboard')
  if (denied) return denied
  const rangeError = dashboardRangeError(c.req.query())
  if (rangeError) return c.json({ error: rangeError }, 400)
  const kind = String(c.req.query('insight') || '')
  const validKinds: DashboardInsightKind[] = ['recent_sales', 'expiring_products', 'top_products', 'top_products_qty', 'top_customers']
  if (!validKinds.includes(kind as DashboardInsightKind)) {
    return c.json({ error: 'insight must be one of ' + validKinds.join(', ') }, 400)
  }
  return c.json(await dashboardInsightList(c.env, c.req.query(), kind as DashboardInsightKind, dashboardOverviewContext(c)))
})
app.get('/dashboard/startup', async (c) => {
  const denied = denyUnless(c, 'dashboard')
  if (denied) return denied
  const rangeError = dashboardRangeError(c.req.query())
  if (rangeError) return c.json({ error: rangeError }, 400)
  const [summary, analytics] = await Promise.all([
    dashboardSummary(c.env, c.req.query(), dashboardOverviewContext(c)),
    dashboardAnalytics(c.env, c.req.query(), c.get('user'), dashboardOverviewContext(c)),
  ])
  return c.json({ summary, analytics })
})

// notifications/summary is now a real route -- see ./notifications.ts


// auth.ts (mounted at /api/auth) now owns /auth/verification-capabilities
// and /auth/otp/status/:id for real -- registered before this router in
// index.ts, so these definitions here would have been unreachable dead
// code even before this comment. Removed to avoid the two drifting.

app.get('/system/config', (c) => c.json({
  publicUrl: c.env.BUSINESS_OS_PUBLIC_URL,
  adminUrl: c.env.BUSINESS_OS_ADMIN_URL,
  runtime: 'cloudflare-workers',
}))

app.get('/system/bootstrap', (c) => c.json({
  config: {
    publicUrl: c.env.BUSINESS_OS_PUBLIC_URL,
    adminUrl: c.env.BUSINESS_OS_ADMIN_URL,
    runtime: 'cloudflare-workers',
  },
  debugLog: { entries: [] },
}))

app.get('/system/debug/log', (c) => c.json({ entries: [] }))
app.get('/system/audit-logs', requireAuth, async (c) => {
  // audit_log view tier (Part 557 slice 7): 'view' sees ONLY the caller's own
  // entries (own-scoped, matching "audit log shows only for the user"); 'full'
  // (or an admin-control user) sees everyone's and may filter by user. A 'view'
  // value fails the old strict denyUnless('audit_log'), so gate on the tier.
  const user = c.get('user')
  const tier = getActionTier(user, 'audit_log', 'view')
  if (tier === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const ownOnly = tier === 'view'
  if (ownOnly && !(Number(user?.id) > 0)) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const cursor = c.req.query('cursor')
  if (cursor && !decodeAuditCursor(cursor)) return c.json({ error: 'Invalid cursor' }, 400)
  try {
    // Own-scoping is enforced HERE by locking the reader to the caller's id
    // (never trusting the client's userId param for a view user); the lock
    // applies to the rows and to the per-user roster alike.
    const page = await readAuditLogPage(getDb(c.env), {
      search: c.req.query('search'),
      action: c.req.query('action'),
      entity: c.req.query('entity'),
      // One record's trail, for the per-record Records / Field history floats.
      entityId: c.req.query('entityId'),
      section: c.req.query('section'),
      userId: c.req.query('userId'),
      lockedUserId: ownOnly ? Number(user?.id) : undefined,
      startDate: c.req.query('startDate'),
      endDate: c.req.query('endDate'),
      createdFrom: c.req.query('createdFrom'),
      createdTo: c.req.query('createdTo'),
      startTime: c.req.query('startTime'),
      endTime: c.req.query('endTime'),
      order: c.req.query('order'),
      cursor,
      pageSize: c.req.query('pageSize'),
      counts: c.req.query('counts'),
      // The responses below redact these costs after the query, so the search must not be able to find them either.
      phoneTextBlocked: !canSeeFullPhones(user),
      hiddenTextPatterns: [...(canViewCourierCost(user) ? [] : [COURIER_COST_TEXT_PATTERN]), ...(canViewAcquisitionCosts(user) ? [] : ACQUISITION_COST_TEXT_PATTERNS)],
    })
    // The courier's actual cost leaves here by the same permission as everywhere else.
    return c.json({ ...page, items: redactAuditRows(page.items, user) })
  } catch (error) {
    if (error instanceof RangeError) return c.json({ error: error.message }, 400)
    // A db error is a 500, never an empty 200 that reads as "no logs": the
    // client falls back to its local mirror (and says so) instead of
    // presenting an error as an empty trail.
    console.error('[audit-logs] load failed', error)
    return c.json({ error: 'Failed to load audit logs', code: 'audit_logs_failed' }, 500)
  }
})
app.delete('/system/audit-logs/retention', requireAuth, async (c) => {
  const denied = denyUnless(c, 'audit_log')
  if (denied) return denied
  const user = c.get('user')
  if (!isAdminControlUser(user)) return c.json({ error: 'Administrator access required.' }, 403)
  const { AUDIT_LOG_RETENTION_FLOOR_DAYS } = await import('../lib/auditRetentionPolicy')
  const olderThanDays = Number.parseInt(c.req.query('olderThanDays') || '30', 10) || 30
  if (olderThanDays < AUDIT_LOG_RETENTION_FLOOR_DAYS) {
    return c.json({ error: `Audit logs are kept for at least ${AUDIT_LOG_RETENTION_FLOOR_DAYS} days.`, code: 'invalid_audit_retention_days' }, 400)
  }
  const confirmedQuery = String(c.req.query('confirm') || '').toLowerCase()
  let body: { confirm?: boolean; currentPassword?: unknown } = {}
  try {
    body = (await c.req.json<{ confirm?: boolean; currentPassword?: unknown }>()) ?? {}
  } catch (_) { /* no body sent, fall through to query param */ }
  if (body.confirm !== true && confirmedQuery !== 'true' && confirmedQuery !== '1') {
    return c.json({ error: 'Confirmation is required to clear old audit logs.' }, 400)
  }
  const { denyUnlessCurrentPassword } = await import('../lib/destructiveStepUp')
  const passwordDenied = await denyUnlessCurrentPassword(c, body, 403)
  if (passwordDenied) return passwordDenied
  // Raw column against a full 'YYYY-MM-DD HH:MM:SS' cutoff (matches audit_logs'
  // own CURRENT_TIMESTAMP shape), batched by id -- same fix as the scheduled
  // retention in lib/audit.ts:140-147: the old `date(created_at) < @cutoff`
  // wrapped the column, defeating any index and forcing a full-table scan, and
  // deleted in ONE unbounded statement that could exceed D1's per-statement
  // budget on a large backlog.
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ')
  const db = getDb(c.env)
  let deleted = 0
  for (;;) {
    const result = await db.prepare(buildAuditLogRetentionDeleteSql()).run({ cutoff })
    const n = (result as any)?.meta?.changes ?? (result as any)?.changes ?? 0
    deleted += n
    if (n < 5000) break
  }
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'audit_log_retention_delete', 'audit_log', null, { olderThanDays, cutoffDate: cutoff, deleted })
  return c.json({ ok: true, deleted })
})
// The legacy deleted-sale audit ledger (migration 0088): every line the old
// system's cashiers deleted from a cart or bill, preserved verbatim as
// evidence -- these rows never touched sales or stock. Read-only, gated by
// audit_log like the audit trail it sits beside on Review & Logs. Timestamps
// are stored UTC; date filters compare the Bangkok calendar day (+7h).
app.get('/system/legacy-deleted-sales', requireAuth, async (c) => {
  const denied = denyUnless(c, 'audit_log')
  if (denied) return denied
  const query = c.req.query()
  let continuousWindow
  try { continuousWindow = parseContinuousReadWindow(query) } catch (error) {
    if (error instanceof RangeError) return c.json({ error: error.message }, 400)
    throw error
  }
  const page = Math.max(1, Number.parseInt(query.page || '1', 10) || 1)
  const pageSize = Math.min(200, Math.max(1, Number.parseInt(query.page_size || '50', 10) || 50))

  const conditions: string[] = []
  const params: Record<string, unknown> = {}
  const cashier = String(query.cashier || '').trim()
  // An account without the full-phone grant reads a cashier saved under a number, and a reason that quotes one, as empty: the response
  // masks both, so the filter and the search read what the screen shows (the projection's own rule, searchableColumnSql; review E2).
  const phoneAccess = { fullPhone: canSeeFullPhones(c.get('user')) }
  if (cashier && cashier !== 'all') {
    conditions.push(`lower(trim(${searchableColumnSql({ sql: "COALESCE(d.cashier_name, d.deleted_by, '')", key: 'cashier_name' }, phoneAccess)})) = lower(trim(@cashier))`)
    params.cashier = cashier
  }
  const search = String(query.search || '').trim().toLowerCase()
  if (search) {
    conditions.push(`(
      lower(COALESCE(d.product_name, '')) LIKE @search
      OR lower(COALESCE(d.source_product_name, '')) LIKE @search
      OR lower(COALESCE(d.source_code, '')) LIKE @search
      OR lower(COALESCE(d.invoice_no, '')) LIKE @search
      OR lower(COALESCE(d.reference_no, '')) LIKE @search
      OR lower(COALESCE(${searchableColumnSql('d.deletion_reason', phoneAccess)}, '')) LIKE @search
      OR lower(COALESCE(${searchableColumnSql('d.bill_delete_reason', phoneAccess)}, '')) LIKE @search
    )`)
    params.search = `%${search}%`
  }
  // A date bound requires a recorded deletion time (a range filter that
  // quietly matched undated rows would misreport; they stay reachable with
  // no date filter set).
  const from = String(query.from || '').slice(0, 10)
  const to = String(query.to || '').slice(0, 10)
  if (continuousWindow) {
    conditions.push(continuousReadWindowSql('d.deleted_at'))
    Object.assign(params, continuousWindow)
  } else {
    if (from) { conditions.push(`d.deleted_at IS NOT NULL AND ${localDateAtOrAfter('d.deleted_at', '@from')}`); params.from = from }
    if (to) { conditions.push(`d.deleted_at IS NOT NULL AND ${localDateAtOrBefore('d.deleted_at', '@to')}`); params.to = to }
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

  try {
    const db = getDb(c.env)
    type DeletedRow = {
      id: number; event_key: string; event_started_at: string | null; event_ended_at: string | null
      invoice_no: string | null; reference_no: string | null; cashier_name: string | null
      bill_delete_reason: string | null; deleted_at: string | null; deleted_by: string | null
      deletion_reason: string | null; product_id: number | null; source_product_name: string
      product_name: string | null; source_code: string | null; quantity: number
      unit_price_usd: number; discount_raw: string | null; total_usd: number
    }
    type DeletedTotals = { events: number; lines: number; units: number; value_usd: number }
    const [rows, totals, cashiers] = await Promise.all([
      db.prepare(`
        SELECT d.id, d.event_key, d.event_started_at, d.event_ended_at, d.invoice_no, d.reference_no,
               d.cashier_name, d.bill_delete_reason, d.deleted_at, d.deleted_by, d.deletion_reason,
               d.product_id, d.source_product_name, d.product_name, d.source_code,
               d.quantity, d.unit_price_usd, d.discount_raw, d.total_usd
        FROM legacy_deleted_sale_items d
        ${where}
        ORDER BY d.deleted_at DESC, d.id DESC
        LIMIT @limit OFFSET @offset
      `).all<DeletedRow>({ ...params, limit: pageSize, offset: (page - 1) * pageSize }),
      db.prepare(`
        SELECT COUNT(DISTINCT d.event_key) AS events, COUNT(*) AS lines,
               COALESCE(SUM(d.quantity), 0) AS units, COALESCE(SUM(d.total_usd), 0) AS value_usd
        FROM legacy_deleted_sale_items d ${where}
      `).get<DeletedTotals>(params),
      db.prepare(`
        SELECT lower(trim(COALESCE(cashier_name, deleted_by, ''))) AS key,
               MAX(trim(COALESCE(cashier_name, deleted_by, ''))) AS name, COUNT(*) AS line_count
        FROM legacy_deleted_sale_items
        WHERE trim(COALESCE(cashier_name, deleted_by, '')) <> ''
        GROUP BY lower(trim(COALESCE(cashier_name, deleted_by, '')))
        ORDER BY name COLLATE NOCASE ASC
      `).all<{ key: string; name: string; line_count: number }>(),
    ])
    const round2 = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100
    return c.json({
      items: rows || [],
      totals: {
        events: Number(totals?.events) || 0,
        lines: Number(totals?.lines) || 0,
        units: Math.round((Number(totals?.units) || 0) * 1000) / 1000,
        value_usd: round2(totals?.value_usd),
      },
      page,
      page_size: pageSize,
      total_lines: Number(totals?.lines) || 0,
      meta: { cashiers },
    })
  } catch (error) {
    // Same fail-loud rule as /system/audit-logs above: a db error must not
    // render as an empty ledger.
    console.error('[deleted-sale-ledger] load failed', error)
    return c.json({ error: 'Failed to load the deleted-sale ledger', code: 'deleted_sale_ledger_failed' }, 500)
  }
})

// GET is read-only; the R2 write/delete probe is POST (a GET must not write).
app.get('/system/integration-doctor', requireAuth, (c) => runIntegrationDoctor(c, false))
app.post('/system/integration-doctor', requireAuth, (c) => runIntegrationDoctor(c, true))

async function runIntegrationDoctor(c: any, deep: boolean) {
  const denied = denyUnless(c, 'backup', 'drive_credentials')
  if (denied) return denied
  let ok = true

  // Read here and not from lib/sql: many tests load this route with their own list of modules.
  const database: Record<string, unknown> = { ok: true, status: 'ok', message: c.env.DB_BACKEND === 'libsql' ? 'The database is reachable.' : 'Cloudflare D1 is reachable.' }
  try {
    await c.env.DB.prepare('SELECT 1 AS ok').first()
  } catch (error) {
    ok = false
    database.ok = false
    database.status = 'needs_attention'
    console.error('[integration-doctor] D1 query failed', error)
    database.message = c.env.DB_BACKEND === 'libsql' ? 'Database query failed' : 'D1 query failed'
  }

  const objectStorage: Record<string, unknown> = { driver: 'r2', ok: true, status: 'ok', message: 'R2 (ASSETS) bucket is bound.' }
  if (deep) {
    try {
      const key = `system/doctor-${crypto.randomUUID()}.txt`
      await c.env.ASSETS.put(key, 'ok')
      await c.env.ASSETS.delete(key)
      objectStorage.writeReadDelete = { ok: true }
    } catch (error) {
      ok = false
      objectStorage.ok = false
      objectStorage.status = 'needs_attention'
      console.error('[integration-doctor] R2 write/delete failed', error)
      objectStorage.message = 'R2 write/delete failed'
      objectStorage.writeReadDelete = { ok: false }
    }
  }

  let backupCheck: Record<string, unknown> = { ok: true, status: 'ok', message: 'R2 backups are reachable.' }
  try {
    const backups = await listCloudflareBackups(c.env)
    backupCheck = { ok: true, status: 'ok', message: `${backups.length} backup(s) stored in R2.`, count: backups.length, keep: 2, keepScheduled: getPlanLimits(c.env).scheduledBackupKeep, intervalHours: 24, cadence: 'daily-after-close' }
  } catch (error) {
    ok = false
    console.error('[integration-doctor] R2 backup listing failed', error)
    backupCheck = { ok: false, status: 'needs_attention', message: 'R2 backup listing failed' }
  }

  // This was hard-coded `ok: true, 'configured'` -- it reported a healthy
  // queue on a deployment with no queue binding at all, which is exactly the
  // configuration the doctor exists to catch. Read the binding.
  const importQueueBound = !!c.env.IMPORT_QUEUE
  const mediaQueueBound = !!c.env.MEDIA_QUEUE
  const queue = importQueueBound
    ? {
        ok: true,
        status: 'configured',
        message: mediaQueueBound
          ? 'Cloudflare Queues configured.'
          : 'Import queue configured; the media queue binding is missing, so uploaded images are normalized by the 6-hourly sweep instead of on upload.',
        queues: mediaQueueBound ? ['business-os-import', 'business-os-media'] : ['business-os-import'],
      }
    : {
        ok: false,
        status: 'needs_attention',
        message: 'No IMPORT_QUEUE binding on this deployment. Imports and bulk deletes still run, but inline inside the request that starts them (see lib/queueDispatch.ts), so a large one will be cut short by the CPU limit. Check [[queues.producers]] in the config this Worker was deployed from.',
        queues: mediaQueueBound ? ['business-os-media'] : [],
      }
  // ...and it counts towards the overall verdict. It never did before,
  // because it was a literal true.
  if (!queue.ok) ok = false

  // DuckDB/Parquet has no equivalent in a Workers isolate (no native modules,
  // no filesystem) -- this deployment never uses it, so report that plainly
  // instead of the old Postgres-era pass/fail semantics.
  const analytics = { ok: true, status: 'not_applicable', message: c.env.DB_BACKEND === 'libsql' ? 'Not used on Cloudflare Workers; queries run directly against the database.' : 'Not used on Cloudflare Workers; queries run directly against D1.' }

  let googleDrive: Record<string, unknown>
  if (!planHasFeature(c.env, 'gdrive')) {
    googleDrive = { ok: true, status: 'not_in_plan', message: 'Google Drive is not part of your plan.', connected: false }
  } else try {
    const drive = (await driveSyncStatus(c.env)).item
    // Without a Google client a stored connection cannot copy anything either.
    googleDrive = !drive.configured ? {
      ok: true, status: 'not_set_up', message: 'Google Drive is not set up for this shop.', connected: false,
    } : {
      ok: true,
      status: drive.connected ? 'ok' : 'optional',
      message: drive.connected
        ? `Connected${drive.accountEmail ? ` as ${drive.accountEmail}` : ''}. Optional off-Cloudflare backup mirror.`
        : 'Configured but not connected yet.',
      connected: !!drive.connected,
    }
  } catch (_) {
    googleDrive = { ok: true, status: 'optional', message: 'Optional mirror; configure OAuth before sync.' }
  }

  const googleLoginConfig = getGoogleLoginPublicConfig(c.env)
  const googleLogin = {
    ok: true,
    status: googleLoginConfig.enabled ? 'ok' : 'optional',
    message: googleLoginConfig.enabled ? 'Google login is configured.' : 'Google login needs a client ID and client secret.',
    enabled: !!googleLoginConfig.enabled,
  }

  const checks = { database, objectStorage, queue, analytics, googleDrive, googleLogin, backup: backupCheck }
  // Is APP_ENCRYPTION_KEY usable (boolean only, never the value)? Without it
  // every secret write is refused (lib/secretCrypto.ts). The doctor also
  // answers backup-only accounts, so this readout is added for admins only.
  if (isAdminControlUser(c.get('user'))) {
    const secretEncryption = secretEncryptionStatus(c.env.APP_ENCRYPTION_KEY)
    Object.assign(checks, { secretEncryption })
    if (!secretEncryption.ok) ok = false
  }
  // tier rides in `runtime` beside objectStorageDriver: the doctor is where
  // someone looks when production behaves like a smaller machine than they
  // expect, and "which plan is this deployment on" is the first question.
  const runtime = { objectStorageDriver: 'r2', tier: resolvePlanTier(c.env), quotas: await readAllQuotas(c.env) }
  return c.json({ item: { checks, runtime }, checks, ok })
}

// -----------------------------------------------------------------------
// Filesystem / Postgres-only diagnostics from the Docker-era backend.
// These have no meaningful Cloudflare equivalent: Workers have no local
// disk to browse/pick a folder on, and this deployment is D1 (SQLite),
// not Postgres, so there is no "scale migration" to prepare/run. Rather
// than leaving these to silently 404 (which the frontend could mistake
// for a network error), they respond honestly so Settings can show
// "Not applicable in Cloudflare mode" instead of a spinner or blank error.
// See frontend/src/components/settings/DataStorageSettings.tsx, which now
// hides the corresponding buttons entirely in Workers mode.
// -----------------------------------------------------------------------
const NOT_APPLICABLE_CLOUD = { error: 'Not applicable when running fully on Cloudflare -- there is no local filesystem or Postgres instance to manage.', code: 'not_applicable_cloud_mode' }
app.post('/system/data-path', requireAuth, (c) => c.json(NOT_APPLICABLE_CLOUD, 410))
app.delete('/system/data-path', requireAuth, (c) => c.json(NOT_APPLICABLE_CLOUD, 410))
app.post('/system/scale-migration/prepare', requireAuth, (c) => c.json(NOT_APPLICABLE_CLOUD, 410))
app.post('/system/scale-migration/run', requireAuth, (c) => c.json(NOT_APPLICABLE_CLOUD, 410))
app.post('/system/browse-dir', requireAuth, (c) => c.json(NOT_APPLICABLE_CLOUD, 410))
app.post('/system/open-path', requireAuth, (c) => c.json(NOT_APPLICABLE_CLOUD, 410))
app.post('/system/pick-folder', requireAuth, (c) => c.json(NOT_APPLICABLE_CLOUD, 410))

app.get('/system/data-path', (c) => c.json({ runtime: 'cloudflare-workers', dataPath: c.env.DB_BACKEND === 'libsql' ? 'Turso and Cloudflare R2' : 'Cloudflare D1/R2' }))
app.get('/system/scale-migration/status', (c) => c.json({ item: null }))
// Real Google Drive OAuth + one-way backup push -- see lib/googleDrive.ts
// for exactly what's implemented (connect/disconnect/status + pushing the
// existing R2 backup snapshot into Drive) vs. what's explicitly still out
// of scope (a continuous bi-directional per-file mirror).
const DRIVE_OAUTH_CALLBACK_PATH = '/system/drive-sync/oauth/callback'
// Each Drive route checks sign-in (requireAuth) and its permission first, then this plan check. Status (so a screen
// can tell whether a connection is still stored), disconnect and forget-credentials never call it: seeing and removing
// a stored Google connection is allowed on every plan.
function driveNotInPlan(c: any) {
  return planGate(c, 'gdrive')
}
app.get('/system/drive-sync/status', requireAuth, async (c) => {
  const denied = denyUnless(c, 'backup', 'drive_credentials')
  if (denied) return denied
  return c.json(await driveSyncStatus(c.env))
})
// P1-2: connecting a Drive destination, or leaving sync switched on, decides
// where every scheduled FULL backup (costs included) is uploaded -- so both
// need what taking a backup copy home needs: `backup` plus cost-view (see
// lib/driveSyncAuthority.ts). Switching sync OFF stays a plain
// Drive-credentials action, so anyone holding the Drive credentials grant can still stop the uploads.
const DRIVE_SYNC_AUTHORITY_ERROR = { error: 'Only an administrator can connect or enable Google Drive sync.', code: 'drive_sync_authority_required' }
app.post('/system/drive-sync/preferences', requireAuth, async (c) => {
  const denied = denyUnless(c, 'drive_credentials')
  if (denied) return denied
  const notInPlan = driveNotInPlan(c)
  if (notInPlan) return notInPlan
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  // updateDrivePreferences stores enabled='1' unless the body says
  // `enabled: false`, so anything else is an enable.
  if (body.enabled !== false && !canAuthorizeDriveSync(c.get('user'))) return c.json(DRIVE_SYNC_AUTHORITY_ERROR, 403)
  return c.json(await updateDrivePreferences(c.env, body))
})
app.post('/system/drive-sync/oauth/start', requireAuth, async (c) => {
  const denied = denyUnless(c, 'drive_credentials')
  if (denied) return denied
  const notInPlan = driveNotInPlan(c)
  if (notInPlan) return notInPlan
  if (!canAuthorizeDriveSync(c.get('user'))) return c.json(DRIVE_SYNC_AUTHORITY_ERROR, 403)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const result = await buildDriveOauthStartUrl(c.env, {
    userId: Number(c.get('user')?.id || 0),
    returnOrigin: body.returnOrigin,
    returnPath: body.returnPath,
  })
  if (!result.success) return c.json({ error: result.error }, 400)
  return c.json({ url: result.url })
})

function driveOauthCallbackHtml({ targetUrl, message, status }: { targetUrl: string; message: string; status: 'connected' | 'error' }): string {
  const parsedTarget = new URL(targetUrl)
  parsedTarget.searchParams.set('drive_sync', status)
  const safeJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')
  const payload = safeJson({ type: 'business-os-drive-sync', status, message })
  const targetOrigin = safeJson(parsedTarget.origin)
  const fallbackUrl = safeJson(parsedTarget.toString())
  // The popup is opened by Backup.tsx without `noopener` so it can report
  // completion to that exact opener. targetOrigin is never `*`; the opener
  // validates both origin and source before accepting this message. A
  // same-tab (popup-blocked) OAuth flow has no opener and safely redirects.
  return `<!doctype html><html><body><p id="message"></p><script>(function(){const payload=${payload};const targetOrigin=${targetOrigin};document.getElementById('message').textContent=payload.message;try{if(window.opener&&!window.opener.closed){window.opener.postMessage(payload,targetOrigin);window.close();return}}catch(_){ }setTimeout(function(){location.replace(${fallbackUrl})},400)})()</script></body></html>`
}

app.get(DRIVE_OAUTH_CALLBACK_PATH, async (c) => {
  if (planGate(c, 'gdrive')) {
    const notInPlanTarget = `${c.env.BUSINESS_OS_ADMIN_URL.replace(/\/$/, '')}/?settings=integrations`
    return c.html(driveOauthCallbackHtml({ targetUrl: notInPlanTarget, message: 'Google Drive is not part of your plan.', status: 'error' }), 403)
  }
  const code = c.req.query('code')
  const error = c.req.query('error')
  const stateResult = await consumeDriveOauthState(c.env, c.req.query('state'))
  const adminUrl = c.env.BUSINESS_OS_ADMIN_URL.replace(/\/$/, '')
  const stateTargetUrl = stateResult.success && stateResult.payload
    ? `${stateResult.payload.returnOrigin}${stateResult.payload.returnPath}`
    : `${adminUrl}/?settings=integrations`
  if (!stateResult.success) {
    return c.html(driveOauthCallbackHtml({ targetUrl: stateTargetUrl, message: stateResult.error || 'Google Drive connection expired. Please try again.', status: 'error' }), 400)
  }
  if (error) {
    return c.html(driveOauthCallbackHtml({ targetUrl: stateTargetUrl, message: 'Google Drive connection was cancelled or denied.', status: 'error' }), 400)
  }
  if (!code) {
    return c.html(driveOauthCallbackHtml({ targetUrl: stateTargetUrl, message: 'Missing authorization code from Google.', status: 'error' }), 400)
  }
  // The signed state carries the id of the user who passed the oauth/start
  // gate; it is recorded as the authoriser and re-checked before each push.
  const result = await completeDriveOauth(c.env, code, stateResult.payload?.codeVerifier || '', Number(stateResult.payload?.userId || 0))
  if (result.success) await audit(c.env, Number(stateResult.payload?.userId) || null, null, 'drive_connect', 'backup', 'google-drive', { via: 'oauth-callback' })
  const status = result.success ? 'connected' : 'error'
  const message = result.success ? 'Google Drive connected. You can close this window.' : (result.error || 'Failed to connect Google Drive.')
  return c.html(driveOauthCallbackHtml({ targetUrl: stateTargetUrl, message, status }), result.success ? 200 : 400)
})
async function auditDriveDisconnect(c: any, via: string) {
  const user = c.get('user')
  await audit(c.env, Number(user?.id) || null, actorSnapshot(user), 'drive_disconnect', 'backup', 'google-drive', { via })
}
app.post('/system/drive-sync/disconnect', requireAuth, async (c) => {
  const denied = denyUnless(c, 'drive_credentials')
  if (denied) return denied
  await disconnectDrive(c.env)
  await auditDriveDisconnect(c, 'disconnect')
  return c.json(await driveSyncStatus(c.env))
})
app.post('/system/drive-sync/forget-credentials', requireAuth, async (c) => {
  const denied = denyUnless(c, 'drive_credentials')
  if (denied) return denied
  await disconnectDrive(c.env)
  await auditDriveDisconnect(c, 'forget-credentials')
  return c.json(await driveSyncStatus(c.env))
})
app.post('/system/drive-sync/jobs', requireAuth, async (c) => {
  if (!isAdminControlUser(c.get('user'))) return c.json({ error: 'Only an administrator can export database backups.', code: 'admin_required' }, 403)
  const denied = denyUnless(c, 'backup', 'drive_credentials')
  if (denied) return denied
  const notInPlan = driveNotInPlan(c)
  if (notInPlan) return notInPlan
  try {
    const job = await enqueueDriveSyncJob(c.env, 'manual')
    return c.json({ job_id: job.id, item: job }, 202)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not queue Google Drive sync.'
    return c.json({ error: message }, 503)
  }
})
// Recovery is deliberately two-step. This endpoint only stages and validates
// a Drive manifest in R2; it never calls the destructive D1 restore. The
// returned backupKey can then be reviewed through the existing backup flow.
async function auditRefusedRestoreStage(c: any, reason: string) {
  const user = c.get('user')
  await auditRefusalOnce(c.env, Number(user?.id) || null, actorSnapshot(user), c.req.path, reason)
}
app.post('/system/drive-sync/restore-stage/jobs', requireAuth, async (c) => {
  const user = c.get('user')
  if (!isAdminControlUser(user)) {
    await auditRefusedRestoreStage(c, 'restore_admin_required')
    return c.json({ error: 'Only an administrator can prepare a database restore.', code: 'admin_required' }, 403)
  }
  if (!hasPermission(user, 'backup_restore')) {
    await auditRefusedRestoreStage(c, 'restore_permission_required')
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const notInPlan = driveNotInPlan(c)
  if (notInPlan) return notInPlan
  const body = await c.req.json<{ fileId?: unknown }>().catch(() => ({} as { fileId?: unknown }))
  const fileId = String(body?.fileId ?? '').trim()
  if (fileId && !/^[A-Za-z0-9_-]{1,200}$/.test(fileId)) return c.json({ error: 'Choose a copy from the list.', code: 'drive_copy_invalid' }, 400)
  try {
    const job = await enqueueDriveRestoreStageJob(c.env, fileId)
    await audit(c.env, Number(user?.id || 0), user?.username || null, 'create', 'backup', 'google-drive-restore-stage', {
      job_id: job.id,
      ...(fileId ? { drive_file_id: fileId } : {}),
      destructive_restore: false,
    })
    return c.json({ job_id: job.id, item: job }, 202)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not queue Google Drive restore staging.'
    if ((error as { code?: string })?.code === 'drive_copy_busy') return c.json({ error: message, code: 'drive_copy_busy' }, 409)
    return c.json({ error: message }, 503)
  }
})
app.get('/system/jobs', requireAuth, async (c) => {
  const denied = denyUnless(c, 'backup', 'drive_credentials')
  if (denied) return denied
  const limit = c.req.query('limit')
  return c.json({ items: await listSystemJobs(c.env, limit ? Number(limit) : 25) })
})
app.get('/system/jobs/:id', requireAuth, async (c) => {
  const denied = denyUnless(c, 'backup', 'drive_credentials')
  if (denied) return denied
  const jobId = c.req.param('id') || ''
  const job = await getSystemJob(c.env, jobId)
  return c.json({ item: job || { id: jobId, status: 'unknown', progress: 0 } })
})
app.post('/system/jobs/:id/cancel', requireAuth, async (c) => {
  const denied = denyUnless(c, 'backup', 'drive_credentials')
  if (denied) return denied
  const jobId = c.req.param('id') || ''
  const existing = await getSystemJob(c.env, jobId)
  if (existing?.status === 'completed' || existing?.status === 'failed') return c.json({ item: existing })
  // Frontend's cancelSystemJob() always sends a `reason` string (defaulting
  // to 'Cancelled by user'), but this handler never parsed the body at all,
  // so every cancellation showed the same generic 'Cancelled' message
  // regardless of what was passed. Found via a frontend<->backend request-
  // body contract diff, not a live bug report.
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Cancelled'
  const job = await storeSystemJob(c.env, { ...(existing || {}), id: jobId, status: 'cancelled', progress: 100, message: reason })
  return c.json({ item: job })
})

app.get('/import-jobs', async (c) => {
  const page = clampInt(c.req.query('page'), 1, 1, 100000)
  const pageSize = clampInt(c.req.query('pageSize'), 20, 1, 100)
  const offset = (page - 1) * pageSize
  const db = getDb(c.env)
  const total = await db.prepare('SELECT COUNT(*) AS count FROM import_jobs').get<{ count: number }>({})
  const items = await db.prepare('SELECT * FROM import_jobs ORDER BY created_at DESC LIMIT @pageSize OFFSET @offset').all({ pageSize, offset })
  return c.json({ items, total: total?.count || 0, page, pageSize, totalPages: Math.max(1, Math.ceil((total?.count || 0) / pageSize)) })
})
app.get('/import-jobs/queue/status', (c) => c.json({ import: { waiting: 0, active: 0 }, media: { waiting: 0, active: 0 } }))
app.get('/import-jobs/:id', async (c) => {
  const item = await getDb(c.env).prepare('SELECT * FROM import_jobs WHERE id = @id LIMIT 1').get({ id: c.req.param('id') })
  return item ? c.json({ item }) : c.json({ error: 'Import job not found' }, 404)
})
app.get('/import-jobs/:id/review', async (c) => {
  const db = getDb(c.env)
  const errors = await db.prepare('SELECT * FROM import_job_errors WHERE job_id = @id ORDER BY row_number ASC, id ASC LIMIT 500').all({ id: c.req.param('id') })
  const files = await db.prepare('SELECT * FROM import_job_files WHERE job_id = @id ORDER BY created_at ASC').all({ id: c.req.param('id') })
  return c.json({ items: files || [], conflicts: [], errors: errors || [], warnings: [] })
})

// Permission gate on top of the requireAuth middleware above: this returns
// stock-transfer history, the same data routes/inventory.ts and
// routes/branches.ts gate behind those permissions, so a merely
// authenticated account (e.g. a cashier-only role) should not read it
// either. Matches this file's own denyUnless() pattern used by /dashboard.
function publicTransferRow(row: Record<string, unknown>): Record<string, unknown> {
  const result = { ...row }
  delete result.from_branch_name
  delete result.to_branch_name
  return result
}

// The branch consolidation (Shop -> LC Store) writes one official transfer per product (~3,400). Closing their
// Undo marks the history row with this marker (lib/branchCutoverHistory.ts UNDO_CLOSED_BRANCH_CUTOVER_MOVE; the
// literal is pinned equal by test-cutover-ld-historical-readers-native.cjs). They are hidden from the default
// transfer list so a day's real transfers are not buried, and `?includeCutover=1` lists them.
const CUTOVER_MOVE_MARKER = 'undo_closed:branch_cutover_move'

app.get('/transfers', async (c) => {
  const user = c.get('user')
  // Transfer history is a read surface shared by Inventory and Branches.
  // Review-tier users may read both parent pages, so requiring a strict Full
  // grant here made the history panel fail with 403 after the page opened.
  if (getActionTier(user, 'inventory', 'view') === 'none' && getActionTier(user, 'branches', 'view') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }

  const query = c.req.query()
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  let continuousWindow
  try { continuousWindow = parseContinuousReadWindow(query) } catch (error) {
    return c.json({ error: (error as Error).message }, 400)
  }
  const startDate = String(query.startDate || '').trim()
  const endDate = String(query.endDate || '').trim()
  if (continuousWindow) {
    const validDay = (value: string) => {
      if (!value) return true
      const date = new Date(`${value}T00:00:00Z`)
      return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    }
    if (!validDay(startDate) || !validDay(endDate) || (startDate && endDate && startDate > endDate)) return c.json({ error: 'Invalid transfer date range' }, 400)
  }
  let fromBranchIds: number[] | null
  let toBranchIds: number[] | null
  try {
    fromBranchIds = filterIds(query.fromBranchId || query.from_branch_id)
    toBranchIds = filterIds(query.toBranchId || query.to_branch_id)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return c.json({ error: error.message }, 400)
  }
  const clauses: string[] = ['1=1']
  const bindings: Record<string, unknown> = {}
  if (!['1', 'true', 'yes'].includes(String(query.includeCutover || query.include_cutover || '').trim().toLowerCase())) {
    clauses.push(`NOT EXISTS (SELECT 1 FROM transfer_operation_receipts r JOIN action_history h ON h.id = r.action_history_id
      WHERE r.id = st.receipt_id AND h.last_error = @cutoverMove)`)
    bindings.cutoverMove = CUTOVER_MOVE_MARKER
  }

  // Transfer timestamps are stored in UTC. Every other business-day report
  // uses the fixed Cambodia UTC+7 helpers; using raw date(created_at) here
  // misclassified transfers made between 00:00 and 06:59 local time.
  if (continuousWindow) {
    clauses.push(continuousReadWindowSql('st.created_at'))
    Object.assign(bindings, continuousWindow)
  }
  if (!continuousWindow && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    clauses.push(localDateAtOrAfter('st.created_at'))
    bindings.startDate = startDate
  }
  if (!continuousWindow && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    clauses.push(localDateAtOrBefore('st.created_at'))
    bindings.endDate = endDate
  }
  // Optional local (UTC+7) wall-clock bound, ADDITIONAL to the calendar-day
  // bound above -- same "date and time range" picker/route pattern
  // sales.ts's appendLocalTimeRange already uses. Both start/end must be
  // present and valid to take effect.
  const startTime = String(query.startTime || '').trim()
  const endTime = String(query.endTime || '').trim()
  if (isLocalRangeClock(startTime) && isLocalRangeClock(endTime, true)) {
    clauses.push(localTimeRangeClause('st.created_at'))
    bindings.startTime = startTime
    bindings.endTime = endTime
  }
  const sides = [['st.from_branch_id', 'fromBranchId', fromBranchIds], ['st.to_branch_id', 'toBranchId', toBranchIds]] as const
  // `inOrder`: several branches cannot be read in date order from a branch index, so the plus leaves the page on idx_stock_transfers_created,
  // where it stops after its rows. The count reads every match either way and keeps the branch index.
  const whereSql = (inOrder: boolean) => `WHERE ${[...clauses, ...sides.flatMap(([column, key, picks]) =>
    picks ? [anyOfSql(inOrder && picks.length > 1 ? `+${column}` : column, key, picks, bindings)] : [])].join(' AND ')}`
  const where = whereSql(true)
  const db = getDb(c.env)
  const hasPaging = Object.prototype.hasOwnProperty.call(query, 'page') || Object.prototype.hasOwnProperty.call(query, 'pageSize')

  if (!hasPaging) {
    // Compatibility shape for any older client that still expects a bare
    // array. The current Branches page always requests paging, so no UI data
    // is hidden behind this legacy safety cap.
    const rows = await db.prepare(`
      SELECT st.*, st.notes AS note, ${branchHistoryNameSql('st.from_branch_name', 'b1.name')} AS from_name, ${branchHistoryNameSql('st.to_branch_name', 'b2.name')} AS to_name
      FROM stock_transfers st
      LEFT JOIN branches b1 ON b1.id = st.from_branch_id
      LEFT JOIN branches b2 ON b2.id = st.to_branch_id
      ${where}
      ORDER BY st.created_at DESC, st.id DESC
      LIMIT 500
    `).all(bindings)
    return c.json((rows || []).map(publicTransferRow))
  }

  const page = clampInt(query.page, 1, 1, 100000)
  const pageSize = clampInt(query.pageSize, 20, 1, 200)
  const offset = (page - 1) * pageSize
  const countRow = await db.prepare(`SELECT COUNT(*) AS count FROM stock_transfers st ${whereSql(false)}`).get<{ count: number }>(bindings)
  const total = Number(countRow?.count || 0)
  const items = await db.prepare(`
    SELECT st.*, st.notes AS note, ${branchHistoryNameSql('st.from_branch_name', 'b1.name')} AS from_name, ${branchHistoryNameSql('st.to_branch_name', 'b2.name')} AS to_name
    FROM stock_transfers st
    LEFT JOIN branches b1 ON b1.id = st.from_branch_id
    LEFT JOIN branches b2 ON b2.id = st.to_branch_id
    ${where}
    ORDER BY st.created_at DESC, st.id DESC
    LIMIT @pageSize OFFSET @offset
  `).all({ ...bindings, pageSize, offset })

  return c.json({
    items: (items || []).map(publicTransferRow),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  })
})

export default app
