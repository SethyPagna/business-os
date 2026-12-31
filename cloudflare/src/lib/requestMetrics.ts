// Per-request metrics: the A/B harness every later data-architecture decision
// is measured with (C3v2 plan item 1).
//
// WHAT IT MEASURES
//
// For each /api/* request: how many D1 round trips it made (a batch is one
// call; a retried statement is two), how many statements ran, the rows D1 says
// it read and wrote (meta.rows_read / meta.rows_written), D1's own execution
// time (meta.duration, summed), the wall-clock measured around each call
// (summed) -- wall minus meta.duration is the Worker<->D1 network round trip --
// the region that served the calls (meta.served_by_region; 'mixed' when they
// differ) and how many were served by the primary, whether the response came
// from the Cache API (hit | miss | bypass), and which feature flags the
// request consulted (lib/readSwitches.ts records each switch it reads into
// acc.flags through the hook; none until a route consults one). No SQL text or bound value is
// ever read or kept.
//
// WHERE THE NUMBERS COME FROM
//
// lib/db.ts's D1Compat is the one place nearly every statement passes through,
// but it is constructed by getDb(env) at ~500 call sites that have no Hono
// context. So the accumulator is bound twice: on the Hono context (the
// middleware reads it back to build the response header) and in an
// AsyncLocalStorage scope (nodejs_compat is on in both wrangler configs), which
// is how D1Compat and cachedJsonResponse find it without a context argument.
//
// db.ts and cache.ts reach this module through a global Symbol.for hook rather
// than an import. Both files are loaded in isolation by dozens of pure tests
// whose loaders resolve relative imports from the scripts directory; a new
// import there would break every one of them, and a hook that is simply absent
// is a no-op. The key below must stay identical in all three files -- the pure
// test test-request-metrics-pure.cjs enforces it.
//
// NOT COUNTED: code that calls env.DB.prepare()/batch() directly instead of
// going through D1Compat (lib/maintenance.ts, lib/productWrites.ts,
// lib/backup.ts and a handful of route sites). Those statements are invisible
// here until they move onto D1Compat. Of the queue() consumers in index.ts only
// the import one runs in a scope (runBackground).
// The separate invocation budget includes getMaintenance's raw dispatch and
// attached background/late attempts. It is shared only by work belonging to
// this invocation; it does not make other uninstrumented raw routes complete.
//
// Server-Timing goes to signed-in staff only. Its row counts can differ on a
// route that reads a row before refusing, which hints whether the target
// exists; accepted, since status and timing already differ there.
//
// BACKGROUND WORK NEVER MIXES INTO A ROUTE
//
// runBackground(env, label, fn) runs fn under its own accumulator, recorded as
// kind 'bg' with that label (cron steps, the Telegram drain). Work a handler
// hands to waitUntil WITHOUT that wrapper still inherits the request's scope
// (AsyncLocalStorage follows the promise chain), so the request's accumulator
// is sealed the moment the response is finalised: anything that resolves
// after that point is counted in `late` and never added to the route's
// numbers. Work that finishes before the response is indistinguishable from
// the handler's own and is counted with it; call sites that want it separated
// must wrap it in runBackground.
//
// WHAT IS RECORDED TO ANALYTICS ENGINE, AND WHAT IS NOT
//
// Only: the route TEMPLATE as registered in code (e.g. /api/products/:id --
// never the raw path, never a query string), the method, the status, the
// cache state, the flag states consulted, and numbers. No ids, no names, no
// amounts, no user. See lib/analytics.ts for why that line matters here.
//
// Datapoint layout (index1 = 'req_metrics'):
//   blob1 kind ('api' | 'bg')   blob2 route template or background label
//   blob3 method ('BG' for bg)  blob4 status ('200' / 'ok' / 'error')
//   blob5 cache state           blob6 flags ('name=state;...', sorted), led by 'shape=<label>;' on the routes in SHAPED_ROUTES
//   double1 wall ms             double2 D1 ms (sum of meta.duration)
//   double3 rows_read           double4 rows_written
//   double5 statements          double6 sample weight (1 / sample rate)
//   blob7 D1 region ('' unknown, 'mixed' when calls differ)
//   blob8 build revision ('dev' unstamped, 'other' when not revision-shaped)
//   double7 failed D1 calls     double8 late D1 calls (after seal)
//   double9 D1 calls            double10 D1 wall ms (sum around each call)
//   double11 D1 calls served by the primary
//
// REQUEST SHAPE (blob6 prefix): one request shape per datapoint on the few routes whose cost depends on how they are called (GET /api/products/search: a
// default page, a filtered page, a typed search, a barcode lookup, an id list, a ranked hydrate of n ids). The label is chosen from the NAMES of the query
// parameters and the SIZE of an id list, never from a value, and is one constant of a fixed set per route: no search text, id, name or number from the request
// is ever stored (test-request-metrics-pure.cjs feeds hostile values and checks the output is still one of the constants).
//
// Sampling: every miss and bypass, one hit in ten (weight 10), every
// background run. Aggregate with SUM(_sample_interval * double6).

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from 'hono'
import type { Env } from '../index'

export type CacheState = 'hit' | 'miss' | 'bypass'
export type FlagState = 'off' | 'shadow' | 'on'

export type RequestMetrics = {
  kind: 'api' | 'bg'
  label: string
  startedAt: number
  statements: number
  attemptedStatements: number
  // Shared by everything that belongs to one Worker invocation (the request, its waitUntil work, runBackground children).
  // attemptedStatements counts the statements those calls submit; attemptedCalls counts the calls themselves: a
  // db.batch() is ONE, a retry is another. The per-invocation D1 limit is on calls (lib/callCounting.ts).
  invocation: { attemptedStatements: number; attemptedCalls: number }
  // Set by lib/callCounting.ts's middleware on the Free tier only: resolves, once per request, whether the call_counting switch is ON.
  // Absent (Paid, a test fixture, a queue consumer) means the old statement count.
  callCounting?: () => Promise<boolean>
  rowsRead: number
  rowsWritten: number
  d1Ms: number
  d1Calls: number
  d1WallMs: number
  d1Region: string
  d1Primary: number
  failed: number
  cacheHits: number
  cacheMisses: number
  flags: Record<string, FlagState>
  sealed: boolean
  late: number
  // 'METHOD template' as registered in code ('BG bg:label' for a job), on the accumulator before it is sealed to its listeners; never a raw path.
  route?: string
}

export const REQUEST_METRICS_HOOK_KEY = 'business-os.request-metrics.v1'
export const METRICS_ANALYTICS_KIND = 'req_metrics'
export const HIT_SAMPLE_RATE = 0.1
const CONTEXT_KEY = 'requestMetrics'

export function createRequestMetrics(kind: 'api' | 'bg', label: string, now: number = Date.now()): RequestMetrics {
  return {
    kind, label, startedAt: now,
    statements: 0, attemptedStatements: 0, invocation: { attemptedStatements: 0, attemptedCalls: 0 }, rowsRead: 0, rowsWritten: 0, d1Ms: 0, d1Calls: 0, d1WallMs: 0, d1Region: '', d1Primary: 0, failed: 0,
    cacheHits: 0, cacheMisses: 0, flags: {}, sealed: false, late: 0,
  }
}

function finiteOrZero(value: unknown): number {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0
}

function metaRecord(meta: unknown): Record<string, unknown> {
  return (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>
}

// The esbuild define lib/buildStamp.ts reads, read directly so the pure tests
// that load this module need no new stub.
declare const __WORKER_BUILD_REVISION__: string | undefined

/** The stamped git revision; 'dev' for an unstamped build, as /api/runtime/version says. */
export function buildRevisionLabel(raw: unknown): string {
  const revision = typeof raw === 'string' ? raw.trim() : ''
  if (!revision || revision === 'dev') return 'dev'
  return /^[A-Za-z0-9._-]{1,64}$/.test(revision) ? revision : 'other'
}

const BUILD_REVISION = buildRevisionLabel(typeof __WORKER_BUILD_REVISION__ !== 'undefined' ? __WORKER_BUILD_REVISION__ : undefined)

/** Region codes are short identifiers (e.g. APAC); anything else is 'other'. */
export function sanitizeRegion(region: unknown): string {
  if (typeof region !== 'string' || !region) return ''
  return /^[A-Za-z0-9_-]{1,16}$/.test(region) ? region : 'other'
}

/**
 * One D1 round trip: the wall-clock measured around it and the per-statement
 * metas it returned (a batch returns one per statement; null when it threw).
 * A sealed accumulator only counts `late`.
 */
export function addD1Call(acc: RequestMetrics, wallMs: number, metas: unknown[] | null): void {
  if (acc.sealed) { acc.late += 1; return }
  acc.d1Calls += 1
  acc.d1WallMs += finiteOrZero(wallMs)
  if (metas === null) { acc.failed += 1; return }
  for (const meta of metas) {
    const m = metaRecord(meta)
    acc.statements += 1
    acc.rowsRead += finiteOrZero(m.rows_read)
    acc.rowsWritten += finiteOrZero(m.rows_written)
    acc.d1Ms += finiteOrZero(m.duration)
  }
  // Every statement of one call is served by the same database instance.
  const first = metaRecord(metas[0])
  const region = sanitizeRegion(first.served_by_region)
  if (region) acc.d1Region = !acc.d1Region || acc.d1Region === region ? region : 'mixed'
  if (first.served_by_primary === true) acc.d1Primary += 1
}

export function addCacheOutcome(acc: RequestMetrics, outcome: 'hit' | 'miss'): void {
  if (acc.sealed) return
  if (outcome === 'hit') acc.cacheHits += 1
  else acc.cacheMisses += 1
}

/** Any miss makes the request a miss; otherwise any hit a hit; else bypass. */
export function cacheStateOf(acc: RequestMetrics): CacheState {
  if (acc.cacheMisses > 0) return 'miss'
  if (acc.cacheHits > 0) return 'hit'
  return 'bypass'
}

export function flagsLabel(flags: Record<string, FlagState>): string {
  return Object.keys(flags).sort().map((name) => `${name}=${flags[name]}`).join(';').slice(0, 200)
}

export type RequestQuery = Record<string, string | undefined>

const present = (value: string | undefined): boolean => typeof value === 'string' && value.trim() !== '' && value.trim().toLowerCase() !== 'all'
const idCount = (value: string | undefined): number => (value ? value.split(',').filter((part) => part.trim() !== '').length : 0)

// Query parameters that page, sort, shape the payload or ride along with a search: they never make a request a filtered one.
const STRUCTURAL_QUERY_NAMES = new Set(['page', 'pagesize', 'page_size', 'limit', 'offset', 'cursor', 'sort', 'sortby', 'order', 'include', 'metadata', 'surface', 'branchid',
  'branch_id', 'fields', 'v', '_', 'ranktiers', 'searchmode', 'search_mode', 'searchfields', 'search_fields', 'searchfallback'])
// Why the till asked the server for a typed text (frontend api/productSearchIndex.ts): its own index found nothing, or was not ready.
const SEARCH_FALLBACK_SHAPES: Readonly<Record<string, string>> = Object.freeze({ empty: 'text_empty', unready: 'text_unready' })
const SEARCH_TEXT_NAMES = ['query', 'q', 'search']
const BARCODE_TEXT = /^[0-9]{6,}$/

const searchTextOf = (query: RequestQuery): string => SEARCH_TEXT_NAMES.map((name) => query[name]).find((value) => present(value))?.trim() ?? ''

// rank_le20 | rank_lt300 | rank_le1500 | rank_gt1500: the buckets the Products list reader changes its statement at (routes/products.ts SEEK_PAGE_MIN_RANKED_IDS) and its id cap.
function rankedShape(count: number): string {
  if (count <= 20) return 'rank_le20'
  if (count < 300) return 'rank_lt300'
  return count <= 1500 ? 'rank_le1500' : 'rank_gt1500'
}

export function productsSearchShape(query: RequestQuery): string {
  if (present(query.rankIds)) return rankedShape(idCount(query.rankIds))
  if (present(query.ids) || present(query.id)) return 'ids'
  const text = searchTextOf(query)
  if (text) {
    if (BARCODE_TEXT.test(text)) return 'barcode'
    const why = String(query.searchFallback ?? '')
    return Object.prototype.hasOwnProperty.call(SEARCH_FALLBACK_SHAPES, why) ? SEARCH_FALLBACK_SHAPES[why] : 'text'
  }
  const filtered = Object.keys(query).some((name) => !STRUCTURAL_QUERY_NAMES.has(name.toLowerCase()) && present(query[name]))
  return filtered ? 'filter' : 'default'
}

export function salesStatsShape(query: RequestQuery): string {
  if (searchTextOf(query)) return 'search'
  if (!present(query.startDate)) return 'all'
  return present(query.endDate) && query.endDate === query.startDate ? 'day' : 'range'
}

export function customersShape(query: RequestQuery): string {
  const picker = present(query.fields) && ['sales_picker', 'picker'].includes(String(query.fields))
  const text = Boolean(searchTextOf(query))
  if (picker) return text ? 'picker_text' : 'picker_empty'
  return text ? 'search' : 'list'
}

// Routes that carry a shape label, keyed by 'METHOD template'. Adding a route is one line here and a case in test-request-metrics-pure.cjs.
export const SHAPED_ROUTES: Readonly<Record<string, (query: RequestQuery) => string>> = Object.freeze({
  'GET /api/products/search': productsSearchShape,
  'GET /api/sales/stats': salesStatsShape,
  'GET /api/customers': customersShape,
})

/** The shape label of one request, '' for a route without one or when the query could not be read. */
export function requestShapeOf(method: string, template: string, readQuery: (() => RequestQuery) | undefined): string {
  const shape = SHAPED_ROUTES[`${method} ${template}`]
  if (!shape || !readQuery) return ''
  try { return shape(readQuery()) } catch { return '' }
}

/** blob6: 'shape=<label>' first (so the 200-character cut never takes it), then the flags. */
export function flagsWithShape(shape: string, flags: string): string {
  if (!shape) return flags
  return `shape=${shape}${flags ? `;${flags}` : ''}`.slice(0, 200)
}

function formatMs(ms: number): string {
  return String(Math.round(ms * 10) / 10)
}

export function serverTimingHeader(acc: RequestMetrics): string {
  const rr = Math.round(acc.rowsRead)
  const rw = Math.round(acc.rowsWritten)
  // d1 = D1 execution time (meta.duration) with rows and statements; d1n = D1
  // calls; d1w = wall-clock around them; d1q = meta.duration again, named for
  // the council's d1w - d1q round-trip reading; d1r = serving region.
  const region = acc.d1Region ? `, d1r;desc="${acc.d1Region}"` : ''
  return `d1;dur=${formatMs(acc.d1Ms)};desc="rr=${rr} rw=${rw} q=${acc.statements}", d1n;desc="${acc.d1Calls}", d1w;dur=${formatMs(acc.d1WallMs)}, d1q;dur=${formatMs(acc.d1Ms)}${region}, cache;desc="${cacheStateOf(acc)}"`
}

export function sampleRate(state: CacheState): number {
  return state === 'hit' ? HIT_SAMPLE_RATE : 1
}

export function shouldSample(state: CacheState, random: number): boolean {
  return random < sampleRate(state)
}

/**
 * The route template as registered in code. Hono's routePath after next()
 * names the handler that produced the response. Anything that is not a
 * code-shaped path collapses to a constant, so a raw URL can never leak.
 */
export function sanitizeTemplate(template: unknown): string {
  const text = typeof template === 'string' ? template : ''
  if (!text.startsWith('/') || text.includes('?') || text.length > 120) return '(unmatched)'
  return text
}

export type MetricsDatapoint = {
  kind: 'api' | 'bg'
  template: string
  method: string
  status: string
  cache: CacheState
  flags: string
  wallMs: number
  weight: number
  acc: RequestMetrics
}

export function datapointLabels(point: MetricsDatapoint): string[] {
  return [point.kind, point.template, point.method, point.status, point.cache, point.flags, point.acc.d1Region, BUILD_REVISION]
}

export function datapointValues(point: MetricsDatapoint): number[] {
  const { acc } = point
  return [point.wallMs, acc.d1Ms, acc.rowsRead, acc.rowsWritten, acc.statements, point.weight, acc.failed, acc.late,
    acc.d1Calls, acc.d1WallMs, acc.d1Primary]
}

function writeDatapoint(env: Env | undefined, point: MetricsDatapoint): void {
  const dataset = env?.Business_OS_Analytics
  if (!dataset) return
  // Written directly rather than through lib/analytics.ts's recordAnalytics,
  // whose 10-double cap is below this layout's 11; same shape and guards.
  try {
    dataset.writeDataPoint({
      indexes: [METRICS_ANALYTICS_KIND],
      blobs: datapointLabels(point).map((label) => String(label ?? '').slice(0, 200)),
      doubles: datapointValues(point).map((value) => (Number.isFinite(Number(value)) ? Number(value) : 0)),
    })
  } catch {
    // Never let an observation fail the request it observes.
  }
}

const store = new AsyncLocalStorage<RequestMetrics>()

// Whoever must see a request's final row counts (lib/readBudget.ts, the daily allowance governor) registers here instead of being imported: a new import in
// this file breaks every pure loader. Called once per request after the seal and once per background run; it adds no I/O and a throwing listener changes nothing.
export type SealListener = (acc: RequestMetrics, env: Env | undefined, waitUntil?: (promise: Promise<unknown>) => void) => void
const sealListeners = new Set<SealListener>()
export function addSealListener(listener: SealListener): () => void {
  sealListeners.add(listener)
  return () => { sealListeners.delete(listener) }
}
function notifySealed(acc: RequestMetrics, env: Env | undefined, waitUntil?: (promise: Promise<unknown>) => void): void {
  for (const listener of sealListeners) {
    try { listener(acc, env, waitUntil) } catch { /* an observer never fails a request */ }
  }
}

// The hook db.ts and cache.ts look up by Symbol.for(REQUEST_METRICS_HOOK_KEY).
// Every entry swallows its own errors: it runs inside a database call.
export type RequestMetricsHook = {
  d1Start(statements: number): void
  // A batch that bypasses D1Compat: `statements` it submits, `calls` it costs against the invocation (default 1).
  rawD1Start?(statements: number, calls?: number): void
  d1Call(wallMs: number, metas: unknown[] | null): void
  cache(outcome: 'hit' | 'miss'): void
  flag(name: string, state: FlagState): void
  /** The object that stands for the request (or background run) the caller is inside; undefined outside one. Lib code with no Hono context keys per-request sharing on it (lib/lowStockSettings.ts). */
  scope?(): object | undefined
}

const hook: RequestMetricsHook = {
  scope() { try { return store.getStore() } catch { return undefined } },
  rawD1Start(statements, calls = 1) { try { const acc = store.getStore(); if (acc) { acc.invocation.attemptedStatements += finiteOrZero(statements); acc.invocation.attemptedCalls += finiteOrZero(calls) } } catch { /* no-op */ } },
  d1Start(statements) { try { const acc = store.getStore(); if (acc) { acc.attemptedStatements += finiteOrZero(statements); acc.invocation.attemptedStatements += finiteOrZero(statements); acc.invocation.attemptedCalls += 1 } } catch { /* no-op */ } },
  d1Call(wallMs, metas) { try { const acc = store.getStore(); if (acc) addD1Call(acc, wallMs, metas) } catch { /* no-op */ } },
  cache(outcome) { try { const acc = store.getStore(); if (acc) addCacheOutcome(acc, outcome) } catch { /* no-op */ } },
  flag(name, state) { try { const acc = store.getStore(); if (acc && !acc.sealed) acc.flags[name] = state } catch { /* no-op */ } },
}
;(globalThis as unknown as Record<symbol, RequestMetricsHook>)[Symbol.for(REQUEST_METRICS_HOOK_KEY)] = hook

/** Reads the accumulator a request middleware bound to this context. */
export function requestMetricsOf(c: Context): RequestMetrics | undefined {
  try { return (c as unknown as { get(key: string): unknown }).get(CONTEXT_KEY) as RequestMetrics | undefined } catch { return undefined }
}

function waitUntilOf(c: MetricsContext): ((promise: Promise<unknown>) => void) | undefined {
  try { const ctx = c.executionCtx; return ctx ? (promise) => ctx.waitUntil(promise) : undefined } catch { return undefined }
}

type MetricsContext = {
  env: Env
  executionCtx?: { waitUntil(promise: Promise<unknown>): void }
  req: { method: string; routePath: string; query?: () => RequestQuery }
  res: Response
  get(key: string): unknown
  set(key: string, value: unknown): void
  header(name: string, value: string, options?: { append?: boolean }): void
}

export type RequestMetricsOptions = {
  random?: () => number
  now?: () => number
}

/**
 * The /api/* middleware. Adds no I/O to the request: the header is built from
 * numbers already in memory, and the Analytics Engine write is a synchronous,
 * fire-and-forget call wrapped so it cannot throw.
 */
export function createRequestMetricsMiddleware(options: RequestMetricsOptions = {}) {
  const random = options.random || Math.random
  const now = options.now || Date.now
  return async function requestMetricsMiddleware(rawContext: unknown, next: () => Promise<void>): Promise<void> {
    const c = rawContext as MetricsContext
    const acc = createRequestMetrics('api', '', now())
    try { c.set(CONTEXT_KEY, acc) } catch { /* the accumulator still works through the store */ }
    await store.run(acc, () => next())
    acc.sealed = true
    try { acc.route = `${String(c.req.method || '').toUpperCase().slice(0, 8)} ${sanitizeTemplate(c.req.routePath)}` } catch { /* no route: no line of its own */ }
    notifySealed(acc, c.env, waitUntilOf(c))
    try {
      const state = cacheStateOf(acc)
      // Authenticated routes only: requireAuth is the one place `user` is set.
      // The public storefront API and anonymous calls carry no timing header.
      if (c.get('user')) c.header('Server-Timing', serverTimingHeader(acc), { append: true })
      if (shouldSample(state, random())) {
        const template = sanitizeTemplate(c.req.routePath)
        const method = String(c.req.method || '').toUpperCase().slice(0, 8)
        writeDatapoint(c.env, {
          kind: 'api',
          template,
          method,
          status: String(c.res?.status ?? 0),
          cache: state,
          flags: flagsWithShape(requestShapeOf(method, template, c.req.query ? () => c.req.query!() : undefined), flagsLabel(acc.flags)),
          wallMs: Math.max(0, now() - acc.startedAt),
          weight: 1 / sampleRate(state),
          acc,
        })
      }
    } catch {
      // Metrics are an observer. A read-only response header or a missing
      // binding must never change the response the route produced.
    }
  }
}

export const requestMetricsMiddleware = createRequestMetricsMiddleware()

/**
 * Runs background work (cron step, drain) under its own accumulator and
 * records it as kind 'bg' with `label`, whatever scope it was started from.
 * Rethrows fn's error unchanged; the datapoint records status 'error'.
 */
export async function runBackground<T>(env: Env | undefined, label: string, fn: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const acc = createRequestMetrics('bg', label, now())
  const parent = store.getStore()
  if (parent) acc.invocation = parent.invocation
  let status = 'ok'
  try {
    return await store.run(acc, fn)
  } catch (error) {
    status = 'error'
    throw error
  } finally {
    acc.sealed = true
    const template = `bg:${String(label).replace(/[^a-z0-9:_-]/gi, '_').slice(0, 80)}`
    acc.route = `BG ${template}`
    // A job has no waitUntil: what its seal starts is awaited here, and never fails the job.
    const started: Promise<unknown>[] = []
    notifySealed(acc, env, (promise) => { started.push(promise) })
    await Promise.allSettled(started)
    writeDatapoint(env, {
      kind: 'bg',
      template,
      method: 'BG',
      status,
      cache: 'bypass',
      flags: flagsLabel(acc.flags),
      wallMs: Math.max(0, now() - acc.startedAt),
      weight: 1,
      acc,
    })
  }
}
