import { apiFetch, route } from './http.ts'
import { captureActorReadScope, isActorReadScopeCurrent } from './actorReadScope.ts'
import type { ExportRequest } from '../utils/exportSteps.ts'
import { appendQuery, buildQueryString, type QueryParams } from './query.ts'

type InventoryMovementParams = {
  branchId?: string | number | null
  userId?: string | number | null
  productId?: string | number | null
  search?: string | null
  searchMode?: string | null
  startDate?: string | null
  endDate?: string | null
  createdFrom?: string | null
  createdTo?: string | null
  page?: string | number | null
  pageSize?: string | number | null
}

const INVENTORY_READ_CACHE_WRITE_DELAY_MS = 10_000

function scheduleInventoryCacheWrite(cacheKey: string, result: unknown): void {
  const run = (): void => {
    import('./queryCache.ts')
      .then(({ writeCachedQueryResult }) => writeCachedQueryResult(cacheKey, result))
      .catch(() => {})
  }
  if (typeof window === 'undefined') {
    Promise.resolve().then(run).catch(() => {})
    return
  }
  window.setTimeout(run, INVENTORY_READ_CACHE_WRITE_DELAY_MS)
}

function readInventoryCache(cacheKey: string): Promise<unknown> {
  return import('./queryCache.ts').then(({ readCachedQueryResult }) => readCachedQueryResult(cacheKey))
}

function routeCachedInventoryQuery(cacheKey: string, path: string, searchGroup?: string): Promise<unknown> {
  return route(
    cacheKey,
    async (signal?: AbortSignal) => {
      const result = await apiFetch('GET', path, undefined, undefined, { signal })
      scheduleInventoryCacheWrite(cacheKey, result)
      return result
    },
    () => readInventoryCache(cacheKey),
    { raceLocalFallback: false, searchGroup },
  )
}

export function getInventorySummary({ branchId }: { branchId?: string | number | null } = {}): Promise<unknown> {
  const query = buildQueryString({ branchId })
  return route(
    branchId ? `inventory:summary:${branchId}` : 'inventory:summary',
    () => apiFetch('GET', appendQuery('/api/inventory/summary', query)),
    () => [],
  )
}

export function getInventoryStats(params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params)
  return route(
    `inventory:stats:${query}`,
    () => apiFetch('GET', appendQuery('/api/inventory/stats', query)),
    () => ({ item: null }),
  )
}

export function searchInventoryProducts(params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params)
  const cacheKey = `inventory:products:search:v2:${query}`
  // Stable group (not the per-query cacheKey): a new keystroke aborts
  // whatever previous Inventory search request was still in flight, same
  // reasoning as products:search in productReadTransport.ts.
  return routeCachedInventoryQuery(cacheKey, appendQuery('/api/inventory/products/search', query), 'inventory:search')
}

export type InventoryProductSalesFigures = {
  id: number
  qty_sold: number
  revenue_usd: number
  revenue_khr: number
  cogs_usd?: number
  cogs_khr?: number
  cogs_unknown_lines?: number
  profit_usd?: number
  store_discount_usd: number
  store_discount_khr: number
  membership_discount_usd: number
  membership_discount_khr: number
}

/**
 * One product's sales figures for the details window of a list read without them
 * (GET /api/inventory/products/:id/sales-figures). The key carries the product and the branch and date
 * window, because route()'s cache is keyed by the channel alone. No local fallback: a failure must reach
 * the window as an error, never as zeros.
 */
export function getInventoryProductSalesFigures(productId: string | number, params: QueryParams = {}, signal?: AbortSignal): Promise<InventoryProductSalesFigures | null> {
  const id = Math.trunc(Number(productId))
  const query = buildQueryString(params)
  return route<InventoryProductSalesFigures>(
    `inventory:product-sales-figures:${id}:${query}`,
    (routeSignal?: AbortSignal) => apiFetch('GET', appendQuery(`/api/inventory/products/${id}/sales-figures`, query), undefined, undefined, { signal: routeSignal ?? signal }),
    undefined,
    { raceLocalFallback: false, signal },
  )
}

export function getInventoryBootstrap(params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params)
  const cacheKey = `inventory:bootstrap:v1:${query}`
  return routeCachedInventoryQuery(cacheKey, appendQuery('/api/inventory/bootstrap', query), 'inventory:bootstrap')
}

// before_qty/after_qty (= total_*) are the total across branches; branch_*
// is the movement's own branch; active_branch_count lets the float drop the
// redundant Total line once one branch remains.
export type InventoryMovementBalance = {
  id: number
  before_qty: number | null
  after_qty: number | null
  total_before_qty?: number | null
  total_after_qty?: number | null
  branch_before_qty?: number | null
  branch_after_qty?: number | null
  active_branch_count?: number | null
}

/**
 * U-records: ONE movement's stock before -> after, read when its record
 * float opens (GET /api/inventory/movements/:id/balance). Offline there is
 * no balance to derive, so both read null and the float shows "—".
 */
export function getInventoryMovementBalance(id: string | number): Promise<InventoryMovementBalance | null> {
  const movementId = Math.trunc(Number(id))
  return route<InventoryMovementBalance>(
    `inventory:movement-balance:${movementId}`,
    () => apiFetch('GET', `/api/inventory/movements/${movementId}/balance`),
    () => ({ id: movementId, before_qty: null, after_qty: null, branch_before_qty: null, branch_after_qty: null, active_branch_count: null }),
  )
}

export function getInventoryMovements({
  branchId,
  userId,
  productId,
  search,
  searchMode,
  startDate,
  endDate,
  createdFrom,
  createdTo,
  page = 1,
  pageSize = 10000,
}: InventoryMovementParams = {}): Promise<unknown> {
  const safePage = Math.max(1, Number(page || 1) || 1)
  const safePageSize = Math.min(Math.max(Number(pageSize || 10000) || 10000, 1), 50000)
  const query = buildQueryString({
    branchId,
    userId,
    productId,
    search,
    searchMode,
    startDate,
    endDate,
    createdFrom,
    createdTo,
    page: safePage,
    pageSize: safePageSize,
  })
  return route(
    `inventory:movements:${query}`,
    () => apiFetch('GET', appendQuery('/api/inventory/movements', query)),
    () => ({
      items: [],
      total: 0,
      page: safePage,
      pageSize: safePageSize,
      totalPages: 1,
    }),
  )
}

export function getInventoryReasons(): Promise<unknown> {
  return route('inventory:reasons:get', () => apiFetch('GET', '/api/inventory/reasons'), () => ({ items: [] }))
}

/** The export's read: every movement of the range, from the server alone, never a cache or the local copy. */
export async function getInventoryMovementExportList(
  filters: Record<string, string | number | undefined>,
  options: Pick<ExportRequest, 'signal' | 'onProgress'>,
) {
  const { readMovementExportList } = await import('../utils/movementExportList.ts')
  const { exportStepError } = await import('../utils/exportSteps.ts')
  // The account alone: a movement made meanwhile on any till must not end the reading or drop the file.
  const scope = captureActorReadScope('inventory')
  const stillCurrent = () => isActorReadScopeCurrent(scope, false)
  const answer = await readMovementExportList(async (path, signal) => {
    const data = await apiFetch('GET', path, undefined, 30_000, { signal }).catch((error) => { throw exportStepError(error) })
    if (!stillCurrent()) throw new Error('')
    return data
  }, filters, options)
  return { ...answer, stillCurrent }
}

export function getInventoryReasonImpact(type: string, from: string, to: string): Promise<unknown> {
  const query = buildQueryString({ type, from, to })
  return apiFetch('GET', appendQuery('/api/inventory/reasons/impact', query))
}
