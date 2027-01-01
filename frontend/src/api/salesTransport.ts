import { SYNC } from '../constants.ts'
import { getClientDeviceInfo } from '../utils/deviceInfo.ts'
import { saleMoneyResponseFields } from '../utils/saleMoneyV1.ts'
import type { SaleMutationHeaderQuote } from '../utils/saleMutationHeaderQuote.ts'
import { apiFetch, cacheEvictValue, cacheInvalidate, confirmServerReachable, route } from './http.ts'
import { captureActorReadScope, assertActorReadScope, isActorReadScopeCurrent } from './actorReadScope.ts'
import type { ExportRequest } from '../utils/exportSteps.ts'
import { requireSalesStatsResult, type SalesStatsResult } from './salesStatsContract.ts'
import { getLocalDb } from './lazyLocalDb.ts'
import { mirrorReadResult, mirrorTable } from './localMirrors.ts'
import { appendQuery, buildQueryString, type QueryParams } from './query.ts'
import { ensureClientRequestId } from './requestIds.ts'
import { stampOfflineSaleOwner } from './offlineQueueOwnership.ts'

type SalePayload = Record<string, unknown>
type ResultRecord = Record<string, unknown>
type AttemptedError = Error & { attempted?: unknown }
export type SalesReadOptions = { signal?: AbortSignal; timeoutMs?: number; /** Ask the Worker, not the answer read a moment ago. */ fresh?: boolean }
export const SALES_LIST_REQUEST_TIMEOUT_MS = 20_000

function encodeId(id: number | string): string {
  return encodeURIComponent(String(id))
}

function getDevicePayload(): SalePayload {
  return { ...getClientDeviceInfo() }
}

function getResultTimestamp(result: unknown): string {
  const row = (result || {}) as ResultRecord
  return String(row.updated_at || row.updatedAt || new Date().toISOString())
}

function attachAttempted(error: unknown, attempted: unknown): never {
  if (error && typeof error === 'object') {
    const attemptedError = error as AttemptedError
    attemptedError.attempted = attempted
  }
  throw error
}

export function createSale(payload: SalePayload): Promise<unknown> {
  const ownedPayload = stampOfflineSaleOwner(payload)
  return route(
    'sales:create',
    () => apiFetch('POST', '/api/sales', ownedPayload),
    null,
    true,
  )
}

/** An absent receipt is not permission to rebuild an uncertain request body. */
export function recoverSaleCreateReceipt(clientRequestId: string, options: SalesReadOptions = {}): Promise<unknown> {
  if (!String(clientRequestId).trim()) throw new Error('Sale receipt recovery requires the original client_request_id.')
  return apiFetch('GET', `/api/sales/create-receipt?client_request_id=${encodeURIComponent(clientRequestId)}`, undefined, options.timeoutMs ?? 8000, { signal: options.signal })
}

export type BulkSaleCancelInput = { reason: string; note?: string; fee_usd?: number; fee_khr?: number; fee_note?: string }
export type BulkSaleStatusItem = { id: number; expected_status: string; expected_updated_at: string | null; cancel?: BulkSaleCancelInput }
export type BulkSaleStatusResult = { actionHistoryId: number; changedCount: number; unchangedCount: number; changedIds: number[]; unchangedIds: number[] }
export type BulkSaleStatusPayload = { client_request_id: string; items: BulkSaleStatusItem[]; target_status: string; source_status?: string; cancel_reason?: string; cancel_note?: string }

export function buildBulkSaleCancelInput(draft: { cancel_reason: string; cancel_note?: string; cancel_fee_usd?: string | number; cancel_fee_khr?: string | number; cancel_fee_note?: string }): BulkSaleCancelInput {
  const feeUsd = Number(draft.cancel_fee_usd)
  const feeKhr = Number(draft.cancel_fee_khr)
  return {
    reason: String(draft.cancel_reason || ''),
    ...(String(draft.cancel_note || '').trim() ? { note: String(draft.cancel_note).trim() } : {}),
    ...(Number.isFinite(feeUsd) && feeUsd > 0 ? { fee_usd: feeUsd } : {}),
    ...(Number.isFinite(feeKhr) && feeKhr > 0 ? { fee_khr: feeKhr } : {}),
    ...(String(draft.cancel_fee_note || '').trim() ? { fee_note: String(draft.cancel_fee_note).trim() } : {}),
  }
}
export async function updateSalesBulkStatus(payload: BulkSaleStatusPayload): Promise<BulkSaleStatusResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false && !(await confirmServerReachable())) throw new Error('Connect to the server to change sale status.')
  const result = await route('sales:bulkStatus', () => apiFetch('POST', '/api/sales/bulk-status', payload), null, true) as BulkSaleStatusResult
  // This write also creates server history; its next read must see the group.
  cacheInvalidate('actionHistory')
  return result
}
export function createSaleWithoutWriteDedupe(payload: SalePayload): Promise<unknown> {
  const ownedPayload = stampOfflineSaleOwner(payload)
  return apiFetch(
    'POST',
    '/api/sales',
    ownedPayload,
    SYNC.REQUEST_TIMEOUT_MS,
    { skipWriteDedupe: true },
  )
}

export type BulkSaleUpdatePayload = {
  client_request_id: string
  items: Array<{ id: number; expected_updated_at: string | null }>
  action:
    | { kind: 'customer_name'; name: string }
    | { kind: 'payment_method'; source: string | null; target: string }
    | { kind: 'delivery_contact' | 'customer'; source_id: number | null; target_id: number | null }
}
export type BulkSaleUpdateResult = { actionHistoryId?: number; changedCount: number; unchangedCount: number; changedIds?: number[]; unchangedIds?: number[]; movedExpenseCount?: number }
// What a driver change would move, read without writing: the delivery expenses linked to the sale and its old driver
// (labels only; the Worker never returns their amounts).
export type BulkSaleUpdatePreview = { preview: true; changedCount: number; unchangedCount: number; movedExpenseCount: number; movedExpenses: Array<{ id: number; sale_id: number; label: string | null }> }

export async function previewSalesBulkField(payload: BulkSaleUpdatePayload): Promise<BulkSaleUpdatePreview> {
  return await apiFetch('POST', '/api/sales/bulk-update', { ...payload, preview: true }) as BulkSaleUpdatePreview
}

export async function updateSalesBulkField(payload: BulkSaleUpdatePayload): Promise<BulkSaleUpdateResult> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false && !(await confirmServerReachable())) throw new Error('Connect to the server to update sales.')
  const result = await route('sales:bulkUpdate', () => apiFetch('POST', '/api/sales/bulk-update', payload), null, true) as BulkSaleUpdateResult
  cacheInvalidate('actionHistory')
  return result
}

export function getSales(params: QueryParams = {}, options: SalesReadOptions = {}): Promise<unknown> {
  const query = buildQueryString(params, { skipEmpty: false })
  const mirror = query ? undefined : mirrorTable('sales')
  return route(
    `sales:get:${query}`,
    async () => mirrorReadResult(
      mirror,
      await apiFetch(
        'GET',
        appendQuery('/api/sales', query),
        undefined,
        options.timeoutMs ?? SALES_LIST_REQUEST_TIMEOUT_MS,
        { signal: options.signal },
      ),
    ),
    async () => {
      const db = await getLocalDb()
      return db.table('sales').orderBy('created_at').reverse().limit(1000).toArray()
    },
    // A timed-out list request has already consumed the page's whole read
    // budget. Keep the ordinary retry for an immediate connection failure,
    // but do not start another full timeout window after that budget expires.
    {
      // Live-server Sales data is a sensitive mirror and is purged by policy.
      // Waiting for the server path keeps cancellation observable instead of
      // converting an explicit abort into a background Dexie fallback race.
      raceLocalFallback: false,
      // The caller owns the AbortController until this promise settles. Await
      // a stale cache refresh so returning a stale value cannot make the page
      // abort its own still-running background request in `finally`.
      staleWhileRevalidate: false,
      retryTimedOutRead: false,
      bypassCache: options.fresh === true,
      signal: options.signal,
    },
  )
}

/** The export's read: every sale the filters match, from the server alone, never a cache or the local copy. */
export async function getSalesExportList(
  filters: Record<string, string | number | undefined>,
  direction: 'asc' | 'desc',
  options: Pick<ExportRequest, 'signal' | 'onProgress'>,
) {
  const { readSalesExportList } = await import('../utils/salesExportList.ts')
  const { exportStepError } = await import('../utils/exportSteps.ts')
  // The account alone: a sale made meanwhile on any till must not end the reading or drop the file.
  const scope = captureActorReadScope('sales')
  const stillCurrent = () => isActorReadScopeCurrent(scope, false)
  const answer = await readSalesExportList(async (path, signal) => {
    // A failed step is said in the window's own words, never in the transport's English.
    const data = await apiFetch('GET', path, undefined, SALES_LIST_REQUEST_TIMEOUT_MS, { signal }).catch((error) => { throw exportStepError(error) })
    if (!stillCurrent()) throw new Error('')
    return data
  }, filters, direction, options)
  return { ...answer, stillCurrent }
}

export type PreparedSaleStatusRequest = Record<string, unknown> & { client_request_id: string }

export type SaleStatusReceipt = { committed: boolean; response?: Record<string, unknown> }

/** No cache or local fallback: this read is used to converge after a receipt. */
export function getAuthoritativeSale(id: number | string): Promise<unknown> {
  return apiFetch('GET', `/api/sales?id=${encodeId(id)}&limit=2&_detail=${Date.now()}-${Math.random()}`, undefined, 8000)
}

/** Authoritative actor/request receipt check; does not submit another mutation. */
export function getSaleStatusReceipt(id: number | string, payload: PreparedSaleStatusRequest): Promise<SaleStatusReceipt> {
  return apiFetch('POST', `/api/sales/${encodeId(id)}/status-receipt`, payload, 8000, { skipWriteDedupe: true }) as Promise<SaleStatusReceipt>
}

export function getSaleLineReceipt(id: number | string, kind: 'add_items' | 'amendment', payload: Record<string, unknown>): Promise<SaleStatusReceipt> {
  return apiFetch('POST', `/api/sales/${encodeId(id)}/line-receipt/${kind}`, payload, 8000, { skipWriteDedupe: true }) as Promise<SaleStatusReceipt>
}

export async function prepareSaleStatusRequest(
  _id: number | string,
  saleStatus: unknown,
  notes?: unknown,
  // Cancellation payload (Part 383): cancel_reason / cancel_note /
  // cancel_fee_usd / cancel_fee_khr / cancel_fee_note. The backend
  // REFUSES a transition to 'cancelled' without a reason, so callers
  // collect it (CancelSaleModal) before calling this.
  extra?: Record<string, unknown> | null,
): Promise<PreparedSaleStatusRequest> {
  const payload = ensureClientRequestId({
    ...getDevicePayload(),
    sale_status: saleStatus,
    // An empty note box is not an instruction: the sale keeps the note it has.
    ...(String(notes ?? '').trim() ? { notes } : {}),
    ...(extra || {}),
  }, 'sale-status')
  return payload as PreparedSaleStatusRequest
}

export type ReturnConfirmation = { id: number; updated_at: string | null; return_review_state: string | null; return_reviewed_at: string | null; return_reviewed_by_name: string | null }

/** A person has looked at a full return. Pressed twice, the first one stands and both get its answer. */
export async function confirmSaleReturn(id: number | string): Promise<ReturnConfirmation> {
  const result = await route('sales:confirmReturn', () => apiFetch('POST', `/api/sales/${encodeId(id)}/confirm-return`, getDevicePayload()), null, true) as ReturnConfirmation
  const db = await getLocalDb()
  await db.table('sales').update(id, { return_review_state: result.return_review_state, updated_at: result.updated_at }).catch(() => {})
  return result
}

export async function submitSaleStatusRequest(id: number | string, payload: PreparedSaleStatusRequest): Promise<unknown> {
  if (!String(payload?.client_request_id || '').trim()) {
    throw new Error('Sale status updates require a prepared client_request_id.')
  }
  try {
    const result = await route(
      'sales:updateStatus',
      () => apiFetch('PATCH', `/api/sales/${encodeId(id)}/status`, payload),
      null,
      true,
    )
    const db = await getLocalDb()
    await db.table('sales').update(id, {
      ...saleMoneyResponseFields(result),
      sale_status: payload.sale_status,
      updated_at: getResultTimestamp(result),
    }).catch(() => {})
    return result
  } catch (error) {
    attachAttempted(error, { sale_status: payload.sale_status, notes: payload.notes })
  }
}

export async function updateSaleStatus(
  id: number | string,
  saleStatus: unknown,
  notes?: unknown,
  extra?: Record<string, unknown> | null,
): Promise<unknown> {
  return submitSaleStatusRequest(id, await prepareSaleStatusRequest(id, saleStatus, notes, extra))
}

export type SaleItemAddition = {
  product_id: number
  quantity: number
  applied_price_usd?: number
  base_price_usd?: number
  selling_price_input_usd?: number | string
  branch_id?: number | null
  batch_id?: number
  batch_label?: string
  batch_expiry_date?: string
  // Explicitly selects branch stock that is not represented by a received-
  // date lot. Omitting this is a different instruction: normal server FIFO.
  unlotted_stock?: boolean
}

/**
 * S4-24b: add product lines to a sale that already exists (POST
 * /api/sales/:id/items). Carries the same expected-updated-at stamp every
 * other sale write does, so two people editing the same receipt get a write
 * conflict rather than a silent last-write-wins.
 *
 * Deliberately NOT mirrored to the local db and never queued: it moves
 * stock and changes what the customer owes against a row whose current state
 * only the server knows. A delayed replay could deduct units a different sale
 * has since taken.
 *
 * N18: `review.client_request_id` is CHECKED here rather than assumed. The
 * Worker rejects a body without one, and the caller's id must be the STABLE
 * per-user-action id (SaleDetailModal's addRequestIdRef) -- minting one here
 * would make every retry a fresh request and re-add the same lines. So a
 * caller that lost the id fails locally, immediately and by name, instead of
 * spending a round trip to earn an opaque 400. (This is the guard; the actual
 * loss was api/methods.ts's registry wrapper dropping the fourth argument.)
 */
export async function addSaleItems(
  id: number | string,
  items: SaleItemAddition[] = [],
  notes = '',
  review: { client_request_id: string; expected_exchange_rate: number; expected_updated_at?: string; money_precision_version?: 1; expected_header_quote?: SaleMutationHeaderQuote; branch_redirect_id?: number },
): Promise<unknown> {
  // branch_redirect_id: the active branch the operator already confirmed for a sale at a disabled branch. It rides in
  // the saved request (a recovery replay keeps it) and is sent as the X-Branch-Redirect header; it is never in the body.
  const branchRedirect = review?.branch_redirect_id
  if (!String(review?.client_request_id || '').trim()) {
    throw new Error("addSaleItems needs the caller's stable client_request_id; it must never be generated per request.")
  }
  const body = review.money_precision_version === 1 ? structuredClone({ items, notes, ...review }) : {
    ...getDevicePayload(),
    items,
    notes,
    ...review,
  }
  delete (body as { branch_redirect_id?: number }).branch_redirect_id
  try {
    const result = await route(
      'sales:addItems',
      () => apiFetch('POST', `/api/sales/${encodeId(id)}/items`, body, undefined, branchRedirect ? { branchRedirect } : {}),
      null,
      true,
    ) as ResultRecord
    const db = await getLocalDb()
    await db.table('sales').update(id, {
      ...saleMoneyResponseFields(result),
      updated_at: getResultTimestamp(result),
    }).catch(() => {})
    return result
  } catch (error) {
    attachAttempted(error, structuredClone(body))
  }
}

export interface SaleAmendmentRequest {
  /** Sent as X-Branch-Redirect, never in the body (see addSaleItems). */
  branch_redirect_id?: number
  expected_recorded_line_total_usd?: number
  expected_header_quote?: SaleMutationHeaderQuote
  pricing_quote?: { gross_usd: number; product_discount_usd: number; manual_discount_usd: number; total_usd: number; total_khr: number }
  money_precision_version?: 1
  selling_price_input_usd?: number | string
  kind: 'line_quantity_increased' | 'line_quantity_decreased' | 'line_removed' | 'line_updated' | 'line_replaced' | 'delivery_fee_changed' | 'delivery_actual_cost_changed' | 'delivery_added'
  sale_item_id?: number
  quantity?: number
  applied_price_usd?: number
  base_price_usd?: number
  manual_discount_type?: 'percent' | 'fixed' | null
  manual_discount_value?: number
  manual_discount_usd?: number
  delivery_fee_usd?: number
  /** P10-23: who pays the delivery fee, corrected by the same amendment
      as the amount. Omitted leaves the recorded payer alone. */
  delivery_fee_paid_by?: 'customer' | 'store'
  delivery_actual_cost_usd?: number | string | null
  delivery_contact_id?: number
  replacement?: { product_id: number; quantity: number; applied_price_usd?: number; branch_id?: number | null }
  notes?: string
  client_request_id: string
  expected_exchange_rate: number
  expected_updated_at?: string
}

/**
 * S4-30: amend a recorded sale (POST /api/sales/:id/amendments).
 *
 * Same discipline as addSaleItems above and for the same reasons: it carries
 * the expected-updated-at stamp so two people correcting the same receipt get
 * a write conflict rather than a silent last-write-wins, and it is
 * deliberately never queued -- it moves stock in BOTH directions against
 * a row whose current state only the server knows, and a delayed replay could
 * hand back units another sale has since taken.
 *
 * Carries the same client_request_id guard as addSaleItems, for the same
 * reason: POST /amendments refuses a body without one (routes/sales.ts), and
 * the id must be the caller's stable per-action id, never a per-request mint.
 */
export async function amendSale(id: number | string, requestWithRedirect: SaleAmendmentRequest): Promise<unknown> {
  const { branch_redirect_id: branchRedirect, ...request } = requestWithRedirect
  if (!String(request?.client_request_id || '').trim()) {
    throw new Error("amendSale needs the caller's stable client_request_id; it must never be generated per request.")
  }
  const body = request.money_precision_version === 1 ? structuredClone(request) : {
    ...getDevicePayload(),
    ...request,
  }
  try {
    const result = await route(
      'sales:amend',
      () => apiFetch('POST', `/api/sales/${encodeId(id)}/amendments`, body, undefined, branchRedirect ? { branchRedirect } : {}),
      null,
      true,
    ) as ResultRecord
    const db = await getLocalDb()
    await db.table('sales').update(id, {
      ...saleMoneyResponseFields(result),
      ...(result?.isDelivery !== undefined ? { is_delivery: result.isDelivery } : {}),
      ...(result?.deliveryContactId !== undefined ? { delivery_contact_id: result.deliveryContactId } : {}),
      ...(result?.deliveryContactName !== undefined ? { delivery_contact_name: result.deliveryContactName } : {}),
      ...(result?.deliveryContactPhone !== undefined ? { delivery_contact_phone: result.deliveryContactPhone } : {}),
      ...(result?.deliveryContactAddress !== undefined ? { delivery_contact_address: result.deliveryContactAddress } : {}),
      ...(result?.deliveryFeeUsd !== undefined ? { delivery_fee_usd: result.deliveryFeeUsd } : {}),
      ...(result?.deliveryFeeKhr !== undefined ? { delivery_fee_khr: result.deliveryFeeKhr } : {}),
      ...(result?.deliveryFeePaidBy !== undefined ? { delivery_fee_paid_by: result.deliveryFeePaidBy } : {}),
      delivery_actual_cost_usd: result?.deliveryActualCostUsd,
      delivery_actual_cost_khr: result?.deliveryActualCostKhr,
      updated_at: getResultTimestamp(result),
    }).catch(() => {})
    return result
  } catch (error) {
    attachAttempted(error, { ...request })
  }
}

/** Sales-scoped driver picker for the atomic add-delivery correction. */
export function getSaleDeliveryOptions(search = ''): Promise<unknown> {
  const query = buildQueryString({ search }, { skipEmpty: true })
  return apiFetch('GET', appendQuery('/api/sales/delivery-options', query))
}

/**
 * The sale's amendment history (GET /api/sales/:id/amendments) -- the
 * STAFF-facing read. The receipt never calls this: it renders net state, which
 * is the whole point of the ledger split.
 *
 * No local fallback: an empty history fabricated offline would read as "this
 * sale was never amended", which is a wrong answer rather than a missing one.
 */
export function getSaleAmendments(id: number | string): Promise<unknown> {
  return route(
    `sales:amendments:${id}`,
    () => apiFetch('GET', `/api/sales/${encodeId(id)}/amendments`),
    null,
    { raceLocalFallback: false },
  )
}

/**
 * N41: one sale's RECORDS (GET /api/sales/:id/records) -- every change anybody
 * ever made to it, from every writer that records itself somewhere different.
 *
 * NOT getSaleAmendments with a longer name. That one reads the amendment
 * ledger and answers "how was this sale corrected"; this one unions the ledger
 * with audit_logs, the bulk-operation receipt and the sale's own creation, so a
 * sale cancelled inside a bulk action -- which writes nothing the ledger can
 * see -- still says who cancelled it and when.
 *
 * No local fallback, for the same reason the amendment history has none: an
 * empty list fabricated offline reads as "nobody ever touched this sale",
 * which is a wrong answer rather than a missing one.
 */
export function getSaleRecords(id: number | string): Promise<unknown> {
  return route(
    `sales:records:${id}`,
    () => apiFetch('GET', `/api/sales/${encodeId(id)}/records`),
    null,
    { raceLocalFallback: false },
  )
}

export function getSalesExport(params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params, { skipEmpty: false })
  return route(
    `sales:export:${query || 'all'}`,
    () => apiFetch('GET', appendQuery('/api/sales/export', query)),
    // An export must come from the server. Racing a fabricated empty object
    // could win before the live response and produce a blank download.
    null,
    { raceLocalFallback: false },
  )
}

// Unbounded revenue/count aggregate matching the /api/sales list's filters
// (see routes/sales.ts's /stats handler) -- used for the Sales page header
// so it stops silently under-reporting once a filtered range has more rows
// than the list's own page cap.
export async function getSalesStats(params: QueryParams = {}, options: SalesReadOptions = {}): Promise<SalesStatsResult> {
  const query = buildQueryString(params, { skipEmpty: false })
  const channel = `sales:stats:${query}`
  const scope = captureActorReadScope(channel)
  const result = await route(
    channel,
    async () => requireSalesStatsResult(await apiFetch(
      'GET', appendQuery('/api/sales/stats', query), undefined, options.timeoutMs,
      { signal: options.signal },
    )),
    null,
    // A timed-out totals read already used its whole window: a second one would show the red box only after twice the wait. A dropped connection still retries.
    { signal: options.signal, raceLocalFallback: false, staleWhileRevalidate: false, retryTimedOutRead: false },
  )
  assertActorReadScope(scope)
  if (options.signal?.aborted) {
    const error = new Error('Request canceled')
    error.name = 'AbortError'
    throw error
  }
  try {
    return requireSalesStatsResult(result)
  } catch (error) {
    if (result !== null) cacheEvictValue(channel, result)
    throw error
  }
}

// Range-scoped figures + fold breakdowns for the Sales page's StatsStrip
// (routes/sales.ts /stats-strip: kernel totals, payment mix, status mix,
// the range's customer returns). Plain apiFetch, no fabricated-zero
// fallback: a failed read should surface as the strip's error/empty state,
// never as an all-zero day that reads as "no sales".
export function getSalesStatsStrip(params: { startDate: string; endDate: string; startTime?: string; endTime?: string; createdFrom?: string; createdTo?: string; branchId?: string | number }): Promise<unknown> {
  const query = buildQueryString(params as QueryParams, { skipEmpty: true })
  return apiFetch('GET', appendQuery('/api/sales/stats-strip', query))
}

// ---- Phase X (Part 395): daily report + per-courier delivery totals -------
// No local fallbacks that fabricate zeros: a failed report read should show
// the error path, never an all-zero report that reads as "no sales".

export function getDeliveryContactReport(params: QueryParams = {}): Promise<unknown> {
  const query = buildQueryString(params, { skipEmpty: false })
  return route(
    `sales:delivery-contact-report:${query}`,
    () => apiFetch('GET', appendQuery('/api/sales/delivery-contact-report', query)),
    null,
  )
}

export function getCustomerSalesReport(params: QueryParams = {}): Promise<unknown> {
  // P10-21: skipEmpty so an unset startDate/endDate (all-time) never reaches
  // the Worker as a literal empty string -- the same shape the supplier
  // purchases query drops empty from/to values with.
  const query = buildQueryString(params, { skipEmpty: true })
  return route(
    `sales:customer-report:${query}`,
    () => apiFetch('GET', appendQuery('/api/sales/customer-report', query)),
    null,
  )
}
