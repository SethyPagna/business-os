import { apiFetch, cacheGet, cacheInvalidateWithDerived, cacheSet, requireLiveServerWrite, route } from './http.ts'
import { appendQuery, buildQueryString, normalizePositiveUniqueIds, type QueryParams } from './query.ts'
import { captureActorReadScope, isActorReadScopeCurrent, type ActorReadScope } from './actorReadScope.ts'
import type { InventoryMovementBalance } from './inventoryTransport.ts'
import type { ExportRequest } from '../utils/exportSteps.ts'

type LookupReplacementPayload = {
  type?: unknown
  from?: unknown
  to?: unknown
  userId?: unknown
  userName?: unknown
}

const PRODUCT_READ_CACHE_WRITE_DELAY_MS = 10_000

function scheduleProductCacheWrite(cacheKey: string, result: unknown, scope: ActorReadScope): void {
  const run = (): void => {
    if (!isActorReadScopeCurrent(scope)) return
    import('./queryCache.ts')
      .then(({ writeCachedQueryResult }) => isActorReadScopeCurrent(scope) ? writeCachedQueryResult(cacheKey, result, scope) : undefined)
      .catch(() => {})
  }
  if (typeof window === 'undefined') {
    Promise.resolve().then(run).catch(() => {})
    return
  }
  window.setTimeout(run, PRODUCT_READ_CACHE_WRITE_DELAY_MS)
}

function scheduleProductsMirror(rows: unknown, scope: ActorReadScope): void {
  const run = (): void => {
    if (!isActorReadScopeCurrent(scope)) return
    import('./localMirrors.ts')
      .then(({ mirrorTable }) => isActorReadScopeCurrent(scope) ? mirrorTable('products', scope)(rows) : undefined)
      .catch(() => {})
  }
  if (typeof window === 'undefined') {
    Promise.resolve().then(run).catch(() => {})
    return
  }
  window.setTimeout(run, PRODUCT_READ_CACHE_WRITE_DELAY_MS)
}

function readProductCache(cacheKey: string): Promise<unknown> {
  return import('./queryCache.ts').then(({ readCachedQueryResult }) => readCachedQueryResult(cacheKey))
}

function routeCachedProductQuery(cacheKey: string, path: string, searchGroup?: string): Promise<unknown> {
  return route(
    cacheKey,
    async (signal?: AbortSignal) => {
      const scope = captureActorReadScope(cacheKey)
      const result = await apiFetch('GET', path, undefined, undefined, { signal })
      scheduleProductCacheWrite(cacheKey, result, scope)
      return result
    },
    () => readProductCache(cacheKey),
    { raceLocalFallback: false, searchGroup },
  )
}

export function getProducts(): Promise<unknown> {
  return route(
    'products:get',
    async () => {
      const scope = captureActorReadScope('products:get')
      const result = await apiFetch('GET', '/api/products')
      scheduleProductsMirror(result, scope)
      return result
    },
    async () => {
      const { getLocalDb } = await import('./lazyLocalDb.ts')
      const db = await getLocalDb()
      return db.table('products').orderBy('name').toArray()
    },
    { raceLocalFallback: false },
  )
}

// The catalog search endpoint reads its free-text term from `query` (with
// `q` accepted as a legacy alias) -- see buildSearchFilters in
// cloudflare/src/routes/products.ts. Any OTHER key holding the typed text
// is silently dropped by the server, which does not error: it returns the
// whole unfiltered catalog, so the caller's list looks like it "ignores the
// search box" instead of failing.
//
// That is exactly the confirmed production bug this exists to make
// impossible: the Change-stock product picker
// (components/products/forms/StockAdjustModal.tsx) called this with
// `{ search: <typed text> }`, so scanning a barcode into it returned all
// 10212 products in catalog order (verified live against a production
// snapshot: `?search=3348901770569` -> total 10212, `?query=...` -> total
// 3). Every other picker happened to spell it `query`.
//
// Canonicalizing here rather than patching that one call site is the point:
// this function is the single chokepoint every product picker in the app
// goes through (POS, Products, StockAdjustModal, FastStockInModal,
// Promotions, NewReturnModal, ProductsImageOnlyView, the lookup
// snapshotter), so no future caller can reintroduce the same silent drop by
// picking a reasonable-sounding synonym. The canonical key wins if a caller
// somehow sends more than one.
const SEARCH_TERM_ALIASES = ['query', 'q', 'search', 'searchTerm', 'search_term'] as const

function canonicalizeSearchTerm(params: QueryParams): QueryParams {
  const next: QueryParams = { ...params }
  let term = ''
  for (const key of SEARCH_TERM_ALIASES) {
    const value = next[key]
    if (!term && value != null && String(value).trim()) term = String(value)
    if (key !== 'query') delete next[key]
  }
  if (term) next.query = term
  else delete next.query
  return next
}

// The closed key set GET /api/products/search accepts from a `products_image_only` user
// (cloudflare/src/lib/productImageOnlyQuery.ts). The server answers any other key with 400
// image_only_filter_invalid and a filter whose products_image_only_show_* grant is missing with 403
// image_only_filter_hidden, so the image-only view builds its request from this type alone. Dates are inclusive
// YYYY-MM-DD business days; stockState is in_stock | low | out | healthy.
export type ImageOnlyProductSearchParams = {
  q?: string
  page?: number
  pageSize?: number
  sort?: 'name_asc' | 'name_desc'
  category?: string
  brand?: string
  stockState?: 'in_stock' | 'low' | 'out' | 'healthy'
  startDate?: string
  endDate?: string
}

// What that reader answers with: `facets` carry only the option lists the role may see (categories needs
// show_category, brands needs show_brand), computed over the same scope as the list.
export type ImageOnlyProductSearchPayload = {
  items: unknown[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  facets: { categories?: string[]; brands?: string[] }
}

// The shared Products answer, in tab memory only (it is the http.ts read cache under the same key, so an actor change, a products/inventory sync event or a write drops it like any
// other read). Inventory Check primes it with an IC list answer that is exactly the Products answer (not projected), and peeks it to skip its own list request. The version vector
// rides along: an answer older than the one held does not replace it.
const primedVersions = new Map<string, Record<string, number | string | null>>()
const searchKey = (query: string): string => `products:search:${query}`

export function primeProductSearch(query: string, payload: unknown, versions: Record<string, number | string | null> = {}): void {
  const key = searchKey(query)
  const held = primedVersions.get(key)
  if (held && cacheGet(key) && Object.keys(versions).some((name) => typeof versions[name] === 'number' && typeof held[name] === 'number' && (versions[name] as number) < (held[name] as number))) return
  primedVersions.set(key, versions)
  cacheSet(key, payload)
}

/** The fresh Products answer held for this query, or null. */
export function peekProductSearch(query: string): unknown {
  return cacheGet(searchKey(query))
}

// searchFallback only labels the request for the server's metrics: two requests that differ in it are one read.
const readKeyOf = (params: QueryParams): string => buildQueryString({ ...params, searchFallback: undefined })

export function searchProducts(params: QueryParams = {}): Promise<unknown> {
  const canonical = canonicalizeSearchTerm(params)
  const query = buildQueryString(canonical)
  const cacheKey = searchKey(readKeyOf(canonical))
  // Fixed group name (not the per-query cacheKey above) -- every call to
  // searchProducts, regardless of which page called it or what the query
  // text is, shares this group, so typing a new character aborts whatever
  // previous searchProducts request was still in flight instead of letting
  // it keep running against the server after its result can no longer
  // matter. Products page, POS, and anywhere else calling this share one
  // group deliberately: they're all "the product search box" from the
  // server's perspective, and only ever one of them is being typed into at
  // a time in a single tab.
  return routeCachedProductQuery(cacheKey, appendQuery('/api/products/search', query), 'products:search')
}

// A write whose client-side deadline fires has an unknown outcome: the Worker
// may already have committed complete merge cases. Reconciliation must bypass
// every fresh product read cache so the next search performs a server GET.
// Keep this scoped to product-derived reads instead of clearing unrelated app
// caches or offline mirrors; route() still retains its normal offline fallback
// if the authoritative GET itself cannot be reached.
export function invalidateProductReadCacheForReconciliation(): void {
  cacheInvalidateWithDerived('products')
}

export function getProductBootstrap(params: QueryParams = {}): Promise<unknown> {
  // Same canonicalization as searchProducts: /bootstrap runs the identical
  // buildSearchFilters term parsing, so a synonym key would silently return
  // the unfiltered catalog here too.
  const canonical = canonicalizeSearchTerm(params)
  const query = buildQueryString(canonical)
  const cacheKey = `products:bootstrap:${readKeyOf(canonical)}`
  return routeCachedProductQuery(cacheKey, appendQuery('/api/products/bootstrap', query), 'products:bootstrap')
}

/** The export's read: every product the list's filters match, from the server alone, never a cache or the local copy. */
export async function getProductExportList(
  filters: Record<string, string | number | undefined>,
  changedMessage: string,
  options: Pick<ExportRequest, 'signal' | 'onProgress'>,
  picked?: number[],
) {
  const { readProductExportList } = await import('../utils/productExportList.ts')
  const { exportStepError } = await import('../utils/exportSteps.ts')
  // The account alone: a sale or an edit made meanwhile on any till must not end the reading or drop the file.
  const scope = captureActorReadScope('products')
  const stillCurrent = () => isActorReadScopeCurrent(scope, false)
  const answer = await readProductExportList(async (path, signal) => {
    // A failed step is said in the window's own words, never in the transport's English.
    const data = await apiFetch('GET', path, undefined, 30_000, { signal }).catch((error) => { throw exportStepError(error) })
    if (!stillCurrent()) throw new Error('')
    return data
  }, filters, changedMessage, options, picked)
  return { ...answer, stillCurrent }
}

// The server answers 100 ids at a time. A longer list is asked in parts, and a part that does not come fails the whole read.
export async function getProductsByIds(ids: unknown[] = [], params: QueryParams = {}): Promise<unknown> {
  const uniqueIds = normalizePositiveUniqueIds(ids, Number.MAX_SAFE_INTEGER)
  if (!uniqueIds.length) return { items: [], total: 0, page: 1, pageSize: 0 }
  if (uniqueIds.length <= 100) return readProductsPartByIds(uniqueIds, params)
  const items: unknown[] = []
  let last: Record<string, unknown> = {}
  for (let at = 0; at < uniqueIds.length; at += 100) {
    last = await readProductsPartByIds(uniqueIds.slice(at, at + 100), params) as Record<string, unknown>
    if (!Array.isArray(last?.items)) throw new Error('Products could not be read.')
    items.push(...last.items)
  }
  return { ...last, items }
}

function readProductsPartByIds(uniqueIds: number[], params: QueryParams): Promise<unknown> {
  const query = buildQueryString({
    page: 1,
    pageSize: uniqueIds.length,
    ids: uniqueIds.join(','),
    include: 'branch_stock,images,batches',
    ...params,
  })
  // Deliberately does NOT go through searchProducts()/its shared
  // 'products:search' abort group. This function is used to re-fetch the
  // canonical row(s) for a specific id right after a write (e.g. building
  // an undo/redo snapshot after Save, or confirming a just-created row) --
  // a fundamentally different call than "what's currently typed in the
  // search box." Sharing the group meant an unrelated keystroke or a
  // background list refresh landing at the same moment could abort THIS
  // request instead, which callers (e.g. Products.tsx's
  // handleSaveWithGallery) awaited as part of their own save flow -- the
  // resulting "Request superseded by a newer search" AbortError bubbled up
  // through their catch block and got shown to the user as "Failed to save
  // product," even though the actual write had already succeeded. Each
  // by-id lookup gets its own cache key (already true) and now its own
  // unshared request lifecycle, so it can never be cancelled by, or cancel,
  // the box search.
  // v2: every payload cached under the v1 key was written while the endpoint
  // ignored `ids` (the head of the whole catalog, not the requested rows).
  // Those entries live in the local mirror and would be served as the offline
  // fallback for this exact query string, so the key is versioned rather than
  // reused -- a client that already has the fix never reads a pre-fix answer.
  const cacheKey = `products:byIds:v2:${query}`
  return routeCachedProductQuery(cacheKey, appendQuery('/api/products/search', query))
    .then((payload) => restrictPayloadToIds(payload, uniqueIds))
}

// A by-id lookup must answer with the rows that were asked for or with
// nothing -- never with a substitute. The endpoint used to ignore `ids`
// entirely and answer 200 with the head of the whole catalog, so callers
// that take items[0] (StockAdjustModal's refresh, Inventory's adjust
// refresh, Products' undo/redo snapshot, the brand/category/unit lookup
// snapshots) silently bound themselves to the catalog's first row by name
// -- "Abercrombie Authantic 10ml" -- instead of the product the operator
// picked. The server now filters (cloudflare/src/routes/products.ts), and
// this pass makes the guarantee hold on the client too, so an older or
// cached response cannot reintroduce a wrong-record write.
function restrictPayloadToIds(payload: unknown, requestedIds: number[]): unknown {
  const wanted = new Set(requestedIds.map((id) => Number(id)))
  const keep = (row: unknown): boolean => {
    const id = Number((row as { id?: unknown })?.id)
    return Number.isFinite(id) && wanted.has(id)
  }
  if (Array.isArray(payload)) return payload.filter(keep)
  const items = (payload as { items?: unknown })?.items
  if (!Array.isArray(items)) return payload
  const filtered = items.filter(keep)
  if (filtered.length === items.length) return payload
  return { ...(payload as Record<string, unknown>), items: filtered, total: filtered.length }
}

// D3: the product detail page's one-round-trip report -- per-lot totals,
// per-supplier totals, and the sales breakdown. Fresh on every open for
// the same reason as the ledger below.
export function getProductDetailReport(productId: number | string, params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params)
  return apiFetch('GET', appendQuery(`/api/products/${encodeURIComponent(String(productId))}/detail-report`, query))
}

// Drill-downs for the detail report's Sales and Suppliers rows: the individual
// sales of a product within one day/month, and the batches one supplier
// delivered for this product. Fetched on demand when a row is opened, so kept
// off the cached path like the report/ledger above.
// `branchIds` is a comma-separated list; absent means every branch.
export function getProductSalesDetail(productId: number | string, period: string, mode: 'day' | 'month', branchIds = ''): Promise<unknown> {
  const query = buildQueryString({ period, mode, branchIds })
  return apiFetch('GET', appendQuery(`/api/products/${encodeURIComponent(String(productId))}/sales-detail`, query))
}
/** A received date that names no supplier (Conflicts). */
export type NoSupplierDate = { id: number; product_id: number; product_name: string | null; barcode: string | null; received_at: string | null; lot_code: string | null; batch_number: number | null; quantity: number }

/** A page of them across all products, or (productId) every one of one product. */
export function getNoSupplierDates(params: { after?: string; productId?: number } = {}): Promise<{ items: NoSupplierDate[]; next: string | null }> {
  return apiFetch('GET', appendQuery('/api/products/no-supplier-dates', buildQueryString(params))) as Promise<{ items: NoSupplierDate[]; next: string | null }>
}

export function getProductSupplierPurchases(productId: number | string, supplierKey: string, branchIds = ''): Promise<unknown> {
  const query = buildQueryString({ supplierKey, branchIds })
  return apiFetch('GET', appendQuery(`/api/products/${encodeURIComponent(String(productId))}/supplier-purchases`, query))
}

// P10-6: the cost breakdown float's one transport -- every clickable cost
// price display (Inventory, both product detail modals, StockAdjustModal,
// the stock-in session line) reads through this, never a second fetch shape.
// Fresh on every open like the drill-downs above, not the cached list path.
export function getProductCostBreakdown(productId: number | string): Promise<unknown> {
  return apiFetch('GET', `/api/products/${encodeURIComponent(String(productId))}/cost-breakdown`)
}

// D1: the Stock Change ledger read. Deliberately NOT routed through the
// cached-query path -- a ledger must reflect the write that just happened,
// and the section refetches on open/page/view changes anyway.
export function getStockLedger(params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params)
  return apiFetch('GET', appendQuery('/api/products/stock-ledger', query))
}

// U-records: ONE ledger row's before -> after (branch pair + total pair), read
// when its record float opens. Behind the ledger's own products-OR-inventory
// gate (GET /api/products/stock-ledger/:id/balance), NOT the Movements tab's
// Inventory-only route, so every user who can read the row can read its
// balance. Fresh, like the ledger itself.
export function getStockLedgerMovementBalance(id: string | number): Promise<InventoryMovementBalance | null> {
  return apiFetch('GET', `/api/products/stock-ledger/${Math.trunc(Number(id))}/balance`) as Promise<InventoryMovementBalance | null>
}

// Server-grouped receiving sessions. Summaries are paged independently from
// their lines so old-system history never requires downloading the entire
// stock ledger, and one session cannot be split by movement pagination.
export function getStockInSessions(params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params)
  return apiFetch('GET', appendQuery('/api/products/stock-in-sessions', query))
}

export function getStockInSessionLines(key: string): Promise<unknown> {
  const query = buildQueryString({ key })
  return apiFetch('GET', appendQuery('/api/products/stock-in-session-lines', query))
}

export function getProductFilters(params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params)
  const cacheKey = `products:filters:${query}`
  return routeCachedProductQuery(cacheKey, appendQuery('/api/products/filters', query))
}

export function getProductLookupUsage(): Promise<unknown> {
  const cacheKey = 'products:lookups:usage'
  return routeCachedProductQuery(cacheKey, '/api/products/lookups/usage')
}

export function replaceProductLookupValues({
  type,
  from = [],
  to = null,
  userId = null,
  userName = '',
}: LookupReplacementPayload = {}): Promise<unknown> {
  const payload = {
    type: String(type || '').trim(),
    from: Array.isArray(from) ? from : [from],
    to,
    userId,
    userName,
  }
  requireLiveServerWrite('products:lookup:replace')
  return apiFetch('POST', '/api/products/lookups/replace', payload)
}
