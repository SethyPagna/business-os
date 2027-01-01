import { readMergeCostQuotation, type MergeCostQuotation, type MergeCostPreviewPlan, type MergeCostReview } from '../utils/mergeCostPreview.ts'
export type { MergeCostAuthority, MergeCostQuotation, MergeCostPreviewPlan, MergeCostReview } from '../utils/mergeCostPreview.ts'
import { apiFetch, cacheInvalidate, route } from './http.ts'
import { ensureClientRequestId } from './requestIds.ts'
import { getClientDeviceInfo } from '../utils/deviceInfo.ts'
import { captureActorReadScope, assertActorReadScope, assertActorWriteIdentity } from './actorReadScope.ts'
import type { ActorWriteIdentity } from './actorReadScope.ts'
import type { SelectedConflictGroupFinalizeRequest, SelectedConflictGroupReviewRequest } from '../utils/selectedConflictActionReview.ts'

export async function confirmProductCostReview(productId: number | string, body: { client_request_id: string; reviewed_digest: string; value: number }): Promise<unknown> {
  const result = await apiFetch('POST', `/api/products/${encodeURIComponent(String(productId))}/cost-review/confirm`, body)
  cacheInvalidate('products')
  return result
}

type ProductPayload = Record<string, unknown>

export type MergeDuplicateProductsChunkResult = {
  success: boolean
  complete: boolean
  blockedOnly?: boolean
  interrupted?: boolean
  interruptionCode?: 'merge_budget_reached' | 'merge_infrastructure_interrupted' | null
  error?: string
  stalled: boolean
  madeProgress: boolean
  batchLimit: number
  mergedGroups: number
  mergedProducts: number
  remainingProductsBefore: number
  remainingProducts: number | null
  remainingGroupCount: number | null
  maxAdditionalRequests: number | null
  requestId: string | null
  processedCaseKeys: string[]
  actionHistoryIds: number[]
  mergeOperationIds: string[]
  undoPendingOperationIds: string[]
  undoPendingCount: number
  refusals: Array<{ caseKey: string; keeperId: number; mergedId: number; mergedName: string | null; code: string; error: string }>
}

export type LeadingZeroMergeManifest = {
  scope: 'leading_zero'
  manifest_version: 1
  manifest_digest: string
  groups: Array<{ keeper_id: number; member_ids: number[] }>
}

export type MergeDuplicateProductsOptions = {
  costReview?: MergeCostReview
  requestId?: string
  signal?: AbortSignal
  manifest?: LeadingZeroMergeManifest
}

const MERGE_DUPLICATES_CHUNK_TIMEOUT_MS = 120_000
export const MERGE_DUPLICATES_PREVIEW_TIMEOUT_MS = 30_000
export const SELECTED_CONFLICT_MERGE_TIMEOUT_MS = 120_000

export type SelectedConflictGroupReviewMember = {
  id: number
  name: string | null
  barcode: string | null
  category: string | null
  brand: string | null
  unit: string | null
  image_path: string | null
  updated_at: string | null
  cost_price_usd: number | string | null
  cost_price_khr: number | string | null
  selling_price_usd: number | string | null
  selling_price_khr: number | string | null
  wholesale_price_usd: number | string | null
  wholesale_price_khr: number | string | null
}

export type SelectedConflictGroupReviewGroup = {
  ordinal: number
  group_key: string
  source_group_keys: string[]
  member_ids: number[]
  eligibility_basis: 'name' | 'barcode' | null
  eligibility_value: string | null
  members: SelectedConflictGroupReviewMember[]
  options: {
    barcode_source_ids: number[]
    category_source_ids: number[]
    brand_source_ids: number[]
    unit_source_ids: number[]
  }
  economics: {
    merged: Partial<Record<'cost_price_usd' | 'cost_price_khr' | 'selling_price_usd' | 'selling_price_khr' | 'wholesale_price_usd' | 'wholesale_price_khr', number | null>>
    distinctCosts: Partial<Record<'cost_price_usd' | 'cost_price_khr', number[]>>
    issues: Array<{ field: string; rowId: number | null; value: unknown; code: 'negative' | 'malformed' }>
  }
  stock: {
    rows: Array<{ product_id: number; branch_id: number; branch_name: string | null; quantity: number }>
    projected_by_branch: Array<{ branch_id: number; branch_name: string | null; quantity: number }>
  }
  lots: {
    rows: Array<{
      product_id: number
      batch_id: number
      batch_key: string
      lot_code: string | null
      expiry_date: string | null
      received_at: string | null
      is_active: number
      notes: string | null
      unit_cost_usd: number | null
      received_quantity: number | null
      received_branch_id: number | null
      received_cost_usd: number | null
      supplier_id: number | null
      supplier_name: string | null
      payment_status: string | null
      credit_due_date: string | null
      branch_id: number | null
      quantity: number | null
    }>
    projected_quantity: number
    count: number
  }
  state_digest: string
  status?: 'actionable' | 'blocked' | 'ready' | 'partial' | 'completed' | 'refused' | 'reversed' | 'history_pending'
  resolution?: SelectedConflictGroupFinalizeRequest['resolutions'][number] | null
  projected_result?: { economics?: SelectedConflictGroupReviewGroup['economics']['merged']; costAuthority?: import('../utils/mergeCostPreview.ts').MergeCostAuthority } | null
  blocked: null | {
    code: 'stale_group_members' | 'incompatible_group_identity' | 'overlap_requires_selection' | 'invalid_merge_numeric'
    message: string
  }
}

export type SelectedConflictGroupReviewRemoval = {
  action_ordinal: number
  product_id: number
  reason: string
  status: 'reviewed' | 'blocked' | 'ready' | 'approval_pending' | 'undo_ready' | 'refused' | 'reversed'
  operation_id: string
  state_digest: string
  plan_digest: string
  blocker: null | { code: string; message: string }
  product: Record<string, unknown> | null
  branch_stock: Array<Record<string, unknown>>
  batches: Array<Record<string, unknown>>
  branch_batch_stock: Array<Record<string, unknown>>
  source_bytes: number
}

export type SelectedConflictGroupReviewPage = {
  cursor: string
  next_cursor: string | null
  limit: number
  groups: SelectedConflictGroupReviewGroup[]
  removals: SelectedConflictGroupReviewRemoval[]
}

export type SelectedConflictGroupReviewResult = {
  success: true
  manifest_version: 1
  resolution_version: 2
  review_id: string
  draft_digest: string
  manifest_digest: string | null
  status: 'draft' | 'finalized' | 'running' | 'approval_pending' | 'completed' | 'interrupted'
  expires_at: string
  counts: {
    requested_actions: number
    requested_groups: number
    requested_removals: number
    actionable_groups: number
    blocked_groups: number
    total_members: number
  }
  page: SelectedConflictGroupReviewPage
}

export type SelectedConflictGroupFinalizeResult = {
  costAuthorities?: Array<{ group_key: string; costAuthority: import('../utils/mergeCostPreview.ts').MergeCostAuthority }>
  success: true
  manifest_version: 1
  resolution_version: 2
  review_id: string
  manifest_digest: string
  status: 'finalized'
  counts: {
    requested_groups: number
    canonical_groups: number
    ready_groups: number
    blocked_groups: number
    total_members: number
    merge_folds: number
    requested_actions?: number
    requested_removals?: number
    ready_removals?: number
    blocked_removals?: number
  }
  summary: {
    groups_ready: number
    groups_blocked: number
    image_effect_groups: number
    removals_ready?: number
    removals_blocked?: number
  }
}

export type SelectedConflictGroupApplyBody = {
  review_id: string
  manifest_digest: string
  client_request_id: string
}

export type SelectedConflictGroupApplyCounts = {
  requested_actions: number
  requested_groups: number
  requested_removals: number
  total_members: number
  canonical_groups: number
  pending_groups: number
  partial_groups: number
  completed_groups: number
  refused_groups: number
  blocked_groups: number
  reversed_groups: number
  history_pending_groups: number
  undo_ready_groups: number
  merge_folds: number
  pending_folds: number
  committed_folds: number
  refused_folds: number
  reversed_folds: number
  removal_actions: number
  pending_removals: number
  approval_pending_removals: number
  completed_removals: number
  refused_removals: number
  blocked_removals: number
  reversed_removals: number
}

export type SelectedConflictGroupApplyResult = {
  success: true
  manifest_version: 1
  resolution_version: 2
  review_id: string
  manifest_digest: string
  status: 'running' | 'approval_pending' | 'completed' | 'interrupted'
  continuation_required: boolean
  approval_required: boolean
  counts: SelectedConflictGroupApplyCounts
  groups: Array<{
    group_key: string
    status: string
    processed_folds: number
    keeper_id?: number
    merged_ids: number[]
    operation_ids: string[]
  }>
  removals: Array<{
    action_ordinal: number
    product_id: number
    status: 'undo_ready' | 'approval_pending'
    pending_action_id?: number | null
    action_history_id?: number | null
    undo_availability: 'ready' | 'unavailable'
    generation: number
  }>
  interruption_code?: string
  interruption_message?: string
}

function getDevicePayload(): ProductPayload {
  return { ...getClientDeviceInfo() }
}

function encodeId(id: string | number): string {
  return encodeURIComponent(String(id))
}

// writeIdentity: the receiving Stock Session's create, refused only when the
// signed-in owner changes -- a same-user session reset mid-request keeps the
// confirmed product, as its stock writes do. Every other caller keeps the read fence.
export async function createProduct(payload: ProductPayload = {}, assertCurrent?: () => void, writeIdentity?: ActorWriteIdentity): Promise<unknown> {
  const scope = writeIdentity ? null : captureActorReadScope('products')
  const check = () => {
    if (writeIdentity) assertActorWriteIdentity(writeIdentity)
    else assertActorReadScope(scope!, false)
    assertCurrent?.()
  }
  check()
  const body = ensureClientRequestId({ ...getDevicePayload(), ...(payload || {}) }, 'product')
  delete body.is_active
  const result = await route(
    'products:create',
    () => { check(); return apiFetch('POST', '/api/products', body) },
    null,
    writeIdentity ? { isWrite: true, writeIdentity } : true,
  )
  // With writeIdentity, route() has already refused an answer for another owner.
  if (scope) assertActorReadScope(scope, false)
  assertCurrent?.()
  return result
}

export async function updateProduct(id: string | number, payload: ProductPayload = {}, assertCurrent?: () => void): Promise<unknown> {
  const scope = captureActorReadScope('products')
  const check = () => { assertActorReadScope(scope, false); assertCurrent?.() }
  check()
  // client_request_id: a queued edit (Review Required) is stored with it, so a retried request answers with the row the first
  // attempt queued instead of queueing a second one (cloudflare/src/lib/pendingActions.ts createPendingActionOnce).
  const body = ensureClientRequestId({ ...getDevicePayload(), ...(payload || {}) }, 'product-edit')
  delete body.is_active
  const result = await route(
    'products:update',
    () => { check(); return apiFetch('PUT', `/api/products/${encodeId(id)}`, body) },
    null,
    true,
  )
  check()
  return result
}

export async function deleteProduct(id: string | number, reason?: string, expectedUpdatedAt?: string | null): Promise<unknown> {
  const payload = ensureClientRequestId({ reason: reason ?? '', ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) }, 'product-remove')
  return route(
    'products:delete',
    () => apiFetch('DELETE', `/api/products/${encodeId(id)}`, payload),
    null,
    true,
  )
}

// The 10k+-safe path -- see cloudflare/src/lib/bulkDeleteEngine.ts for the
// full reasoning. Fires the job and returns immediately (202-style); the
// actual deletion happens server-side via the queue, polled through
// getBulkDeleteJobStatus below. No cacheInvalidate/route() wrapping here
// unlike the single-item calls above -- there's nothing to optimistically
// update locally yet (the job hasn't processed anything at the moment this
// resolves), and the eventual real-time `broadcast(...)` the job fires on
// completion (see bulkDeleteEngine.ts) is what actually refreshes every
// connected client's product list, this tab included.
export async function startBulkDeleteJob(ids: Array<string | number>, reason: string): Promise<{ jobId: string; totalCount: number }> {
  const result = (await apiFetch('POST', '/api/products/bulk-delete-jobs', { ids: ids.map((id) => Number(id)), reason })) as
    | { success?: boolean; jobId?: string; totalCount?: number; error?: string }
    | undefined
  if (!result?.jobId) throw new Error(result?.error || 'Failed to start bulk delete')
  return { jobId: result.jobId, totalCount: result.totalCount ?? ids.length }
}

export type BulkDeleteJobStatus = {
  id: string
  status: 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled'
  totalCount: number
  processedCount: number
  failedCount: number
  lastError: string | null
}

export async function getBulkDeleteJobStatus(jobId: string): Promise<BulkDeleteJobStatus> {
  const result = (await apiFetch('GET', `/api/products/bulk-delete-jobs/${encodeId(jobId)}`)) as { success?: boolean; job?: BulkDeleteJobStatus; error?: string } | undefined
  if (!result?.job) throw new Error(result?.error || 'Bulk delete job not found')
  return result.job
}

export async function cancelBulkDeleteJob(jobId: string): Promise<void> {
  await apiFetch('POST', `/api/products/bulk-delete-jobs/${encodeId(jobId)}/cancel`)
}

export function createProductVariant(payload: ProductPayload = {}): Promise<unknown> {
  const body = { ...payload }
  delete body.is_active
  return route(
    'products:create',
    () => apiFetch('POST', '/api/products/variant', body),
    null,
    true,
  )
}

// Retroactive cleanup for products already sitting in the catalog as
// separate rows for what's really the same item, differing only in which
// branch's stock ended up on which row (see the matching backend comment,
// routes/products.ts's POST /merge-duplicates, for the full identity rule
// and why import alone never catches this). Not tied to any one product --
// scans the whole catalog server-side, so no payload needed.
export function mergeDuplicateProducts(options: MergeDuplicateProductsOptions = {}): Promise<MergeDuplicateProductsChunkResult> {
  // One request id is retained by the caller for the entire bounded run. The
  // same body also lets apiFetch share an in-flight retry after a double tap.
  const body = ensureClientRequestId({
    ...(options.manifest || getDevicePayload()),
    client_request_id: options.requestId,
    ...(options.costReview ? { cost_review: options.costReview } : {}),
  }, 'product-merge')
  return route(
    'products:mergeDuplicates',
    () => apiFetch('POST', '/api/products/merge-duplicates', body, MERGE_DUPLICATES_CHUNK_TIMEOUT_MS, { signal: options.signal }),
    null,
    true,
  ) as Promise<MergeDuplicateProductsChunkResult>
}

// Read-only dry run for the endpoint above (GET /api/products/merge-
// duplicates/preview) -- lets MergeDuplicatesReviewModal show exactly
// which products would merge before the person commits to the real POST.
// Deliberately not routed through `route()`'s write-queue/offline-replay
// machinery the way mergeDuplicateProducts() above is: this never mutates
// anything, so there's nothing to replay if it fails offline -- a plain
// apiFetch that the modal can just retry is the right shape for a GET.
export function previewMergeDuplicateProducts(options: { signal?: AbortSignal; scope?: 'leading_zero' } = {}): Promise<unknown> {
  const suffix = options.scope === 'leading_zero' ? '?scope=leading_zero' : ''
  return apiFetch('GET', `/api/products/merge-duplicates/preview${suffix}`, undefined, MERGE_DUPLICATES_PREVIEW_TIMEOUT_MS, { signal: options.signal })
}

// On demand: this module is in the storefront's first load, the search list behind the groups is not. A file that cannot be loaded leaves the Worker's own groups.
const groupsOfThisPage = (signal?: AbortSignal) => import('./productConflictGroups.ts').then((groups) => groups.readConflictGroups(signal), () => null)

// Products → Duplicates review section ("possibly the same" residue --
// same real barcode with differing details, or same display name with
// different barcodes). The sweep and dismiss mirror the contacts
// Possible Duplicates panel; the merge is a one-pair fold where the
// REVIEWER picked the keeper, so both ids ride in the payload. Without `ids`, every
// group (the review tab, and Keep both on a list row): this page makes the groups,
// and the Worker compares the whole catalogue only when the page cannot.
// With `ids` it answers the same-barcode groups of those products by index
// seeks: the marks on the rows the Products list shows. Always read from the
// server; the two writes go through route() like every other real mutation.
export function getPossiblySameProducts(options: { ids?: readonly number[] } = {}): Promise<unknown> {
  const suffix = options.ids ? `?ids=${options.ids.join(',')}` : ''
  return route(
    `products:possibleDuplicates${suffix}`,
    async (signal?: AbortSignal) => (options.ids ? null : await groupsOfThisPage(signal))
      ?? apiFetch('GET', `/api/products/possible-duplicates${suffix}`, undefined, undefined, signal ? { signal } : undefined),
    null,
    { raceLocalFallback: false, bypassCache: true },
  )
}

// Conflicts' other two sections (cloudflare/src/lib/productDataGaps.ts): products whose cost was never recorded and
// products with no barcode. Always read fresh: the list shrinks the moment a row is fixed.
export type ProductDataGapKind = 'unknown_cost' | 'empty_barcode' | 'placeholder_barcode'
export type ProductConflictMark = 'zero_cost_confirmed' | 'no_barcode'
export type ProductDataGapRow = {
  id: number
  name: string | null
  barcode: string | null
  sku: string | null
  brand: string | null
  category: string | null
  stock_quantity: number
  image_path: string | null
  /** unknown_cost only. */
  reasons?: Array<'catalog_unknown' | 'lots_unknown' | 'held_unknown' | 'zero_unconfirmed'>
  unknown_lot_count?: number
  unknown_units?: number
  held_unknown_count?: number
  held_unknown_units?: number
}
export type ProductDataGapPage = { items: ProductDataGapRow[]; has_more: boolean; next_after: number | null }
/** unknown_cost is absent for a role without product_cost_view. */
export type ProductDataGapCounts = { unknown_cost?: number; empty_barcode: number; placeholder_barcode: number }

// Products with missing details and the category names to change (cloudflare/src/lib/productFillDetails.ts).
export type ProductFillField = 'brand' | 'category' | 'unit' | 'barcode'
/** `sure` and `is_new` come with a stored proposal only (source 'stored'). */
export type ProductFillSuggestion = { value: string; source: 'start' | 'learned' | 'stored'; sure?: boolean; is_new?: boolean }
export type ProductMissingRow = {
  id: number
  name: string
  sku: string | null
  image_path: string | null
  updated_at: string | null
  need: ProductFillField[]
  brand: ProductFillSuggestion | null
  category: ProductFillSuggestion | null
  unit: ProductFillSuggestion | null
}
/** One brand written in several ways; `target` is the spelling most products use, null on a tie. */
export type ProductBrandDouble = { target: string | null; spellings: Array<{ value: string; count: number }> }
export type ProductNameChange = { id: number; name: string; from: string; to: string; sure: boolean; note: string }
/** A running or planned promotion that holds a category or brand by name. */
export type ProductPromotionName = { title: string; field: 'brand' | 'category'; name: string }
export type ProductMissingDetails = {
  promotions?: ProductPromotionName[]
  /** Old category names that some product keeps even when all its listed lines move. */
  held_names?: string[]
  products: ProductMissingRow[]
  brands: string[]
  categories: string[]
  units: string[]
  brand_doubles?: ProductBrandDouble[]
  names: ProductNameChange[]
  name_counts: Record<string, number>
  proposals: { fill: number; names: number } | null
}

/** Rewrites one brand's other spellings to `to`, with its Undo record. */
export function mergeBrandSpellings(from: string[], to: string): Promise<{ products: number }> {
  return route(
    'products:mergeBrandSpellings',
    () => apiFetch('POST', '/api/products/data-gaps/merge-brands', { from, to }),
    null,
    true,
  ) as Promise<{ products: number }>
}
/** Empty fields to fill, or with `from` a category's new name while the product still has the old one. */
export type ProductFillItem = { id: number; updated_at?: string | null; brand?: string; category?: string; unit?: string; barcode?: string; from?: string }
export type ProductFillResult = { filled: number; skipped: Array<{ id: number; name: string; reason: string }>; action_history_id: number }

export function getProductMissingDetails(): Promise<ProductMissingDetails> {
  return route(
    'products:missingDetails',
    (signal?: AbortSignal) => apiFetch('GET', '/api/products/data-gaps/missing', undefined, undefined, signal ? { signal } : undefined),
    null,
    { raceLocalFallback: false, bypassCache: true },
  ) as Promise<ProductMissingDetails>
}

/** At most 50 products; `stepId` adds them to the undo record an earlier batch of the same press wrote. */
export function fillProductDetails(items: ProductFillItem[], stepId: number | null = null): Promise<ProductFillResult> {
  return route(
    'products:fillDetails',
    () => apiFetch('POST', '/api/products/data-gaps/fill', { items, ...(stepId ? { step_id: stepId } : {}) }),
    null,
    true,
  ) as Promise<ProductFillResult>
}

/** "This is right as it is": the product leaves the lists for these fields. */
export function dismissMissingDetails(id: number, fields: ProductFillField[]): Promise<{ action_history_id: number }> {
  return route(
    'products:dismissMissing',
    () => apiFetch('POST', '/api/products/data-gaps/dismiss', { id, fields }),
    null,
    true,
  ) as Promise<{ action_history_id: number }>
}

export function loadProductProposals(lines: unknown): Promise<{ loaded: number }> {
  return route(
    'products:loadProposals',
    () => apiFetch('POST', '/api/products/data-gaps/proposals', lines),
    null,
    true,
  ) as Promise<{ loaded: number }>
}

export function removeProductProposals(): Promise<unknown> {
  return route('products:removeProposals', () => apiFetch('DELETE', '/api/products/data-gaps/proposals'), null, true)
}

export const PRODUCT_DATA_GAP_PAGE_SIZE = 20

export function getProductDataGaps(kind: ProductDataGapKind, after: number | null): Promise<ProductDataGapPage> {
  const query = `kind=${kind}&limit=${PRODUCT_DATA_GAP_PAGE_SIZE}${after ? `&after=${after}` : ''}`
  return route(
    `products:dataGaps:${query}`,
    (signal?: AbortSignal) => apiFetch('GET', `/api/products/data-gaps?${query}`, undefined, undefined, signal ? { signal } : undefined),
    null,
    { raceLocalFallback: false, bypassCache: true },
  ) as Promise<ProductDataGapPage>
}

export function getProductDataGapCounts(): Promise<ProductDataGapCounts> {
  return route(
    'products:dataGapCounts',
    (signal?: AbortSignal) => apiFetch('GET', '/api/products/data-gaps/counts', undefined, undefined, signal ? { signal } : undefined),
    null,
    { raceLocalFallback: false, bypassCache: true },
  ).then((payload) => (payload as { counts: ProductDataGapCounts }).counts)
}

// "Confirm $0" and "This product has no barcode" (set: false takes the decision back). The Worker audits each change and records
// an undo entry; neither touches cost, stock or sales.
// A Review-tier account's decision is queued for an admin instead (202 { pending: true, pendingActionId }): nothing is applied yet.
// The caller refreshes the "waiting for review" tags (noteQueuedForReview); the transport must not import that store, which would pull
// it into the shared API chunk's closure (tests/performanceBudgets.test.ts). Asking again returns the same open request.
export function setProductConflictMark(productId: number, mark: ProductConflictMark, set: boolean): Promise<{ changed?: boolean; pending?: boolean; pendingActionId?: number; action_history_id?: number }> {
  return route(
    'products:conflictMark',
    () => apiFetch('POST', '/api/products/data-gaps/marks', { product_id: productId, mark, set }),
    null,
    true,
  ) as Promise<{ changed?: boolean; pending?: boolean; pendingActionId?: number; action_history_id?: number }>
}

// Staff callers go through components/shared/twinDismissalsTransport.ts dismissProductClusterAndRefresh, which also re-reads the rulings behind the Duplicate tag.
export function dismissProductDuplicateCluster(type: 'leadingzero' | 'barcode' | 'name' | 'similar', value: string): Promise<unknown> {
  return route(
    'products:dismissDuplicateCluster',
    () => apiFetch('POST', '/api/products/possible-duplicates/dismiss', { type, value }),
    null,
    true,
  )
}

// Read-only dry run behind every "keep this one" decision: what the row being
// discarded still holds (per branch, per lot) and whether the merge would move
// the keeper's prices. Callers open the confirm dialog with these numbers, so
// the operator answers with the facts in view. Plain apiFetch -- it writes
// nothing and is safe to repeat.
// `keep` is the Resolve grid's Keep merge (owner N1/N3, 23 Sep 2026): a pair
// the system listed together is never blocked for a name or barcode
// difference, and the answer adds the kept product's stock per branch and,
// with `groupIds`, the cost the merge rule gives the whole group.
export async function getMergeCostPreview(plan: MergeCostPreviewPlan, signal?: AbortSignal): Promise<MergeCostQuotation> {
  const scope = captureActorReadScope('products')
  const raw = await apiFetch('POST', '/api/products/resolve/cost-preview', plan, undefined, signal ? { signal } : undefined) as Record<string, unknown>
  assertActorReadScope(scope)
  if (raw.success !== true || raw.keepId !== plan.keepId || raw.reviewedDigest !== plan.reviewedDigest || (!Array.isArray(raw.steps) || raw.steps.length !== plan.steps.length || raw.steps.some((step, index) => step?.mergeId !== plan.steps[index].mergeId || step?.stock !== plan.steps[index].stock)) || signal?.aborted) throw Object.assign(new Error('Cost preview changed. Reload and review again.'), { code: 'merge_state_conflict' })
  return readMergeCostQuotation(raw, plan.keepId)
}

export function getMergePreview(
  keepId: number | string,
  mergeId: number | string,
  options: { keep?: boolean; groupIds?: Array<number | string>; signal?: AbortSignal } = {},
): Promise<unknown> {
  let query = `keepId=${encodeURIComponent(String(keepId))}&mergeId=${encodeURIComponent(String(mergeId))}`
  if (options.keep) query += '&keep=1'
  if (options.keep && options.groupIds?.length) query += `&groupIds=${options.groupIds.map((id) => encodeURIComponent(String(id))).join(',')}`
  return apiFetch('GET', `/api/products/possible-duplicates/merge-preview?${query}`, undefined, undefined, options.signal ? { signal: options.signal } : undefined)
}

// `stock` is the operator's answer for the discarded row's remaining stock:
// 'merge' moves every lot onto the keeper keeping its batch and branch, and
// 'write_off' zeroes them against a balancing ledger entry. It is deliberately
// NOT defaulted here: the server refuses a stocked row with no answer (400
// stock_choice_required) rather than guessing, and a default in the transport
// would quietly reinstate exactly the silent behaviour that was wrong.
/** The Resolve grid's Final column per field: a record's value or a typed one
 *  (never a typed barcode or image). The Worker reads them from the frozen
 *  reviewed rows (cloudflare/src/lib/productResolveChoices.ts). */
export type ProductResolveChoice = { source_id: number } | { custom: string | number }
export type ProductResolveChoices = Partial<Record<
  'name' | 'barcode' | 'brand' | 'category' | 'unit' | 'selling_price_usd' | 'wholesale_price_usd' | 'image',
  ProductResolveChoice
>>

/** What a person says about the stock a merge removes: Reason and Note (utils/stockKindNote.ts stockKindNoteWire). */
export type MergeRemovalWords = { reason?: string; stock_reason?: string }

export function mergePossiblySameProducts(
  keepId: number | string,
  mergeId: number | string,
  stock?: 'merge' | 'write_off',
  keep?: {
    resolve?: { requestId: string; reviewedDigest: string; steps: Array<{ mergeId: number; stock?: 'merge' | 'write_off' }> }
    choices?: ProductResolveChoices
  },
  costReview?: { version: 1; reviewed_digest: string },
  removal?: MergeRemovalWords,
): Promise<unknown> {
  const body: Record<string, unknown> = stock ? { keepId, mergeId, stock } : { keepId, mergeId }
  if (costReview) body.cost_review = costReview
  if (removal) Object.assign(body, removal)
  if (keep) {
    body.keep = true
    if (keep.resolve) body.resolve = keep.resolve
    // The Worker refuses choices without a reviewed plan (400 invalid_resolve_choices).
    if (keep.resolve && keep.choices && Object.keys(keep.choices).length) body.choices = keep.choices
  }
  return route(
    'products:mergePossiblySame',
    () => apiFetch('POST', '/api/products/possible-duplicates/merge', body),
    null,
    true,
  )
}

export function createSelectedConflictGroupReview(
  body: SelectedConflictGroupReviewRequest,
  options: { signal?: AbortSignal } = {},
): Promise<SelectedConflictGroupReviewResult> {
  return apiFetch(
    'POST',
    '/api/products/possible-duplicates/merge-batch/preview',
    body,
    MERGE_DUPLICATES_PREVIEW_TIMEOUT_MS,
    { signal: options.signal },
  ) as Promise<SelectedConflictGroupReviewResult>
}

export function getSelectedConflictGroupReviewPage(
  reviewId: string,
  cursor: string,
  limit = 50,
  options: { signal?: AbortSignal } = {},
): Promise<SelectedConflictGroupReviewResult> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 50)))
  const safeCursor = /^\d+$/.test(String(cursor)) ? String(cursor) : '0'
  return apiFetch(
    'GET',
    `/api/products/possible-duplicates/merge-batch/reviews/${encodeId(reviewId)}?cursor=${encodeURIComponent(safeCursor)}&limit=${safeLimit}`,
    undefined,
    MERGE_DUPLICATES_PREVIEW_TIMEOUT_MS,
    { signal: options.signal },
  ) as Promise<SelectedConflictGroupReviewResult>
}

export function finalizeSelectedConflictGroupReview(
  reviewId: string,
  body: SelectedConflictGroupFinalizeRequest,
  options: { signal?: AbortSignal } = {},
): Promise<SelectedConflictGroupFinalizeResult> {
  return apiFetch(
    'POST',
    `/api/products/possible-duplicates/merge-batch/reviews/${encodeId(reviewId)}/finalize`,
    body,
    SELECTED_CONFLICT_MERGE_TIMEOUT_MS,
    { signal: options.signal },
  ) as Promise<SelectedConflictGroupFinalizeResult>
}

export function makeSelectedConflictGroupApplyBody(
  finalized: Pick<SelectedConflictGroupFinalizeResult, 'review_id' | 'manifest_digest'>,
): SelectedConflictGroupApplyBody {
  return {
    review_id: finalized.review_id,
    manifest_digest: finalized.manifest_digest,
    client_request_id: finalized.review_id,
  }
}

export async function applySelectedConflictGroupReview(
  body: SelectedConflictGroupApplyBody,
  options: { signal?: AbortSignal } = {},
): Promise<SelectedConflictGroupApplyResult> {
  try {
    return await apiFetch(
      'POST',
      '/api/products/possible-duplicates/merge-batch',
      body,
      SELECTED_CONFLICT_MERGE_TIMEOUT_MS,
      { signal: options.signal },
    ) as SelectedConflictGroupApplyResult
  } finally {
    cacheInvalidate('products')
    cacheInvalidate('inventory')
  }
}

// Zero-quantity product cleanup (progress.md part 91's full spec, part 97
// build): a read-only candidate scan plus a confirm-only delete, mirroring
// mergeDuplicateProducts()/previewMergeDuplicateProducts() above -- GET for
// the read (safe to call repeatedly, no write-queue involvement needed),
// POST for the actual soft-delete (goes through `route()` since it's a
// real mutation the offline write-queue should know how to replay).
export function previewZeroQuantityCandidates(thresholdDays?: number): Promise<unknown> {
  const query = typeof thresholdDays === 'number' && Number.isFinite(thresholdDays)
    ? `?thresholdDays=${encodeURIComponent(String(Math.max(0, Math.floor(thresholdDays))))}`
    : ''
  return apiFetch('GET', `/api/products/zero-quantity-candidates${query}`)
}

export function deleteZeroQuantityProducts(ids: Array<string | number>, thresholdDays?: number): Promise<unknown> {
  return route(
    'products:zeroQuantityDelete',
    () => apiFetch('POST', '/api/products/zero-quantity-delete', { ids, thresholdDays }),
    null,
    true,
  )
}

// Attaching Library photos to products by filename (routes/products.ts's
// POST /wire-images/preview + /wire-images). Same preview-then-apply split
// as merge-duplicates above and for the same reason: this runs across the
// whole catalog, so the person has to see what would move before it moves.
//
// The apply call sends back the exact changes the preview showed rather
// than a "do it again" flag -- re-matching server-side could apply
// something the reviewer never saw if the Library changed in between.
export function previewWireProductImages(): Promise<unknown> {
  return apiFetch('POST', '/api/products/wire-images/preview')
}

export function wireProductImages(changes: unknown[]): Promise<unknown> {
  return route(
    'products:wireImages',
    () => apiFetch('POST', '/api/products/wire-images', { changes }),
    null,
    true,
  )
}

// The undo for the two above. Detaches only -- every file stays in the
// Library, which is what makes re-running the preview after a bad wire a
// real recovery path rather than a re-upload.
export function unwireProductImages(productIds: Array<string | number>): Promise<unknown> {
  return route(
    'products:unwireImages',
    () => apiFetch('POST', '/api/products/unwire-images', { productIds }),
    null,
    true,
  )
}

// D5 (Part 578, item 3): attribute a supplier to a product's unattributed
// (supplier_id NULL) lots after the fact -- the "stays linkable later" case
// from migration 0062. Routed like every other real mutation; the server
// records it as one undoable/redoable action (surfaced by the Products page's
// ActionHistoryBar). batchIds narrows to specific lots; omit to take every
// unattributed lot the product has.
export function backfillProductSupplier(
  productId: string | number,
  supplierId: number,
  batchIds: Array<number>,
): Promise<{ success?: boolean; updated?: number; already?: boolean; actionHistoryId?: number | null; error?: string } | null> {
  return route(
    'products:backfillSupplier',
    () => apiFetch('POST', `/api/products/${encodeId(productId)}/suppliers/backfill`, {
      supplierId, batchIds,
    }) as Promise<{ success?: boolean; updated?: number; already?: boolean; actionHistoryId?: number | null; error?: string }>,
    null,
    true,
  )
}

export function bulkImportProducts(payload: ProductPayload = {}): Promise<unknown> {
  return route(
    'products:bulkImport',
    () => apiFetch('POST', '/api/products/bulk-import', payload),
    null,
    true,
  )
}

// P3 (Part 387): the whole-catalog price adjustment -- runs server-side as
// set-based UPDATEs (POST /api/products/bulk-price-adjust). preview: true
// answers with { count } (rows that would actually change); the apply
// returns { success, changed }. Full products access required server-side;
// NO undo at this scope, which the caller's confirm states.
export function bulkPriceAdjustAllProducts(payload: {
  direction: 'increase' | 'decrease'
  amount: number
  fields: string[]
  skip_zero: boolean
  preview?: boolean
  client_request_id?: string
}): Promise<{ count?: number; success?: boolean; changed?: number; skipped?: number; replayed?: boolean; error?: string }> {
  const stamped = payload.preview ? payload : ensureClientRequestId(payload, 'price_adjust')
  const request = () => apiFetch('POST', '/api/products/bulk-price-adjust', { ...stamped, ...getDevicePayload() }) as Promise<{ count?: number; skipped?: number; success?: boolean; changed?: number; error?: string }>
  if (payload.preview) return request()
  return route('products:bulkPriceAdjustAll', request, null, true).then((result) => {
    cacheInvalidate('products')
    return result as { success?: boolean; changed?: number; error?: string }
  })
}
