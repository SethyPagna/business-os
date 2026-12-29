import { executeStockTransaction } from './stockTransaction'
import { assertProductStatusInput, assertProductsActive, assertProductsHaveNoStock, productStockGuardStatement, productStockGuardError } from './productStockGuard'
// Step (2)'s other half: once a reviewer approves a pending_actions row
// (routes/reviewQueue.ts's POST /:id/approve), the underlying write it
// represents has to actually happen -- this file is where that replay
// lives, kept separate from routes/reviewQueue.ts itself so the queue
// route doesn't need to know any section's real write logic, matching
// lib/pendingActions.ts's own "generic queue, no entity-specific
// knowledge" scope note.
//
// One small applier function per (section, action_type, entity_type)
// combination, registered below. Deliberately NOT one giant switch --
// each applier is a short, independent function next to a comment
// explaining what it mirrors, so adding the next section (products,
// inventory, branches, returns, contacts, library -- see
// permissions.ts's REVIEW_TIER_KEYS) is a small, additive block, not an
// edit to a growing conditional. A combination with no registered
// applier throws NoReviewApplierError -- routes/reviewQueue.ts turns
// that into a 501 and leaves the row `open` rather than marking it
// approved without the real change having happened.

import { getDb } from './db'
import { ordinaryBusinessMaintenanceGuard } from './businessMaintenanceGuard'
import { audit, buildAuditStatement, changedFields } from './audit'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersion, bumpVersions } from './cache'
import { createProductWithInitialStock, productCreateDestination, updateRow, syncProductImageGallery, readProductMoneyPlan, foldBarcodeInput, PRODUCT_MONEY_VERSION, PRODUCT_SKIP_KEYS, IMAGE_ONLY_METADATA_KEYS, ProductMoneyWriteError, queuedProductEditClashes, productClashSentence, replaceFirstMultiValue } from './productWrites'
import { foldCreateIntoExisting, foldCreateWithStockInWrite, type FoldDuplicate } from './createFold'
import type { RedirectTarget } from './branchRedirectWrite'
import { branchEditHistory, branchUpdateStatements, assertBranchExpectedState, BranchEditConflictError, isBranchEditGuardError, BranchApprovalReceiptError } from './branchWrites'
import { assertCanonicalBranchSetMutationAllowed, type BranchIdentitySnapshot } from './canonicalBranchIdentity'
import { assertUpdatedAtMatch, getExpectedUpdatedAt } from './conflictControl'
import { getActionTier, hasPermission, isAdminControlUser } from './permissions'
import { omitUnchangedProductImageFields, productImageFieldsChanged, productImageFieldsChangedResolved, resolveProductImageFields, productPicturesSinceSeen } from './productImagePermission'
import { parseProductRemovePendingPointer, parseProductRemovePlan, productRemoveApprovalStatements, productRemovePlanDigest,
  ProductRemoveError, type ProductRemoveOperationRow } from './productDelete'
import { findSameIdentityProduct, resolveProductIdentityEdit } from './productIdentity'
import { productDiscountWindowNeedsStored, productDiscountWindowRefusal } from './productDiscountGate'
import type { SessionUser } from './auth'
import { discountRequestStatus, pendingActionApprovalStatements, type PendingActionRow } from './pendingActions'
import { REASON_ADMIN_ONLY, keepsMarkedReasons, markHistory, readReasons, reasonsToSave } from './stockReason'
import type { Env } from '../index'

export class NoReviewApplierError extends Error {
  constructor(section: string, actionType: string, entityType: string) {
    super(`No review applier is registered yet for ${section}/${actionType}/${entityType} -- this row can't be approved until one is added to lib/reviewApply.ts.`)
    this.name = 'NoReviewApplierError'
  }
}

export interface ReviewerInfo {
  id: number | null
  name: string | null
  // The active branch the approver confirmed for a request addressed to a branch that has since been disabled
  // (X-Branch-Redirect on the approval).
  redirectTarget?: RedirectTarget
  // The product id the approver confirmed as the survivor of a queued rename that now matches an existing product
  // (approve body { confirm_merge_into }). Absent = not confirmed, and the approval is refused with the survivor named.
  confirmMergeInto?: number
  // The preview fingerprint the approver saw (preview.fingerprint). A confirmation with another fingerprint is stale.
  confirmFingerprint?: string
}

export type ReviewApplyOutcome = {
  pendingActionMarkedAtomically: boolean
  replayedBranchAction?: PendingActionRow
  // Set when the approval merged the edited product into another: names for the alert, ids for the response.
  mergedInto?: { survivorId: number; survivorName: string | null; mergedName: string | null }
  // Fields the request changed that the merge did not apply to the kept product (see applyApprovedIdentityMerge).
  restUnapplied?: string[]
}
// The approving request's waitUntil. Supplied by routes/reviewQueue.ts so a
// broadcast never holds the approval response; without one (tests, any
// non-request caller) the broadcast is awaited as before. broadcast() never
// rejects, so deferring it cannot hide an error the response would carry.
export type ReviewWaitUntil = (promise: Promise<unknown>) => void
type Applier = (env: Env, row: PendingActionRow, reviewer: ReviewerInfo, waitUntil?: ReviewWaitUntil, reviewerUser?: SessionUser) => Promise<void | ReviewApplyOutcome>

async function notify(env: Env, waitUntil: ReviewWaitUntil | undefined, channel: Parameters<typeof broadcast>[1], payload: unknown): Promise<void> {
  const sent = broadcast(env, channel, payload)
  if (waitUntil) waitUntil(sent)
  else await sent
}

// Which fee rows the cached sales snapshot reads: a delivery-type row or a row with a delivery contact (see lib/feeSalesImpact.ts for the proof).
// This block is a BYTE-IDENTICAL copy of lib/feeSalesImpact.ts, kept inline so the many tests that load this module with a hand-built require map need no new
// stub; test-fee-sales-impact-pure.cjs fails if the copies drift.
// feeSalesImpact:begin
export type FeeSnapshotShape = { fee_type?: unknown; delivery_contact_id?: unknown } | null | undefined

export function feeAffectsSalesSnapshot(fee: FeeSnapshotShape): boolean {
  if (!fee) return false
  if ((fee.fee_type ?? '') === 'delivery') return true
  return fee.delivery_contact_id != null && fee.delivery_contact_id !== ''
}

export function feeWriteNeedsSalesBump(before: FeeSnapshotShape, after: FeeSnapshotShape): boolean {
  return feeAffectsSalesSnapshot(before) || feeAffectsSalesSnapshot(after)
}
// feeSalesImpact:end

const appliers = new Map<string, Applier>()

function applierKey(section: string, actionType: string, entityType: string): string {
  return `${section}:${actionType}:${entityType}`
}

function registerApplier(section: string, actionType: string, entityType: string, fn: Applier): void {
  appliers.set(applierKey(section, actionType, entityType), fn)
}

export class ReviewRequesterPermissionError extends Error {
  readonly code = 'request_permission_revoked'
  constructor(message: string) {
    super(message)
    this.name = 'ReviewRequesterPermissionError'
  }
}

// Finding I (13 Oct 2026): approving a queued product EDIT that moves a row's identity must never mint a second
// active row with another product's identity (no index stops it). Since REVQ-A (owner 12-13 Oct: approving performs
// the merge) such an approval MERGES the row into the existing product (applyApprovedIdentityMerge) once the approver
// has named that product (approve body { confirm_merge_into }). Without that confirmation, or with another id, this
// error is the answer: nothing is written, the request stays open, and routes/reviewQueue.ts answers 409 with the
// survivor's id and name so the Review page can ask the approver to confirm.
//
// A queued CREATE that now matches an existing product no longer takes that
// refusal: it was only refused because the create-fold dropped the queued
// starting quantity. Since owner ruling 16 (13 Oct 2026) the fold records that
// quantity as a normal stock-in, so approval runs the fold (applyApprovedCreateFold).
export class ReviewIdentityConflictError extends Error {
  readonly code = 'review_identity_conflict'
  readonly existingProductId: number
  readonly existingProductName: string | null
  constructor(existingProductId: number, existingProductName: string | null = null) {
    super('This request now matches an existing product. Approving it merges this product into that one: confirm the product to merge into and approve again. Nothing was applied.')
    this.name = 'ReviewIdentityConflictError'
    this.existingProductId = existingProductId
    this.existingProductName = existingProductName
  }
}

export async function recoverApprovedBranchAction(env: Env, expected: PendingActionRow, reviewerId: number | null): Promise<PendingActionRow | null> {
  if (expected.section !== 'branches' || expected.action_type !== 'update' || expected.entity_type !== 'branch'
    || !Number.isSafeInteger(expected.id) || expected.id <= 0 || !Number.isSafeInteger(reviewerId) || Number(reviewerId) <= 0) return null
  const db = getDb(env)
  try {
    const receipt = await db.prepare('SELECT * FROM pending_actions WHERE id=@id').get<PendingActionRow>({ id: expected.id })
    const keys = ['id', 'section', 'action_type', 'entity_type', 'entity_id', 'requested_by', 'payload_json', 'summary', 'expected_entity_state_json'] as const
    if (!receipt || receipt.status !== 'approved' || receipt.reviewed_by !== reviewerId
      || typeof receipt.reviewed_at !== 'string' || !receipt.reviewed_at.trim()
      || keys.some(key => receipt[key] !== expected[key])) return null
    try {
      const baseline = JSON.parse(receipt.expected_entity_state_json || 'null')
      if (!baseline || baseline.entity_id !== receipt.entity_id) return null
      assertBranchExpectedState(baseline.state, receipt.expected_entity_state_json)
    } catch { return null }
    const reviewer = await db.prepare(`SELECT u.id,u.username,u.permissions,u.is_active,
      r.code AS role_code,r.permissions AS role_permissions
      FROM users u LEFT JOIN roles r ON r.id=u.role_id
      WHERE u.id=@id AND u.is_active=1 AND u.deleted_at IS NULL`).get<SessionUser>({ id: reviewerId })
    if (!reviewer || !hasPermission(reviewer, 'review')) throw new BranchApprovalReceiptError('review_permission_revoked')
    const final = await db.prepare('SELECT * FROM pending_actions WHERE id=@id').get<PendingActionRow>({ id: expected.id })
    if (!final || Object.keys(receipt).some(key => final[key as keyof PendingActionRow] !== receipt[key as keyof PendingActionRow])) return null
    return final
  } catch (error) {
    if (error instanceof BranchApprovalReceiptError) throw error
    throw new BranchApprovalReceiptError()
  }
}

async function loadPendingRequester(env: Env, requestedBy: number | null): Promise<SessionUser | null> {
  if (requestedBy == null) return null
  const row = await getDb(env).prepare(`
    SELECT u.id, u.username, u.name, u.organization_id, u.role_id, u.permissions, u.is_active,
           r.code AS role_code, r.permissions AS role_permissions, r.name AS role_name
    FROM users u
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE u.id = @id AND u.is_active = 1 AND u.deleted_at IS NULL
  `).get<SessionUser>({ id: requestedBy })
  return row ?? null
}

async function assertPendingProductImagePermission(env: Env, row: PendingActionRow): Promise<void> {
  const requester = await loadPendingRequester(env, row.requested_by)
  if (!requester || getActionTier(requester, 'products', 'image') === 'none') {
    throw new ReviewRequesterPermissionError('The requester no longer has permission to change product images.')
  }
}

async function currentProductImages(env: Env, id: number): Promise<{ image_path: string | null; image_gallery: string[] } | null> {
  const db = getDb(env)
  const product = await db.prepare('SELECT image_path FROM products WHERE id = @id')
    .get<{ image_path: string | null }>({ id })
  if (!product) return null
  const gallery = await db.prepare(`
    SELECT image_path FROM product_images
    WHERE product_id = @id
    ORDER BY sort_order ASC, id ASC
  `).all<{ image_path: string }>({ id })
  return { image_path: product.image_path, image_gallery: gallery.map((entry) => entry.image_path) }
}

// --- fees / delete / fee -----------------------------------------------
// Mirrors routes/fees.ts's own DELETE /:id direct-write branch: the same
// version-predicated DELETE and the same before-image audit row. The actor on
// the audit row is the *reviewer* approving the change; the requester stays on
// the pending_actions row (requested_by/requested_by_name) and is named in the
// audit details too, with the request id, so the row is self-describing.
//
// The same field list as routes/fees.ts's FEE_AUDIT_COLUMNS (a route module
// cannot be imported from lib/); scripts/test-fees-k-parity-pure.cjs pins the
// two lists identical.
const FEE_DELETE_AUDIT_COLUMNS = [
  'fee_type', 'label', 'amount_usd', 'amount_khr', 'fee_date',
  'sale_id', 'branch_id', 'delivery_contact_id', 'notes',
] as const

// K3: the expense was edited after the delete was requested. Nothing is
// deleted and the request stays open for the reviewer to reject.
export class FeeReviewStaleError extends Error {
  readonly code = 'review_entity_changed'
  constructor() {
    super('This expense changed after the delete was requested. Nothing was deleted. Reject the request, or ask for it again.')
    this.name = 'FeeReviewStaleError'
  }
}

// K6: another reviewer decided (or the requester changed) the request while
// this approval was applying. Nothing is deleted.
export class ReviewDecisionConflictError extends Error {
  readonly code = 'review_already_decided'
  constructor() {
    super('Already reviewed or not found')
    this.name = 'ReviewDecisionConflictError'
  }
}

// The version the requester saw. Requests queued before the delete recorded
// one carry no expected state; they are judged against the version read at
// approval time, which still makes the before-image the record removed.
function reviewedFeeVersion(row: PendingActionRow): { known: boolean; updatedAt: string | null } {
  try {
    const state = JSON.parse(row.expected_entity_state_json || 'null') as Record<string, unknown> | null
    if (state && typeof state === 'object' && Object.prototype.hasOwnProperty.call(state, 'updated_at')) {
      return { known: true, updatedAt: state.updated_at == null ? null : String(state.updated_at) }
    }
  } catch { /* an unreadable baseline is treated as none */ }
  return { known: false, updatedAt: null }
}

registerApplier('fees', 'delete', 'fee', async (env, row, reviewer, waitUntil) => {
  const db = getDb(env)
  const id = row.entity_id
  if (id == null) throw new Error('Pending fee delete is missing its entity id')
  const existing = await db.prepare('SELECT * FROM fees WHERE id = @id').get<Record<string, unknown>>({ id })
  if (!existing) {
    // Already gone by some other path since this was queued (e.g. a
    // full-access user deleted it directly in the meantime) -- treat
    // approval as a safe no-op rather than an error, same "don't fail
    // an operation that's already effectively done" reasoning the rest
    // of this codebase uses for idempotent cleanup paths. The route marks
    // the request approved with its own WHERE status='open' guard.
    return
  }
  const reviewed = reviewedFeeVersion(row)
  const version = (existing.updated_at ?? null) as string | null
  if (reviewed.known && version !== reviewed.updatedAt) throw new FeeReviewStaleError()
  // K4 + K5c + K6: the effect (the delete, a guard that it removed exactly the
  // version read, the audit row with the before-image) and the decision (the
  // request marked approved, conditional on it still being open and exactly
  // as read) are ONE commit. A reject that lands first, a resubmission, or a
  // failure marking the request leaves neither half behind.
  try {
    await db.batch([
      { sql: 'DELETE FROM fees WHERE id = @id AND updated_at IS @version', params: { id, version } },
      { sql: `SELECT CASE WHEN changes() = 1 THEN 1 ELSE json_extract('fee_changed_since_read', '$') END AS fee_delete_guard`, params: {} },
      buildAuditStatement(reviewer.id, reviewer.name, 'delete', 'fee', id, {
        before: existing,
        after: null,
        pending_action_id: row.id,
        requested_by: row.requested_by,
        requested_by_name: row.requested_by_name,
      }, changedFields(existing, null, { keys: FEE_DELETE_AUDIT_COLUMNS })),
      { sql: `UPDATE pending_actions SET status = 'approved', reviewed_by = @reviewedBy, reviewed_by_name = @reviewedByName,
          reviewed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = @pendingId AND status = 'open' AND updated_at IS @pendingVersion`,
        params: { pendingId: row.id, pendingVersion: row.updated_at, reviewedBy: reviewer.id, reviewedByName: reviewer.name } },
      { sql: `SELECT CASE WHEN changes() = 1 THEN 1 ELSE json_extract('review_not_open', '$') END AS review_decision_guard`, params: {} },
    ])
  } catch (error) {
    const request = await db.prepare('SELECT status, updated_at FROM pending_actions WHERE id = @id').get<{ status: string; updated_at: string }>({ id: row.id })
    if (!request || request.status !== 'open' || request.updated_at !== row.updated_at) throw new ReviewDecisionConflictError()
    const current = await db.prepare('SELECT updated_at FROM fees WHERE id = @id').get<{ updated_at: string | null }>({ id })
    if (!current || (current.updated_at ?? null) !== version) throw new FeeReviewStaleError()
    throw error
  }
  // The delete is committed (and guarded to be exactly the version read). The cached sales snapshot (stats strip) reads delivery fee rows, so removing
  // one moves the sales version: awaited here, before the broadcast, so a peer that refetches on the push keys on the new version (as the direct DELETE does).
  if (feeAffectsSalesSnapshot(existing)) await bumpVersions(env, ['sales'])
  await notify(env, waitUntil, 'fees', { type: 'deleted', id })
  return { pendingActionMarkedAtomically: true }
})

// An approved create that matches an existing product: the direct route's fold, under the reviewer's authority. With
// a starting quantity the fold, the stock-in (lot, branch lot stock, branch_stock, product total, 'add' movement,
// catalog cost) and the request's own approved mark are ONE D1 batch, so a request decided meanwhile (or any failure)
// rolls all of it back and a retry cannot add the stock twice. Without one it is the cost/barcode fold, and the
// generic queue marks the request approved. Images on the queued create are not applied, as on the direct fold.
async function applyApprovedCreateFold(
  env: Env,
  row: PendingActionRow,
  reviewer: ReviewerInfo,
  twin: FoldDuplicate,
  name: string,
  body: Record<string, unknown>,
  waitUntil?: ReviewWaitUntil,
): Promise<ReviewApplyOutcome> {
  const destination = await productCreateDestination(env, body, reviewer.redirectTarget ?? null)
  if (destination.quantity > 0 && destination.branchId != null) {
    await foldCreateWithStockInWrite(env, twin, name, body, { ...destination, branchId: destination.branchId }, {
      approval: { row, reviewer: { reviewedBy: reviewer.id, reviewedByName: reviewer.name } },
      source: 'review_create_identity_fold',
      actor: { id: reviewer.id, name: reviewer.name },
      waitUntil,
    })
    return { pendingActionMarkedAtomically: true }
  }
  await foldCreateIntoExisting(env, { id: reviewer.id, username: reviewer.name }, twin, name, body,
    { id: row.requested_by, username: row.requested_by_name })
  return { pendingActionMarkedAtomically: false }
}

// --- products / create / product -----------------------------------
// The direct routes' date order check, for a request queued with reversed dates: refused, so it stays open.
async function assertDiscountWindowOrder(env: Env, id: number | null, body: Record<string, unknown>): Promise<void> {
  if (id != null && !productDiscountWindowNeedsStored(body)) return
  const stored = id == null ? null
    : await getDb(env).prepare('SELECT discount_starts_at, discount_ends_at FROM products WHERE id = @id').get<Record<string, unknown>>({ id })
  const reversed = productDiscountWindowRefusal(stored, body)
  if (reversed) throw new ReviewCodedRefusal(reversed.code, 409, reversed.error)
}

registerApplier('products', 'create', 'product', async (env, row, reviewer, waitUntil) => {
  const body = JSON.parse(row.payload_json || '{}') as Record<string, unknown>
  foldBarcodeInput(body) // a request queued before the barcode fold carries the typed digits
  assertProductStatusInput(body)
  delete body.is_active
  await assertDiscountWindowOrder(env, null, body)
  readProductMoneyPlan(body)
  await resolveProductImageFields(getDb(env), body)
  const name = String(body.name || '').trim()
  if (!name) throw new Error('Pending product create is missing a name')
  // Owner rulings 9 and 16 (13 Oct 2026): a create the direct route would fold into an existing product is folded
  // here too, with its starting quantity recorded as a normal stock-in.
  const createTwin = await findSameIdentityProduct(getDb(env), name, body.barcode, null, null)
  if (createTwin) return applyApprovedCreateFold(env, row, reviewer, createTwin, name, body, waitUntil)
  const changesImages = productImageFieldsChanged(body)
  if (changesImages) await assertPendingProductImagePermission(env, row)
  else omitUnchangedProductImageFields(body)
  const { id } = await createProductWithInitialStock(env, body, { name, is_active: 1 }, undefined,
    { row, reviewer: { reviewedBy: reviewer.id, reviewedByName: reviewer.name } }, reviewer.redirectTarget ?? null)
  await bumpVersion(env, 'products')
  await notify(env, waitUntil, 'products', { action: 'create', id })
  return { pendingActionMarkedAtomically: true }
})

// A refusal the approve route answers as-is (routes/reviewQueue.ts reviewCodedRefusal matches it by name and shape).
export class ReviewCodedRefusal extends Error {
  readonly code: string
  readonly status: 403 | 409 | 503
  readonly details?: Record<string, unknown>
  constructor(code: string, status: 403 | 409 | 503, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ReviewCodedRefusal'
    this.code = code
    this.status = status
    this.details = details
  }
}

// REVQ-A (owner 12-13 Oct 2026: review is queue-first, approving performs the merge with a full permissions audit).
// Approving a queued product edit that moves the row onto another active product's identity folds it into that
// product through the same merge the direct route runs (routes/products.ts foldDuplicateProductInto: lots, stock,
// sales, cost, undo snapshot, action history, merge audit row), under the APPROVER's authority:
//   - the approver names the survivor they saw (confirm_merge_into); an absent or different id is the old 409
//     review_identity_conflict, nothing written, the request stays open;
//   - the approver needs products:merge_duplicates Full (and products:image Full when the merge moves an image);
//     the requester must still hold a merge grant (checked again, as images are);
//   - the request's approved mark rides in the merge's own D1 batch, so a request decided meanwhile rolls the whole
//     merge back and a retry cannot merge twice;
//   - the audit/undo record carries the rename before/after, the request id and the requester.
// Other fields queued with the rename (prices, images, ...) are NOT applied to the survivor and are named in the
// audit record (not_applied_fields); the survivor keeps its own values, as the create-fold does.
async function applyApprovedIdentityMerge(
  env: Env,
  row: PendingActionRow,
  reviewer: ReviewerInfo,
  reviewerUser: SessionUser | undefined,
  twin: { id: number; name: string | null },
  nextName: string,
  nextBarcode: string | null,
  body: Record<string, unknown>,
  waitUntil?: ReviewWaitUntil,
): Promise<ReviewApplyOutcome> {
  const id = Number(row.entity_id)
  // The grant first: an approver who may not merge is refused outright, not asked to confirm a merge they cannot make.
  if (!reviewerUser || getActionTier(reviewerUser, 'products', 'merge_duplicates') !== 'full') {
    throw new ReviewCodedRefusal('review_merge_permission_required', 403,
      'Approving this request merges the product into an existing one. Only someone who can merge products can approve it.')
  }
  // Nothing is written until the approver has confirmed exactly what the preview showed: the kept product, the stock that
  // moves onto it, the price it ends with, the sessions whose Undo closes and the queued changes that are not applied.
  // The fingerprint covers the survivor's id, revision, price and stock and the same figures of the renamed product, so a
  // change to either since the preview is a new preview (review_merge_target_changed), not a silent merge.
  const preview = await identityMergePreview(env, id, twin, body)
  if (reviewer.confirmMergeInto === undefined) {
    throw new ReviewCodedRefusal('review_merge_confirm_required', 409, 'Approving this request merges two products. Review the merge and confirm to continue.', { preview })
  }
  if (reviewer.confirmMergeInto !== twin.id || reviewer.confirmFingerprint !== preview.fingerprint) {
    throw new ReviewCodedRefusal('review_merge_target_changed', 409, 'The merge changed since you reviewed it. Nothing was applied. Review it as it is now and confirm again.', { preview })
  }
  const requester = await loadPendingRequester(env, row.requested_by)
  if (!requester || getActionTier(requester, 'products', 'merge_duplicates') === 'none') {
    throw new ReviewRequesterPermissionError('The requester no longer has permission to merge products.')
  }
  const db = getDb(env)
  const dupRow = await db.prepare('SELECT id, name, barcode, updated_at, image_path, COALESCE(is_group, 0) AS is_group FROM products WHERE id = @id AND is_active = 1')
    .get<{ id: number; name: string | null; barcode: string | null; updated_at: string | null; image_path: string | null; is_group: number }>({ id })
  if (!dupRow) throw new ReviewDecisionConflictError()
  if (dupRow.is_group) {
    throw new ReviewCodedRefusal('review_merge_group_row', 409, 'Group rows cannot be merged. Reject this request and merge the variant products instead.')
  }
  const { productMergeChangesImages, foldDuplicateProductInto, mergeFoldRefusal } = await import('../routes/products')
  if (getActionTier(reviewerUser, 'products', 'image') !== 'full') {
    const keeper = await db.prepare('SELECT id, image_path FROM products WHERE id = @id').get<{ id: number; image_path: string | null }>({ id: twin.id })
    if (await productMergeChangesImages(db, [{ keeper: keeper ?? { id: twin.id, image_path: null }, discarded: dupRow }])) {
      throw new ReviewCodedRefusal('review_action_full_required', 403, 'Full products:image permission is required to approve this request.', { permission: 'products:image' })
    }
  }
  // What else the request changed on the renamed product. None of it is applied to the kept product (the merge keeps
  // its own values, as the create-fold does); it is named in the audit record and in the answer, so the approver can
  // edit the kept product. Only fields that differ from the stored row count: a whole-form save repeats the rest.
  const notApplied = preview.restUnapplied
  // The fold requires both rows to carry the same identity already, so the edited identity is written first -- after
  // every refusal above, never before one -- and put back if the merge writes nothing.
  await db.batch([productStockGuardStatement([id, twin.id], 'active'), {
    sql: 'UPDATE products SET name = @name, barcode = @barcode, updated_at = CURRENT_TIMESTAMP WHERE id = @id AND is_active = 1',
    params: { name: nextName, barcode: nextBarcode, id },
  }])
  const restoreIdentity = () => db.prepare(`UPDATE products SET name = @name, barcode = @barcode, updated_at = @updatedAt
    WHERE id = @id AND name = @nextName AND COALESCE(barcode, '') = COALESCE(@nextBarcode, '')`)
    .run({ name: dupRow.name, barcode: dupRow.barcode, updatedAt: dupRow.updated_at, id, nextName, nextBarcode })
  try {
    const branchRows = await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string }>({})
    await foldDuplicateProductInto(
      env, db, reviewerUser,
      { id: twin.id, name: twin.name },
      { id, name: dupRow.name, image_path: dupRow.image_path },
      new Map(branchRows.map(branch => [branch.id, branch.name])),
      'review approval identity fold', 'merge', { merged: {}, distinctCosts: {}, issues: [], editedFrom: { name: dupRow.name, barcode: dupRow.barcode } },
      {
        operationId: crypto.randomUUID(),
        costAuthorityVersion: 3,
        additionalStatements: pendingActionApprovalStatements(row, { reviewedBy: reviewer.id, reviewedByName: reviewer.name }),
        auditContext: {
          source: 'review_identity_fold',
          pending_action_id: row.id,
          requested_by: row.requested_by,
          requested_by_name: row.requested_by_name,
          approved_by: reviewer.id,
          rename: { before: { name: dupRow.name, barcode: dupRow.barcode }, after: { name: nextName, barcode: nextBarcode } },
          not_applied_fields: notApplied,
        },
      },
    )
  } catch (error) {
    const decided = /product_create_review_conflict/.test(String(error))
    const stateConflict = /merge_state_conflict|merge_identity_conflict/.test(String(error))
    const refusal = mergeFoldRefusal(error)
    if (decided || stateConflict || refusal) await restoreIdentity()
    if (decided) throw new ReviewDecisionConflictError()
    if (stateConflict) throw new ReviewCodedRefusal('merge_state_conflict', 409, 'One of these products changed while the approval was being applied. Refresh and try again.')
    if (refusal && !productStockGuardError(error)) {
      // A Free-plan statement budget cannot hold this merge in one step: the request is refused whole, not half done.
      const code = refusal.code === 'merge_case_exceeds_safe_limit' ? 'review_merge_plan_budget' : refusal.code
      throw new ReviewCodedRefusal(code, 409, refusal.error)
    }
    throw error
  }
  await bumpVersion(env, 'products')
  await notify(env, waitUntil, 'products', { action: 'update', id: twin.id })
  return { pendingActionMarkedAtomically: true, restUnapplied: notApplied, mergedInto: { survivorId: twin.id, survivorName: twin.name, mergedName: dupRow.name } }
}

// What the approver is asked to confirm. Read only; product names and quantities, nothing about a person.
// The queued fields the merge does not write to the kept product: not request metadata (device info, tokens: the key lists
// productWrites.ts already keeps), not internal markers, and only those that differ from the stored row (a whole-form save
// repeats the rest).
function restUnappliedFields(body: Record<string, unknown>, stored: Record<string, unknown>): string[] {
  return Object.keys(body).filter(key => !key.startsWith('_') && !['name', 'barcode', 'stock_quantity', PRODUCT_MONEY_VERSION, 'seen', 'restore', 'restore_prices', 'userId', 'userName'].includes(key)
    && !PRODUCT_SKIP_KEYS.has(key) && !IMAGE_ONLY_METADATA_KEYS.has(key)
    && (!(key in stored) || String(body[key] ?? '') !== String(stored[key] ?? '')))
}

async function identityMergePreview(env: Env, sourceId: number, twin: { id: number; name: string | null }, body: Record<string, unknown>): Promise<{
  survivorId: number; survivorName: string | null; stockMoved: number; priceAfter: number; sessionsClosing: number; restUnapplied: string[]; fingerprint: string
}> {
  const db = getDb(env)
  const rows = await db.prepare('SELECT * FROM products WHERE id IN (@a, @b)').all<Record<string, unknown>>({ a: sourceId, b: twin.id })
  const rowOf = (productId: number) => rows.find(row => Number(row.id) === productId) ?? {}
  const priceOf = (productId: number) => Number(rowOf(productId).selling_price_usd) || 0
  const stock = async (productId: number) => Number((await db.prepare('SELECT COALESCE(SUM(quantity), 0) AS n FROM branch_stock WHERE product_id = @id').get<{ n: number }>({ id: productId }))?.n) || 0
  const moved = await stock(sourceId)
  const kept = await stock(twin.id)
  const { readOpenStockSessions } = await import('./undoAppliers')
  const sessions = await readOpenStockSessions(db, [sourceId, twin.id])
  const priceAfter = Math.max(priceOf(sourceId), priceOf(twin.id))
  return {
    survivorId: twin.id,
    survivorName: twin.name,
    stockMoved: moved,
    // The standing merge rule: the highest selling price of the merged products stays.
    priceAfter,
    sessionsClosing: sessions.length,
    restUnapplied: restUnappliedFields(body, rowOf(sourceId)),
    fingerprint: [sourceId, rowOf(sourceId).updated_at ?? '', moved, priceOf(sourceId), twin.id, rowOf(twin.id).updated_at ?? '', kept, priceOf(twin.id), sessions.length].join('|'),
  }
}

// --- products / update / product -----------------------------------
// Mirrors routes/products.ts's own PUT /:id direct-write branch. A 404
// (product deleted by some other path since this was queued) is treated
// as a safe no-op, same reasoning as the fees applier above.
registerApplier('products', 'update', 'product', async (env, row, reviewer, waitUntil, reviewerUser) => {
  const id = row.entity_id
  if (id == null) throw new Error('Pending product update is missing its entity id')
  const body = JSON.parse(row.payload_json || '{}') as Record<string, unknown>
  foldBarcodeInput(body)
  assertProductStatusInput(body)
  delete body.is_active
  await assertProductsActive(getDb(env), [Number(id)])
  await assertDiscountWindowOrder(env, Number(id), body)
  readProductMoneyPlan(body)
  // Finding I: an edit that moves this row onto ANOTHER active product's
  // identity is the fold the direct route runs; refused here. The route's own
  // trigger: only when the identity actually moves (a whole-form save of an
  // unchanged name and barcode never looks).
  if (body.name !== undefined || body.barcode !== undefined) {
    const current = await getDb(env).prepare('SELECT name, barcode FROM products WHERE id = @id')
      .get<{ name: string | null; barcode: string | null }>({ id })
    const { nextName, nextBarcode, changesIdentity } = resolveProductIdentityEdit(current, body)
    const identityTwin = changesIdentity ? await findSameIdentityProduct(getDb(env), nextName, nextBarcode, Number(id), current ?? null) : null
    if (identityTwin) return applyApprovedIdentityMerge(env, row, reviewer, reviewerUser, identityTwin, nextName, nextBarcode == null ? null : String(nextBarcode), body, waitUntil)
  }
  const submittedImageFields = Object.prototype.hasOwnProperty.call(body, 'image_path')
    || Object.prototype.hasOwnProperty.call(body, 'image_gallery')
  if (submittedImageFields) {
    const current = await currentProductImages(env, id)
    if (!current) return
    let changesImages = await productImageFieldsChangedResolved(getDb(env), body, current)
    if (changesImages) {
      const since = await productPicturesSinceSeen(getDb(env), body, body.seen && typeof body.seen === 'object' ? body.seen as Record<string, unknown> : null, current)
      if (since === 'clash') throw new ProductMoneyWriteError('product_money_state_conflict', 'Changed since this edit was requested: the pictures. Reject it and submit a new edit.')
      changesImages = since === 'own'
    }
    if (changesImages) {
      await assertPendingProductImagePermission(env, row)
      await resolveProductImageFields(getDb(env), body)
    } else {
      omitUnchangedProductImageFields(body)
    }
  }
  // The queued body carries the first category or brand only: the stored list follows it, as on a direct save.
  for (const [one, many] of [['category', 'categories'], ['brand', 'brands']] as const) {
    if (!(one in body) || many in body) continue
    const stored = await getDb(env).prepare('SELECT category, categories, brand, brands FROM products WHERE id = @id')
      .get<Record<'category' | 'categories' | 'brand' | 'brands', string | null>>({ id })
    const list = stored ? replaceFirstMultiValue(body[one], stored[one], stored[many]) : undefined
    if (list !== undefined) body[many] = list
  }
  // Legacy queued values keep their original interpretation; cost evidence commits with the edit.
  const costActor = row.requested_by != null || row.requested_by_name != null
    ? { id: row.requested_by, name: row.requested_by_name }
    : { id: reviewer.id, name: reviewer.name }
  const plannedMoney = readProductMoneyPlan(body)
  const writesCost = { usd: Object.prototype.hasOwnProperty.call(body, 'cost_price_usd'), khr: Object.prototype.hasOwnProperty.call(body, 'cost_price_khr') }
  const legacyCostBefore = !plannedMoney && (writesCost.usd || writesCost.khr)
    ? await getDb(env).prepare('SELECT cost_price_usd, cost_price_khr, updated_at FROM products WHERE id = @id')
      .get<{ cost_price_usd: number | null; cost_price_khr: number | null; updated_at: string | null }>({ id })
    : null
  // Say which field somebody else changed since the request was made (updateRow's own guard stays the atomic backstop).
  const { clashes, stored } = await queuedProductEditClashes(env, Number(id), body)
  if (body.seen && typeof body.seen === 'object') body.guard = stored
  else delete body.guard
  if (clashes.length) throw new ProductMoneyWriteError('product_money_state_conflict', `Changed since this edit was requested: ${productClashSentence(clashes)}. Reject it and submit a new edit.`)
  const changes = await updateRow(env, 'products', id, body, plannedMoney ? costActor : undefined,
    legacyCostBefore ? { before: legacyCostBefore, actor: costActor } : undefined)
  const appliedGroupRename = readProductMoneyPlan(body)?.group_rename
  if (appliedGroupRename) await audit(env, reviewer.id, reviewer.name, 'rename', 'product_group', id,
    { from: appliedGroupRename.from, to: appliedGroupRename.to, rows: appliedGroupRename.members.length })
  if (!changes && !('image_gallery' in body)) return
  if (!changes) {
    const existing = await getDb(env).prepare('SELECT id FROM products WHERE id = @id').get<{ id: number }>({ id })
    if (!existing) return
  }
  if ('image_gallery' in body) {
    await syncProductImageGallery(env, id, body.image_gallery)
  }
  await audit(env, reviewer.id, reviewer.name, 'update', 'product', id, null)
  await bumpVersion(env, 'products')
  await notify(env, waitUntil, 'products', { action: 'update', id })
})

// --- products / conflict_mark / product ----------------------------
// A review-tier "Confirm $0 cost" / "no barcode" decision (routes/products.ts POST /data-gaps/marks, owner ruling 27 Oct 2026).
// Approval writes the mark exactly as the Full tier does (lib/productDataGaps.ts setProductConflictMark: guard, mark, undo record,
// audit row), as the REVIEWER, naming the requester in the audit details. A confirmation stands on the value it was made on, so the
// write is refused (409, request stays open) unless the product still holds the cost / barcode the requester saw.
function conflictMarkRefusal(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'ReviewCodedRefusal', code, status: 409 as const })
}
registerApplier('products', 'conflict_mark', 'product', async (env, row, reviewer, waitUntil) => {
  // Imported where used, like lib/undoAppliers.ts does for the same module: the many harnesses that load this file by name never reach this applier.
  const { parseProductConflictMarkInput, parseConfirmedValue, setProductConflictMark, ProductConflictMarkError } = await import('./productDataGaps')
  const { canEditAcquisitionCosts, canViewAcquisitionCosts } = await import('./acquisitionCostAccess')
  let payload: Record<string, unknown>
  try { payload = JSON.parse(row.payload_json || '{}') as Record<string, unknown> } catch { payload = {} }
  let input
  try { input = parseProductConflictMarkInput(payload) } catch (error) {
    throw conflictMarkRefusal('review_payload_unreadable', error instanceof Error ? error.message : 'This request cannot be read.')
  }
  if (row.entity_id != null && Number(row.entity_id) !== input.product_id) throw conflictMarkRefusal('review_payload_unreadable', 'This request names a different product than it was filed against.')
  const requester = await loadPendingRequester(env, row.requested_by)
  if (!requester || getActionTier(requester, 'products', 'edit') === 'none'
    || (input.mark === 'zero_cost_confirmed' && !(canViewAcquisitionCosts(requester) && canEditAcquisitionCosts(requester)))) {
    throw new ReviewRequesterPermissionError('The requester no longer has permission to make this decision.')
  }
  // A confirmation with no recorded value cannot be checked, so it is refused rather than applied blind.
  const expected = input.set ? parseConfirmedValue(input.mark, payload.expected) : undefined
  if (input.set && !expected) throw conflictMarkRefusal('review_payload_unreadable', 'This request has no recorded value to check, so it was not applied. Reject it and ask again.')
  let result
  try {
    result = await setProductConflictMark(getDb(env), { id: reviewer.id, name: reviewer.name }, input,
      { expected: expected ?? undefined, via: 'review', requestedBy: { id: row.requested_by, name: row.requested_by_name } })
  } catch (error) {
    if (error instanceof ProductConflictMarkError) throw conflictMarkRefusal(error.code, error.message)
    throw error
  }
  if (!result.changed) return
  await bumpVersion(env, 'products')
  await notify(env, waitUntil, 'products', { action: 'update', id: input.product_id })
})

// --- products / delete / product -----------------------------------
// Mirrors routes/products.ts's own DELETE /:id (soft delete, same as
// every other product deactivation path in this app, including the
// per-branch inventory_movements rows and the reason carried through).
// The direct route already validated `reason` as required before this
// was ever queued, so it's just carried through here, not re-validated.
registerApplier('products', 'delete', 'product', async (env, row, reviewer, waitUntil) => {
  const id = row.entity_id
  if (id == null) throw new Error('Pending product delete is missing its entity id')
  const body = JSON.parse(row.payload_json || '{}') as Record<string, unknown>
  const reason = body.reason ?? null
  const existing = await getDb(env).prepare('SELECT name FROM products WHERE id = @id').get<{ name?: string }>({ id })
  const db = getDb(env)
  await assertProductsHaveNoStock(db, [Number(id)])
  const results = await executeStockTransaction(db, [productStockGuardStatement([Number(id)]), {
    sql: 'UPDATE products SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = @id', params: { id },
  }], 'retry')
  if (!results[1]?.meta?.changes) return
  await audit(env, reviewer.id, reviewer.name, 'delete', 'product', id, { name: existing?.name ?? null, reason })
  await bumpVersion(env, 'products')
  await notify(env, waitUntil, 'products', { action: 'delete', id })
})

// --- inventory / update / inventory_reason -------------------------
// Mirrors routes/inventory.ts's own PUT /reasons direct-write branch.
// The only inventory write wired into the queue so far (Part 152) --
// see that route's own comment for why adjust/transfer/move-row are
// deliberately NOT wired yet (live-state dependencies at apply time
// that this simple settings-row overwrite doesn't have).
registerApplier('inventory', 'update', 'inventory_reason', async (env, row, reviewer, waitUntil, reviewerUser) => {
  const payload = JSON.parse(row.payload_json || '{}') as { items?: unknown }
  // The person who asked is no administrator: the marks in force stay (lib/stockReason.ts), and a list without a marked reason is approved by an administrator only.
  const saved = await readReasons(getDb(env))
  const items = reasonsToSave(payload.items, saved, false)
  if (!(reviewerUser && isAdminControlUser(reviewerUser)) && !keepsMarkedReasons(saved, items)) throw new ReviewCodedRefusal(REASON_ADMIN_ONLY.code, 403, REASON_ADMIN_ONLY.error)
  await getDb(env).prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES ('inventory_saved_reasons', @value, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run({ value: JSON.stringify(items) })
  await audit(env, reviewer.id, reviewer.name, 'update', 'inventory_reason', null, { count: items.length, ...markHistory(saved, items) })
  await notify(env, waitUntil, 'inventory', { action: 'reasons_update' })
})

// --- pos / discount / sale ----------------------------------------
// Nothing to write: the yes is the answered row itself, and the sale looks it up (lib/discountApproval.ts).
registerApplier('pos', 'discount', 'sale', async (_env, row) => {
  if (discountRequestStatus(row) !== 'open') throw new ReviewCodedRefusal('discount_request_ended', 409, 'This request has ended. The cashier can ask again.')
})

// Historical create requests must not bypass the fixed two-branch contract
// when a reviewer approves them after this rule is deployed.
registerApplier('branches', 'create', 'branch', async (env, row, reviewer) => {
  void env
  void row
  void reviewer
  assertCanonicalBranchSetMutationAllowed()
})

// --- branches / update / branch -----------------------------------
// Mirrors routes/branches.ts's metadata-only PUT. The current identity is
// read immediately before the shared atomic guard/write batch.
registerApplier('branches', 'update', 'branch', async (env, row, reviewer, waitUntil) => {
  const id = row.entity_id
  if (id == null) throw new Error('Pending branch update is missing its entity id')
  const body = JSON.parse(row.payload_json || '{}') as Record<string, unknown>
  const db = getDb(env)
  const requester = await db.prepare(`SELECT u.id, u.username, u.role_id, u.permissions, u.is_active,
    r.id AS guard_role_id, r.code AS role_code, r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id=u.role_id
    WHERE u.id=@id AND u.is_active=1 AND u.deleted_at IS NULL`)
    .get<SessionUser & { guard_role_id: number | null }>({ id: row.requested_by })
  if (!requester || getActionTier(requester, 'branches', 'edit') === 'none') {
    throw new ReviewRequesterPermissionError('The requester no longer has permission to edit branches.')
  }
  const current = await db.prepare('SELECT * FROM branches WHERE id = @id')
    .get<BranchIdentitySnapshot & { updated_at: string }>({ id })
  if (!current) throw new BranchEditConflictError()
  assertBranchExpectedState(current, row.expected_entity_state_json)
  assertUpdatedAtMatch('branch', current, getExpectedUpdatedAt(body))
  const directory = Number(current.is_active) === 0
    ? await db.prepare('SELECT * FROM branches ORDER BY id').all<BranchIdentitySnapshot>()
    : []
  try {
    await db.batchOnce([
      { sql: `INSERT INTO branches(name) SELECT NULL WHERE NOT EXISTS (
        SELECT 1 FROM pending_actions WHERE id=@pending_id AND status='open' AND section='branches'
          AND action_type='update' AND entity_type='branch' AND entity_id IS @entity_id
          AND requested_by IS @requester_id AND payload_json IS @payload AND summary IS @summary
          AND expected_entity_state_json IS @baseline)`,
        params: { pending_id: row.id, entity_id: row.entity_id, requester_id: row.requested_by, payload: row.payload_json, summary: row.summary, baseline: row.expected_entity_state_json } },
      { sql: `INSERT INTO branches(name) SELECT NULL WHERE NOT EXISTS (
        SELECT 1 FROM users u LEFT JOIN roles r ON r.id=u.role_id
        WHERE u.id=@requester_id AND u.username IS @username AND u.is_active=1 AND u.deleted_at IS NULL
          AND u.role_id IS @role_id AND u.permissions IS @permissions AND r.id IS @joined_role_id
          AND r.code IS @role_code AND r.permissions IS @role_permissions)`,
        params: { requester_id: requester.id, username: requester.username, role_id: requester.role_id,
          permissions: requester.permissions, joined_role_id: requester.guard_role_id, role_code: requester.role_code, role_permissions: requester.role_permissions } },
      ...branchUpdateStatements(id, body, current, directory),
        buildAuditStatement(reviewer.id, reviewer.name, 'update', 'branch', id, { name: current.name }, branchEditHistory(current, body)),
      { sql: `UPDATE pending_actions SET status='approved', reviewed_by=@reviewer_id, reviewed_by_name=@reviewer_name,
        reviewed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=@pending_id AND status='open'`,
        params: { pending_id: row.id, reviewer_id: reviewer.id, reviewer_name: reviewer.name } },
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    const receipt = await recoverApprovedBranchAction(env, row, reviewer.id)
    if (receipt) return { pendingActionMarkedAtomically: true, replayedBranchAction: receipt }
    if (isBranchEditGuardError(error)) throw new BranchEditConflictError()
    throw error
  }
  await notify(env, waitUntil, 'branches', { action: 'update', id })
  return { pendingActionMarkedAtomically: true }
})

// --- branches / delete / branch -----------------------------------
// Historical delete requests are refused at approval time as well.
registerApplier('branches', 'delete', 'branch', async (env, row, reviewer) => {
  void env
  void row
  void reviewer
  assertCanonicalBranchSetMutationAllowed()
})

export function productRemovePendingPointer(row: Pick<PendingActionRow, 'payload_json'>): { operation_id: string; plan_digest: string } | null {
  try { return parseProductRemovePendingPointer(JSON.parse(row.payload_json || 'null')) }
  catch { return null }
}

async function applyApprovedProductRemove(
  env: Env,
  row: PendingActionRow,
  reviewer: ReviewerInfo,
  reviewerUser: SessionUser | undefined,
  waitUntil?: ReviewWaitUntil,
): Promise<ReviewApplyOutcome> {
  const pointer = productRemovePendingPointer(row)
  if (!pointer) throw new Error('Invalid product removal approval pointer.')
  // This guard deliberately precedes the operation/idempotency lookup.
  if (!reviewerUser || getActionTier(reviewerUser, 'products', 'delete') !== 'full') {
    throw new ReviewRequesterPermissionError('The reviewer does not have full permission to remove products.')
  }
  const requester = await loadPendingRequester(env, row.requested_by)
  if (!requester || getActionTier(requester, 'products', 'delete') === 'none') {
    throw new ReviewRequesterPermissionError('The requester no longer has permission to remove products.')
  }
  const db = getDb(env)
  const operation = await db.prepare(`SELECT * FROM product_remove_operations
    WHERE operation_id=@operation AND pending_action_id=@pending`).get<ProductRemoveOperationRow>({ operation: pointer.operation_id, pending: row.id })
  if (!operation || operation.plan_digest !== pointer.plan_digest || operation.product_id !== row.entity_id
    || operation.requester_id !== row.requested_by || operation.status !== 'approval_pending') {
    throw new ProductRemoveError('review_state_conflict', 'The saved product removal approval no longer matches its receipt.')
  }
  let plan
  try { plan = parseProductRemovePlan(JSON.parse(operation.plan_json || 'null')) }
  catch { throw new ProductRemoveError('review_state_conflict', 'The saved product removal plan is invalid.') }
  if (plan.product_id !== operation.product_id || plan.reason !== operation.reason
    || plan.state_digest !== operation.state_digest || await productRemovePlanDigest(plan) !== operation.plan_digest) {
    throw new ProductRemoveError('review_state_conflict', 'The saved product removal plan no longer matches its receipt.')
  }
  const transitionStamp = new Date().toISOString()
  try {
    await executeStockTransaction(db, productRemoveApprovalStatements({ operation, plan, pendingActionId: row.id,
      reviewer: reviewerUser, transitionStamp }), 'retry')
  } catch (error) {
    const stockError = productStockGuardError(error)
    if (stockError) throw stockError
    if (/malformed JSON|product_remove_.*guard|constraint/i.test(String(error))) {
      throw new ProductRemoveError('review_state_conflict', 'The product changed after review. Nothing was approved or removed.')
    }
    throw error
  }
  await bumpVersion(env, 'products')
  await notify(env, waitUntil, 'products', { action: 'delete', id: plan.product_id })
  await notify(env, waitUntil, 'inventory', { action: 'update' })
  void reviewer
  return { pendingActionMarkedAtomically: true }
}

export async function applyApprovedPendingAction(
  env: Env,
  row: PendingActionRow,
  reviewer: ReviewerInfo,
  reviewerUser?: SessionUser,
  waitUntil?: ReviewWaitUntil,
): Promise<ReviewApplyOutcome> {
  if (productRemovePendingPointer(row)) return applyApprovedProductRemove(env, row, reviewer, reviewerUser, waitUntil)
  const fn = appliers.get(applierKey(row.section, row.action_type, row.entity_type))
  if (!fn) throw new NoReviewApplierError(row.section, row.action_type, row.entity_type)
  const outcome = await fn(env, row, reviewer, waitUntil, reviewerUser)
  return outcome ?? { pendingActionMarkedAtomically: false }
}
