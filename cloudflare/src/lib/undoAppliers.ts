import { productStockGuardError } from './productStockGuard'
import { executeStockTransaction } from './stockTransaction'
import type { ProductNotes } from './removedProducts'
import type { LossKind } from './removalLosses'
import type { Env } from '../index'
import type { SessionUser } from './auth'
// Type-only on purpose: dozens of test loaders stub this module's relative
// imports one by one, so a new runtime import would break them.
import type { ResolveChoiceValues } from './productResolveChoices'
import { getDb } from './db'
import { CATALOG_COST_DERIVE_SQL, HALF_UP_4DP, catalogCostRecomputeIfChangedStatement, isCostRoundingOf, roundStoredCost } from './catalogCostRecompute'
import { mergeCostUndoStatements, parseMergeCostOutcome, type MergeCostOutcome } from './productCostReview'
import { audit } from './audit'
import { hasRecordedSaleMoneyPrecision } from './saleMoneyPrecision'
import { broadcast, type BroadcastChannel } from '../durable-objects/broadcastHub'
import {
  BRANCH_REPLAY_ROW_SQL,
  otherCanonicalBranchSql,
  branchReplayDropsDefault,
  branchReplayStateGuardStatement,
  branchUpdateStatements,
  completeBranchReplayFields,
  staleBranchReplayFields,
  type BranchReplayRow,
  type BranchWriteFields,
} from './branchWrites'
import { getActionTier, getMergedPermissions, getPermissionTier, isAdminControlUser, type PermissionTier } from './permissions'
import {
  buildAllocationStatements,
  buildOperationAllocationStatements,
  planSaleLineAddition,
  planUnlottedSaleLineGuards,
  planSaleLineRemoval,
  plannedLineFromRecord,
  saleLineKhrSnapshotStatement,
  saleMoneyUpdateStatement,
  statusBeforeReplay,
  type SaleAddItemsReversal,
} from './saleLineAddition'
// S4-30: an undo/redo of an addition appends a compensating entry to the sale's
// amendment ledger, so there is ONE audit trail and the Undo button writes into
// it rather than around it. Never a rewrite -- migration 0115's triggers refuse
// that outright.
import { amendmentEntryStatement } from './saleAmendments'
import { replaySaleBulkStatus } from './saleBulkStatus'
import { BULK_CUSTOMER_UPDATE_KIND, BULK_UPDATE_KIND, MULTI_CUSTOMER_UPDATE_KIND, SINGLE_CUSTOMER_UPDATE_KIND, SINGLE_DELIVERY_UPDATE_KIND, UNDO_SALE_WINDOW_CLOSED_CODE, closedSaleEditWindow, replaySaleBulkUpdate } from './saleBulkUpdate'
import { RETURN_BULK_ACTION_KIND, replayReturnBulkAction, type ReturnBulkQueryBudget } from './returnBulkAction'
import { SALE_SETTLEMENT_ACTION_KIND, replaySaleSettlementAction, saleMutationGuard, samePrecisionCompatibleState } from './saleSettlementAction'
import { STOCK_SESSION_KIND, replayStockSession, type StockSessionQueryBudget } from './stockSession'
import { actorSnapshot } from './actorSnapshot'
import { CUSTOMER_GENDER_RESTORATION_KIND, replayCustomerGenderRestoration } from './customerGenderRestoration'
import { RETURN_LEGACY_CONVERT_KIND, replayLegacyReturnConversion } from './returnLegacyConvert'
import {
  parseProductMergeClusterPlan,
  resolveProductMergeClusterPlanEconomics,
  type ProductMergeEconomics,
  MERGE_REMOVE_STOCK_CODE,
  MERGE_REMOVE_STOCK_MESSAGE,
} from './productMerge'
import { PRODUCT_REMOVE_ACTION_KIND, parseProductRemoveSnapshot, productRemovePlanDigest, productRemoveReplayStatements,
  type ProductRemoveOperationRow } from './productDelete'

export const SALE_ADD_ITEMS_ACTION_KIND = 'sale.add_items'
import { resolveProductMergeLineage } from './productMergeLineage'
import { chunkRowsByJsonBytes, unpackAddItemsReversal, validateCapturedSaleBasket } from './saleItemPricing'

// Server-side undo/redo appliers (K1). The action_history store has always
// held an undo_payload / redo_payload per recorded action, but historically
// the CLIENT replayed them from a live in-memory closure -- so reversibility
// died on page reload (utils/actionHistory.ts's own comment explains why a
// generic closure cannot be serialized). This registry lets the WORKER replay
// a payload instead, whenever the payload names an applier registered here, so
// an admin/user can undo or redo an action that outlives their browser tab.
//
// The contract is intentionally additive: only a payload carrying a known
// `applier` string is executed server-side; anything else falls through to the
// pre-existing status-flip-and-return-payload behavior, so every action that
// does not opt in is untouched. Each applier replays a payload through the SAME
// write path the live route uses (see branchUpdateStatements) rather than a
// second copy of the SQL, and composes its own audit + broadcast -- an undo is
// an already-authorized direct action on an existing row, so it deliberately
// does not re-enter the review queue.
//
// Scope of this first slice: branch field edits (`branch.update`). Create/
// delete reversal (which has to reconcile a changing row id across the undo/
// redo cycle) and the other action_history scopes are the roadmap in
// progress.md's K1 -- each is added here as its consumer starts emitting a
// declarative payload.

export interface UndoApplierContext {
  env: Env
  user: SessionUser | null
  direction: 'undo' | 'redo'
  historyId?: number
  /** Who made the history record that is replayed (null: nobody is named on it). */
  recordedBy?: number | null
  generation?: unknown
  stockSessionQueryBudget?: StockSessionQueryBudget
  returnBulkQueryBudget?: ReturnBulkQueryBudget
  /**
   * W3 Slice A round 2. A caller that hands this in (routes/actionHistory.ts) owns the ORDER: the applier only RECORDS the cache namespaces it
   * moved and the broadcasts it would send, and the route awaits ONE bumpVersions for all of them before it answers and only then announces,
   * so no peer is told of a change while the old cache version is still current. Without it (a unit test calling run() directly) the applier
   * acts at once, as before.
   */
  effects?: UndoApplierEffects
}

export interface UndoApplierEffects {
  namespaces: string[]
  broadcasts: Array<{ channel: BroadcastChannel; payload: Record<string, unknown> }>
  /** Removed products this step brought back, removed again or left on sale, by name (lib/removedProducts.ts): the route adds them to its answer. */
  products?: ProductNotes
  /** Products a replay left as they are because they were changed meanwhile, by name: the route adds them to its answer. */
  kept?: string[]
}

/** Send a peer broadcast now, or record it for the route to send after its bump. */
async function announceChange(ctx: UndoApplierContext, channel: BroadcastChannel, payload: Record<string, unknown>): Promise<void> {
  if (ctx.effects) { ctx.effects.broadcasts.push({ channel, payload }); return }
  await broadcast(ctx.env, channel, payload)
}

/** Goods that brought a removed product back, or removed it again: named in the answer, and the kept product lists go. */
async function noteProducts(ctx: UndoApplierContext, products: ProductNotes): Promise<void> {
  if (ctx.effects) ctx.effects.products = products
  const { productListVersions } = await import('./removedProducts')
  const versions = productListVersions(products)
  if (versions.length) await bumpChange(ctx, versions)
}

/** Advance cache versions now (swallowed, as the old inline bump was), or record the namespaces for the route's single bump. */
async function bumpChange(ctx: UndoApplierContext, namespaces: string[]): Promise<void> {
  if (ctx.effects) { for (const namespace of namespaces) if (!ctx.effects.namespaces.includes(namespace)) ctx.effects.namespaces.push(namespace); return }
  const { bumpVersions } = await import('./cache')
  await bumpVersions(ctx.env, namespaces).catch(() => {})
}

export interface UndoApplierOutcome {
  complete: boolean
  continuation_required: boolean
  processed_children: number
  pending_children: number
  generation: number
}

export type UndoApplier = (payload: Record<string, unknown>, ctx: UndoApplierContext) => Promise<void | UndoApplierOutcome>

// A replay refused to protect newer data answers 409 with one of these stable
// machine codes, so the client can restate it in the operator's language
// (frontend/src/api/actionHistoryTransport.ts). The English message stays for
// action_history.last_error and API callers.
export const UNDO_RECORD_CHANGED_CODE = 'undo_record_changed'
export const UNDO_GROUP_REDO_COMMITTED_CODE = 'merge_group_redo_committed'
export const UNDO_NO_DEFAULT_BRANCH_CODE = 'undo_no_default_branch'
// A merge closed this stock-in session's Undo for good (see
// closeStockSessionsStatements); the row reads "Undo closed: products were merged".
export const UNDO_CLOSED_BY_MERGE_CODE = 'undo_closed_products_merged'
export const UNDO_CLOSED_BY_MERGE_MESSAGE = 'Undo closed: products were merged.'
// A redo of a merge found stock had moved on a product while its write batch was
// being saved; nothing was written. Same code the merge routes answer with.
export const UNDO_MERGE_CONFLICT_RETRY_CODE = 'merge_conflict_retry'
// FX-exc1 item 1: the other refusals carry a code too.
// The history entry no longer matches the server (a stale generation, pointer
// or receipt): refresh history and try again.
export const UNDO_HISTORY_STALE_CODE = 'undo_history_stale'
/** A save added rows to the record while it was being undone (lib/productFillDetails.ts): the same record is undone again. */
export const UNDO_RECORD_GREW_CODE = 'undo_record_grew'
// This direction was already replayed (by another tab or device).
export const UNDO_ALREADY_DONE_CODE = 'undo_already_done'
// The saved replay details are missing, invalid or cannot be checked, so the
// entry cannot be replayed safely. The code of any refusal that names none.
export const UNDO_HISTORY_UNUSABLE_CODE = 'undo_history_unusable'
// Answered by routes/actionHistory.ts itself: the row has no payload the Worker
// can replay, so only the tab that performed it can reverse it.
export const UNDO_NEEDS_ORIGINAL_TAB_CODE = 'undo_needs_original_tab'
// Any other 409 replay refusal that carries no stable code of its own (a
// grouped Return or bulk Sales replay's, say).
export const UNDO_REFUSED_CODE = 'undo_refused'

export class UndoConflictError extends Error {
  readonly statusCode = 409
  readonly code: string

  constructor(message: string, code: string = UNDO_HISTORY_UNUSABLE_CODE) {
    super(message)
    this.code = code
  }
}

type SavedSnapshot = { id: number; status: string; payload_json: string; created_by_id?: number | null }

/** A record names its saved details by number. Every writer makes both in the name of the same person, so details made by another are not this record's. */
function assertSnapshotOfRecord(snap: SavedSnapshot, ctx: UndoApplierContext): void {
  if (ctx.recordedBy !== undefined && (snap.created_by_id ?? null) !== ctx.recordedBy) {
    throw new UndoConflictError('The saved details do not belong to this history entry, so it cannot be replayed. Nothing was changed.')
  }
}

// The code a 409 replay refusal answers with: the refusal's own stable machine
// code (an UndoConflictError's, or another lib's such as
// TransferConflictError's), else UNDO_REFUSED_CODE, so every refusal reaches
// the client with a code it can restate. Only for 409s: a failure that is not
// a refusal keeps its old uncoded shape.
export function replayRefusalCode(error: unknown): string {
  const own = (error as { code?: unknown } | null)?.code
  return typeof own === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(own) ? own : UNDO_REFUSED_CODE
}

// Every applier declares the permission section its replay writes under, and
// optionally the granular ACTION within that section (merge_duplicates, say),
// so an applier is gated exactly as tightly as the live route it mirrors --
// never merely by the coarse section tier when the forward action itself is
// action-gated. This -- the server-side registry -- is the AUTHORITY the route
// checks at both record and operate time, never the row's client-supplied
// entity/scope (the Part-77 CRITICAL finding: an unrecognized entity derived an
// empty permission and gated nothing, so any account could store a payload
// naming 'branch.update' under scope 'global' and have the Worker write
// branches for it). A replay is a DIRECT write with no review queue, so the
// required tier is FULL: a review-tier user's forward edit is queued for
// approval, and their undo must not be the one path that writes the section
// directly.
// alsoAction: a second action in the same section that must not be switched off (a narrowing switch such as
// products:supplier), so a replay is held to every action the forward write was.
type UndoApplierDef = { permission: string; action?: string; alsoAction?: string; run: UndoApplier }

// The effective tier THIS user has over an applier's replay: the granular
// action tier when the applier declares one, else the coarse section tier.
// The single place the three gate sites (record, map, operate) agree on how
// an applier's permission is evaluated, so they can never drift.
export function applierPermissionTier(user: SessionUser, applier: { permission: string; action?: string; alsoAction?: string }): PermissionTier {
  if (applierAlsoActionDenied(user, applier)) return 'none'
  return applier.action
    ? getActionTier(user, applier.permission, applier.action)
    : getPermissionTier(user, applier.permission)
}

/** True when the applier's extra action (e.g. products:supplier) is switched off for this user, or a supplier change by someone who may not see suppliers. */
export function applierAlsoActionDenied(user: SessionUser, applier: { permission: string; alsoAction?: string }): boolean {
  if (!applier.alsoAction) return false
  // canViewSupplier (lib/acquisitionCostAccess.ts), asked by the forward route too.
  if (applier.alsoAction === 'supplier' && !isAdminControlUser(user) && getMergedPermissions(user).product_supplier_view !== true) return true
  return getActionTier(user, applier.permission, applier.alsoAction) === 'none'
}

/** What a replay of a Conflicts decision answers when the person may not use Conflicts; the name is the one on the roles page. */
export const CONFLICTS_ACCESS_REFUSAL = {
  error: 'A decision in Conflicts needs the right "Merge duplicates and edits that merge".',
  code: 'product_conflicts_access_required',
} as const

// ---------------------------------------------------------------------------
// product.merge -- reload-durable undo/redo for a duplicate-product merge.
//
// A merge (routes/products.ts foldDuplicateProductInto) folds a duplicate into
// a keeper: it sums branch stock, re-points/folds batches, carries images, and
// re-parents the dup's sale_items + inventory_movements, then soft-deletes the
// dup. Reversing that touches an unbounded number of rows, so the reversal
// snapshot lives in the undo_snapshots side table (0097), not the 20 KB
// action_history payload -- the action_history row carries only
// { applier: 'product.merge', snapshot_id }.
//
// UNDO restores both products to their exact pre-merge state from the captured
// snapshot. REDO re-runs the SAME production fold (no second copy of the merge
// SQL) -- deterministic because undo restored the exact pre-merge state -- and
// overwrites the snapshot with the fresh reversal it returns. The dup is only
// ever soft-deleted, so its id is stable across the whole undo/redo cycle.
// ---------------------------------------------------------------------------

// The two transfer-record guards a merge and its Undo lift inside their own batch and put straight back (0151/0168).
export const TRANSFER_BATCH_IDENTITY_TRIGGER_SQL = `CREATE TRIGGER transfer_batch_identity_update BEFORE UPDATE OF id,variant_product_id ON product_batches
WHEN (NEW.id IS NOT OLD.id OR NEW.variant_product_id IS NOT OLD.variant_product_id)
 AND EXISTS(SELECT 1 FROM transfer_operation_members m,json_each(m.allocations_json) a
   WHERE json_extract(a.value,'$.source_batch_id')=OLD.id OR json_extract(a.value,'$.destination_batch_id')=OLD.id)
BEGIN SELECT RAISE(ABORT,'lot has immutable transfer provenance'); END`
export const TRANSFER_MEMBERS_IMMUTABLE_TRIGGER_SQL = `CREATE TRIGGER transfer_members_immutable_update BEFORE UPDATE ON transfer_operation_members
BEGIN SELECT RAISE(ABORT,'transfer provenance is immutable'); END`

export interface MergeReversal {
  /** Which transfer record sides named the discarded product before the merge; Undo writes exactly those back. */
  transferMembers?: Array<{ receiptId: number; ordinal: number; source: boolean; destination: boolean }>
  keeperId: number
  keeperName: string | null
  dupId: number
  dupName: string | null
  mergeContext: string
  /** Immutable source economics/membership for a resumable bulk cluster. */
  bulkClusterPlan?: unknown
  keeperImagePathBefore: string | null
  /** Duplicate primary captured for image-effect permission checks on replay. */
  dupImagePathBefore?: string | null
  keeperBarcodeBefore?: string | null
  /** Present only when a Resolve barcode choice moved the keeper's own barcode onto this record; undo puts it back. */
  dupBarcodeBefore?: string | null
  /** Present only when a Resolve choice rewrote the keeper's name; undo restores both. */
  keeperNameBefore?: string | null
  keeperNameNormalizedBefore?: string | null
  /** The Resolve grid's keeper choice (N1/N4); a redo passes it back to the fold. */
  keeperChoice?: ProductMergeKeeperChoice
  /**
   * True when a Resolve choice set a USD price different from the merge rule (owner, 5 Oct 2026: that is a
   * product edit). Automatic merges never set it. Snapshots written before the rule lack it and replay as before.
   */
  priceOverridden?: boolean
  /** Prices typed in the edit that merged; a redo lays them over its computed prices again. */
  typedPrices?: ProductMergeEconomics['typed']
  /** A merge made by an edit: the edited row's name and barcode before it. Undo gives them back; a redo records them again. */
  editedFrom?: ProductMergeEconomics['editedFrom']
  /** Optional exact keeper catalog before-image for reviewed v2 merges. */
  keeperCatalogBefore?: {
    category: string | null
    categories: string | null
    brand: string | null
    brands: string | null
    unit: string | null
    unit_normalized: string | null
    brand_compact: string | null
  }
  // Optional for backward compatibility with snapshots written before merge
  // cleanup began carrying the highest selling/wholesale prices to the keeper.
  keeperPricingBefore?: {
    selling_price_usd: number
    selling_price_khr: number
    // The discounted tier. Current snapshots carry wholesale_price_*; snapshots
    // written before S4-32 carry the same numbers under the retired
    // special_price_* spelling (migration 0111 moved the column, not the
    // meaning). BOTH are optional and neither may be defaulted to 0 -- see
    // wholesaleSet below for why a `|| 0` here would silently wipe a real
    // wholesale price off the keeper the moment an old merge is undone.
    wholesale_price_usd?: number
    wholesale_price_khr?: number
    /** @deprecated pre-S4-32 spelling of wholesale_price_usd; read-only fallback. */
    special_price_usd?: number
    /** @deprecated pre-S4-32 spelling of wholesale_price_khr; read-only fallback. */
    special_price_khr?: number
    // Optional again, one layer deeper: snapshots written before Sep 4 2026
    // predate cost being merged at all, so they carry no cost to restore and
    // must leave the keeper's cost alone rather than zero it. A snapshot of a
    // keeper whose cost was unknown carries null, and undo puts NULL back.
    cost_price_usd?: number | null
    cost_price_khr?: number | null
    // The purchase_price_* twin of each cost, as it was. Absent in a snapshot written before the merge wrote the twin: that merge
    // never touched it, so undo leaves it alone.
    purchase_price_usd?: number | null
    purchase_price_khr?: number | null
  }
  keeperStockBefore: Array<{ branch_id: number; quantity: number }>
  dupStockBefore: Array<{ branch_id: number; quantity: number; rfid_confirmed_qty: number }>
  dupImagesBefore: Array<{ image_path: string; sort_order: number | null }>
  imagesMovedToKeeper: string[]
  // batchKeyBefore: present only when the created lot had to take a new batch_key on the keeper (the keeper already owned
  // that key on another date); undo puts the original key back. Absent on snapshots written before 16 Nov 2026.
  repointedBatches: Array<{ id: number; batchNumber: number | null; batchKeyBefore?: string }>
  foldedBatches: Array<{
    /** false when the discarded lot was already inactive before the fold (absent = it was active): undo leaves it inactive. */
    sourceWasActive?: false
    dupBatchId: number
    keeperBatchId: number
    dupStockBefore: Array<{ branch_id: number; quantity: number }>
    keeperStockBefore: Array<{ branch_id: number; quantity: number }>
    saleAllocationIds?: number[]
    returnAllocationIds?: number[]
    // Single-lot sale/return lines the fold re-pointed (their own batch_id, no allocation row). Absent on older snapshots: nothing to put back.
    saleItemIds?: number[]
    returnItemIds?: number[]
    // 16 Nov 2026 (lots match by received date): the kept lot's own cost, expiry and activity BEFORE the fold added stock
    // into it and re-derived them. Undo writes them back. Absent on snapshots written before then (they matched by
    // batch_key and never touched the kept lot's cost or expiry), so an absent value restores nothing rather than zeroing.
    keeperLotBefore?: { unit_cost_usd: number | null; expiry_date: string | null; is_active: number | null; updated_at?: string | null }
    receivedDate?: string
  }>
  reparentedSaleItemIds: number[]
  reparentedMovementIds: number[]
  adjustmentMovementIds: number[]
  // New atomic merge snapshots identify their own adjustment rows with a
  // cryptographically random marker because their integer ids do not exist
  // until the same D1 batch that stores this snapshot runs.
  adjustmentMovementMarker?: string
  // What the fold did with the discarded row's stock. Absent on snapshots
  // written before the choice existed -- those were all 'merge'.
  stockDisposition?: MergeStockDisposition
  /** WRITE-OFF only: what the person said it was. Absent on merges from before the choice existed: their redo books no loss, as the merge did. */
  removal?: MergeRemoval
  // WRITE-OFF only: the discarded row's lots, deactivated in place with their
  // per-branch stock cleared. Undo reactivates each and re-inserts the stock.
  writtenOffBatches?: Array<{
    /** false when the lot was already inactive before the write-off (absent = it was active): undo leaves it inactive. */
    wasActive?: false
    batchId: number
    stockBefore: Array<{ branch_id: number; quantity: number }>
  }>
  // Every OTHER foreign key the fold moved onto the keeper, table by table, so
  // undo can put each row back on the discarded id. sale_items and
  // inventory_movements keep their own dedicated fields above for
  // backward-compatibility with snapshots written before this existed.
  reparentedByTable?: Array<{ table: string; column: string; ids: number[] }>
  // promotion_rules.product_ids is a JSON id LIST in a TEXT column, so the walk
  // above (INTEGER FK columns) cannot reach it. The fold rewrites the discarded
  // id to the keeper inside the array; this is the array as it was, verbatim, so
  // undo restores the exact string rather than a re-serialized approximation of
  // it. Absent on snapshots written before this existed, and on any merge whose
  // discarded row was in no rule.
  promotionRulesBefore?: Array<{ id: number; product_ids: string }>
  // products.parent_id: the children the fold moved from the discarded row onto
  // the keeper (the keeper itself is never in this list -- a row cannot be its
  // own parent).
  reparentedChildProductIds?: number[]
  // Only present when the KEEPER was itself a child of the discarded row: the
  // fold cleared that parent link, and undo puts this value back.
  keeperParentIdBefore?: number | null
  mergedStateFingerprint?: string
  /** New resolver snapshots include received date, supplier and cost metadata. */
  fullBatchMetadataFingerprint?: boolean
  fingerprintPending?: boolean
  operationId?: string
  costReviewOutcome?: MergeCostOutcome
  costReviewState?: MergeCostReplayState
}

type MergeCostReplayState = {
  generation: number; keeper_revision: number; duplicate_revision: number
  gallery_state: string; graph_version: 2; graph_state: string
  direction: 'apply' | 'undo' | 'redo'; from_generation: number
}

export type AtomicMergeGraphReceipt = { schema: Map<string, string[]>; graph: AtomicMergeStatement }

export const PRODUCT_MERGE_GROUP_ACTION_KIND = 'product.merge.group'
export const PRODUCT_MERGE_GROUP_CHILD_KIND = 'product.merge.group.child'
export const PRODUCT_MERGE_APPLIER_KINDS = new Set(['product.merge', 'product.merge.bulk', PRODUCT_MERGE_GROUP_ACTION_KIND])

// Imported where used, like the Conflicts applier below: the harnesses that load this file by name never reach this check.
async function mergeChoicePermissionError(reversal: MergeReversal, user: SessionUser | null | undefined): Promise<string | null> {
  if (reversal.priceOverridden === true
    && (!user || getActionTier(user, 'products', 'edit') !== 'full' || getActionTier(user, 'products', 'price') === 'none')) return 'product_edit_permission_required'
  const choice = reversal.keeperChoice
  if (!choice) return null
  const needsProductEdit = choice.requiresProductEdit === true
    || (choice.requiresProductEdit !== false && !!choice.fields && Object.keys(choice.fields).length > 0)
  if (needsProductEdit && (!user || getActionTier(user, 'products', 'edit') !== 'full')) return 'product_edit_permission_required'
  if (choice.cost) {
    const { canEditAcquisitionCosts } = await import('./acquisitionCostAccess')
    if (!user || !canEditAcquisitionCosts(user)) return 'cost_permission_required'
  }
  return null
}

// Redo of a "Remove the stock" merge takes the units off again, so it asks the removal right again.
function lacksStockRemovalRight(direction: 'undo' | 'redo', reversals: MergeReversal[], user: SessionUser | null | undefined): boolean {
  return direction === 'redo' && reversals.some((reversal) => reversal.stockDisposition === 'write_off')
    && (!user || getActionTier(user, 'inventory', 'adjust') !== 'full')
}

function assertStockRemovalRight(direction: 'undo' | 'redo', reversals: MergeReversal[], user: SessionUser | null | undefined): void {
  if (lacksStockRemovalRight(direction, reversals, user)) throw new UndoConflictError(MERGE_REMOVE_STOCK_MESSAGE, MERGE_REMOVE_STOCK_CODE)
}

async function assertMergeChoicePermissions(reversals: MergeReversal[], user: SessionUser | null | undefined): Promise<void> {
  for (const reversal of reversals) {
    const code = await mergeChoicePermissionError(reversal, user)
    if (code) throw Object.assign(new Error('Current permission is required to replay the saved Resolve choices.'), { code, status: 403 })
  }
}

async function readMergeReplayPermissionSnapshot(env: Env, payload: Record<string, unknown>): Promise<{ payload_json: string } | undefined> {
  const kind = String(payload.applier || ''), snapshotId = Number(payload.snapshot_id || 0)
  if (!PRODUCT_MERGE_APPLIER_KINDS.has(kind) || !Number.isInteger(snapshotId) || snapshotId <= 0) return undefined
  return getDb(env).prepare('SELECT payload_json FROM undo_snapshots WHERE id = ? AND kind = ?')
    .get<{ payload_json: string }>([snapshotId, kind])
}

export async function mergeReplayPermissionEffects(env: Env, payload: Record<string, unknown>, user: SessionUser, direction: 'undo' | 'redo'): Promise<{ changesProductImages: boolean; choicePermissionError: string | null }> {
  const snap = await readMergeReplayPermissionSnapshot(env, payload)
  return {
    changesProductImages: await mergeReplayImagesFromSnapshot(env, payload, direction, snap),
    choicePermissionError: await mergeReplayChoicePermissionFromSnapshot(payload, user, snap, direction),
  }
}

async function mergeReplayChoicePermissionFromSnapshot(payload: Record<string, unknown>, user: SessionUser, snap: { payload_json: string } | undefined, direction: 'undo' | 'redo'): Promise<string | null> {
  const kind = String(payload.applier || '')
  if (kind !== 'product.merge' && kind !== 'product.merge.bulk') return null
  const snapshotId = Number(payload.snapshot_id || 0)
  if (!Number.isInteger(snapshotId) || snapshotId <= 0) return 'product_edit_permission_required'
  if (!snap) return 'product_edit_permission_required'
  try {
    const parsed = JSON.parse(snap.payload_json) as MergeReversal & { reversals?: MergeReversal[] }
    const reversals = kind === 'product.merge.bulk' ? parsed.reversals : [parsed]
    if (!Array.isArray(reversals) || !reversals.length) return 'product_edit_permission_required'
    if (lacksStockRemovalRight(direction, reversals, user)) return MERGE_REMOVE_STOCK_CODE
    for (const reversal of reversals) {
      const code = await mergeChoicePermissionError(reversal, user)
      if (code) return code
    }
    return null
  } catch {
    return 'product_edit_permission_required'
  }
}

function mergeReversalHasSavedImageEffect(reversal: MergeReversal): boolean {
  if ((reversal.dupImagesBefore || []).length || (reversal.imagesMovedToKeeper || []).length) return true
  const fields = reversal.keeperChoice?.fields
  if (fields && Object.prototype.hasOwnProperty.call(fields, 'image_path')
    && String(fields.image_path || '').trim() !== String(reversal.keeperImagePathBefore || '').trim()) return true
  if (Object.prototype.hasOwnProperty.call(reversal, 'dupImagePathBefore')) {
    return !String(reversal.keeperImagePathBefore || '').trim() && Boolean(String(reversal.dupImagePathBefore || '').trim())
  }
  return false
}

/** Whether this saved merge direction will change a cover or gallery. */
async function mergeReplayImagesFromSnapshot(
  env: Env,
  payload: Record<string, unknown>,
  direction: 'undo' | 'redo',
  snap: { payload_json: string } | undefined,
): Promise<boolean> {
  const kind = String(payload.applier || '')
  const snapshotId = Number(payload.snapshot_id || 0)
  if (!PRODUCT_MERGE_APPLIER_KINDS.has(kind) || !Number.isInteger(snapshotId) || snapshotId <= 0) return false
  const db = getDb(env)
  // A group pointer fans out to child snapshots. Missing or malformed group
  // state fails closed: the replay itself will reject it, and history must not
  // advertise the operation to an actor without image authority meanwhile.
  if (!snap) return kind === PRODUCT_MERGE_GROUP_ACTION_KIND
  let reversals: MergeReversal[] = []
  try {
    const parsed = JSON.parse(snap.payload_json) as MergeReversal | { reversals?: MergeReversal[]; child_snapshot_ids?: unknown[] }
    if (kind === PRODUCT_MERGE_GROUP_ACTION_KIND) {
      const rawChildIds = (parsed as { child_snapshot_ids?: unknown[] }).child_snapshot_ids
      const childIds = intIds(rawChildIds)
      if (!Array.isArray(rawChildIds) || !childIds.length || childIds.length !== rawChildIds.length || childIds.length !== new Set(childIds).size) return true
      // One aggregate lookup covers the entire ordered child set without
      // materializing thousands of reversal payloads or issuing one query per
      // 80 ids. New group-child snapshots always carry dupImagePathBefore, so
      // the legacy live-product fallback below is unnecessary for this kind.
      const effect = await db.prepare(`
        SELECT COUNT(j.value) AS referenced_count,COUNT(s.id) AS found_count,
          MAX(CASE WHEN
            json_array_length(json_extract(s.payload_json,'$.dupImagesBefore')) > 0
            OR json_array_length(json_extract(s.payload_json,'$.imagesMovedToKeeper')) > 0
            OR (json_type(s.payload_json,'$.dupImagePathBefore') IS NOT NULL
              AND trim(COALESCE(json_extract(s.payload_json,'$.keeperImagePathBefore'),''))=''
              AND trim(COALESCE(json_extract(s.payload_json,'$.dupImagePathBefore'),''))!='')
          THEN 1 ELSE 0 END) AS changes_images
        FROM json_each(?) j
        LEFT JOIN undo_snapshots s ON s.id=CAST(j.value AS INTEGER) AND s.kind=?
      `).get<{ referenced_count: number; found_count: number; changes_images: number | null }>([JSON.stringify(childIds), PRODUCT_MERGE_GROUP_CHILD_KIND])
      if (Number(effect?.referenced_count) !== childIds.length || Number(effect?.found_count) !== childIds.length) return true
      return Number(effect?.changes_images) === 1
    } else {
      reversals = kind === 'product.merge.bulk'
        ? (Array.isArray((parsed as { reversals?: MergeReversal[] }).reversals) ? (parsed as { reversals: MergeReversal[] }).reversals : [])
        : [parsed as MergeReversal]
    }
  } catch (_) {
    return kind === PRODUCT_MERGE_GROUP_ACTION_KIND
  }
  if (reversals.some(mergeReversalHasSavedImageEffect)) return true

  // Old snapshots predate dupImagePathBefore. Query their current cover state
  // to distinguish an image-free merge from primary-image adoption without
  // overblocking image-free undo/redo.
  const legacy = reversals.filter((reversal) => !Object.prototype.hasOwnProperty.call(reversal, 'dupImagePathBefore'))
  for (const reversal of legacy) {
    const [keeper, duplicate] = await Promise.all([
      db.prepare('SELECT image_path FROM products WHERE id = ?').get<{ image_path: string | null }>([Number(reversal.keeperId)]),
      db.prepare('SELECT image_path FROM products WHERE id = ?').get<{ image_path: string | null }>([Number(reversal.dupId)]),
    ])
    const keeperPath = String(keeper?.image_path || '').trim()
    const duplicatePath = String(duplicate?.image_path || '').trim()
    const keeperBefore = String(reversal.keeperImagePathBefore || '').trim()
    if (direction === 'undo' ? keeperPath !== keeperBefore : (!keeperPath && Boolean(duplicatePath))) return true
  }
  return false
}

// What a merge does with the stock still sitting on the row being discarded.
// 'merge'     -- every lot moves onto the keeper with its batch/branch identity.
// 'write_off' -- the lots are zeroed and a balancing ledger movement is written.
// There is deliberately no third, silent path: a caller that supplies neither
// for a stocked row is rejected (see routes/products.ts's merge endpoint).
export type MergeStockDisposition = 'merge' | 'write_off'

/** What stock a merge writes off is, from the reason a person chose (stockKindRule.ts): a loss, null when nobody has said which one. A redo books the same one. */
export type MergeRemoval = { kind: LossKind | null; note: string }

// The Resolve grid's Keep merge (owner N1/N4, 23 Sep 2026): the kept product
// keeps its name and barcode, and a permitted reviewer's chosen cost replaces
// the averaged one. Carried in the reversal so a redo repeats it exactly.
export type ProductMergeKeeperChoice = {
  follows: true
  requiresProductEdit?: boolean
  cost?: { cost_price_usd: number | null; cost_price_khr?: number | null }
  /** Server-frozen group economics; carried through each pair's undo/redo. */
  economics?: ProductMergeEconomics
  /**
   * The grid's per-field Final values (lib/productResolveChoices.ts), resolved
   * from the frozen reviewed rows. Applied after the economics on every step,
   * so a later step's highest-price rule cannot overwrite a chosen price.
   */
  fields?: ResolveChoiceValues
}

// The history rows that carry a product's name as a snapshot (the rename and
// merge paths keep them in step with products.name). Undo of a merge whose
// choice renamed the survivor writes the old name back to the survivor's rows.
export const PRODUCT_NAME_SNAPSHOT_COLUMNS: ReadonlyArray<{ table: string; idColumn: string; nameColumn: string }> = [
  { table: 'sale_items', idColumn: 'product_id', nameColumn: 'product_name' },
  { table: 'inventory_movements', idColumn: 'product_id', nameColumn: 'product_name' },
  { table: 'return_items', idColumn: 'product_id', nameColumn: 'product_name' },
  { table: 'stock_transfers', idColumn: 'product_id', nameColumn: 'product_name' },
  { table: 'damaged_stock_lots', idColumn: 'product_id', nameColumn: 'product_name' },
  { table: 'return_replacement_items', idColumn: 'product_id', nameColumn: 'product_name' },
  { table: 'stock_row_moves', idColumn: 'source_product_id', nameColumn: 'source_product_name' },
  { table: 'stock_row_moves', idColumn: 'destination_product_id', nameColumn: 'destination_product_name' },
]

export function productNameSnapshotStatements(productId: number, productName: string | null): AtomicMergeStatement[] {
  if (productName == null || !Number.isSafeInteger(productId) || productId <= 0) return []
  return PRODUCT_NAME_SNAPSHOT_COLUMNS.map(({ table, idColumn, nameColumn }) => ({
    sql: `UPDATE ${table} SET ${nameColumn} = @snapshotName WHERE ${idColumn} = @snapshotProductId`,
    params: { snapshotName: productName, snapshotProductId: productId },
  }))
}

// The ONE list of foreign keys a product merge must move onto the survivor.
// Kept here (a lib) rather than in the route so the forward fold and the undo
// applier read the SAME list and can never drift -- and so undo can validate a
// snapshot's table/column names against it before they ever reach SQL.
//
// The list is COMPLETE against the schema, checked by sweeping every migration
// for a *product_id column (test-merge-duplicates-carries-all-pure.cjs runs the
// same sweep, so a new table with a product FK fails there rather than silently
// orphaning rows). Everything not on the list is excluded ON PURPOSE:
//
//   branch_stock, product_batches.variant_product_id, product_images -- moved by
//     the fold itself, per branch / per batch_key / de-duplicated by path,
//     which a blind UPDATE could not do.
//   promotion_rules.product_ids -- also moved by the fold itself, and it could
//     never be on this list: it is a JSON ARRAY of ids in a TEXT column, not an
//     INTEGER FK, so neither this walk nor the migration sweep that keeps the
//     walk honest can see it. It IS a live link (promotionRules.ts's
//     ruleAppliesToProduct does `rule.product_ids.includes(product.id)`), so a
//     rule scoped to the discarded row simply stopped applying to anything the
//     moment the merge deactivated that row -- a discount that left the
//     catalogue silently. The fold rewrites the id inside the array,
//     de-duplicating when the keeper was already scoped, and records the
//     previous array verbatim (promotionRulesBefore) so undo restores it exactly.
//   products.parent_id -- the same shape of miss for the opposite reason: it is
//     a product FK that is not named *product_id, on the products table itself.
//     A child variant pointing at the discarded row would be left rooted on a
//     deactivated parent (familyPagination.ts joins `parent.id = p.parent_id`),
//     so the fold moves the children onto the keeper and records their ids.
//   product_conflict_marks -- Conflicts decisions (migration 0273: "Confirm $0 cost", "no barcode"). Each is
//     bound to the VALUE it confirmed on that row (a $0 cost, an empty barcode), and a merge changes the
//     survivor's cost and barcode. Folding the loser's mark onto the survivor could therefore hide a real new
//     conflict on it, so marks do not move: the loser is deactivated (the Conflicts lists skip inactive rows, so
//     its marks are inert) and undo reactivates it with its decisions intact. The survivor's own marks stay as
//     they were. Pinned in scripts/test-merge-identity-fk-pure.cjs ("conflict marks stay with the row").
//   stock_row_moves, import_auto_merges, legacy_* -- these record what a PAST
//     operation did to a specific product id; repointing them would rewrite
//     provenance rather than move a live link.
//   sale_not_paid_repair_0173, catalog_cost_recompute_0175,
//   catalog_cost_repair_0195_backup, sale_cost_repair_0200 (held), product_cost_mirror_0269 -- repair receipts of
//     a data migration (before-values and applied flags per product id); the
//     same provenance rule as stock_row_moves: they say what was repaired, they
//     are not a live link.
//   stock_crossing_alerts (0272) -- an alert log: which product crossed its low / out-of-stock threshold, when, and what
//     became of the Telegram message. Its claim keys embed the product id, so repointing a row would rewrite
//     history (and could collide with the keeper's own keys); the keeper alerts afresh under its own id.
//   sales_day_product.product_id (0333) -- DERIVED, not a link: the stored sales day, rebuilt from sale_items by the
//     recompute cron. The fold's UPDATE sale_items SET product_id fires the 0120 revision trigger per sale and the
//     0308 mark trigger dirties each sale's day, and a dirty day's rows are never read until the cron rewrites them
//     under the keeper's id. Pinned in scripts/test-merge-identity-fk-pure.cjs and test-sales-daily-live-reads-pure.cjs.
//   sale_amendments.product_id -- a SNAPSHOT, not a link. 0115:73 says so in
//     the schema itself ("product_id/product_name are snapshotted here and not
//     looked up"), so the amendment must keep naming the row the amendment was
//     actually made against.
//   stock_session_members.product_id -- provenance AND the replay driver. It is
//     not merely a record of a past stock-in: lib/stockSession.ts builds the
//     whole undo/redo postimage from it (`WITH m AS (SELECT * FROM
//     stock_session_members WHERE operation_id=@id)`, then products/branch_stock
//     /movements are read through `IN (SELECT product_id FROM m)`) and asserts
//     the live state still equals that postimage before it will reverse
//     anything. Repointing m at the keeper would compare the KEEPER's rows
//     against a postimage recorded for the loser -- and `members` is itself
//     inside the postimage, so the UPDATE alone breaks the assertion. Moving
//     this row does not fix the orphan; it inverts it onto the survivor.
//     So the members row stays where it happened, and the merge CLOSES the
//     session's Undo in its own D1 batch (closeStockSessionsStatements below):
//     history status 'recorded', reversible 0, the reason in last_error, one
//     audit row per session. Before 1 Oct 2026 the merge was REFUSED while a
//     session could be undone or redone, but nothing ever settles a session
//     (only the 180-day retention sweep), so recently received duplicates could
//     never be merged. Closed is permanent: undoing the merge does not reopen
//     the session. Both halves are pinned in
//     scripts/test-merge-identity-fk-pure.cjs section 5 and
//     scripts/test-merge-closes-stock-session-native.cjs.
//   catalog_card_families / catalog_card_segments / catalog_card_dirty .family_key (0334) -- DERIVED, not a link: the
//     public catalogue ranking store. A family key is a product group's name key (or 'id:' plus the product id for a
//     blank name), so it names products, but nothing reads it as a link. Product writers, merge included, do not
//     mark these tables yet (a later slice wires the marks), so after a fold the keys are stale until a recompute or a
//     refill rewrites them from products. Pinned in scripts/test-merge-identity-fk-pure.cjs.
export const MERGE_REPARENT_TABLES: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'sale_items', column: 'product_id' },
  { table: 'return_items', column: 'product_id' },
  { table: 'return_replacement_items', column: 'product_id' },
  { table: 'inventory_movements', column: 'product_id' },
  { table: 'damaged_stock_lots', column: 'product_id' },
  { table: 'stock_transfers', column: 'product_id' },
  { table: 'rfid_tags', column: 'product_id' },
  { table: 'rfid_events', column: 'product_id' },
  { table: 'rfid_session_items', column: 'product_id' },
  { table: 'promotions', column: 'link_product_id' },
  // P10-10: the manual cost-price entry ledger (migration 0177) -- a merge
  // must carry the discarded row's cost-edit history onto the survivor, the
  // same as every other per-product ledger above, so undo gives it back.
  { table: 'product_cost_entries', column: 'product_id' },
]

// The history row of a closed session: the existing 'recorded' status with
// reversible = 0 (what every recorded-only action already uses) and this marker
// in last_error, which History and the Stock Changes page read to say why.
export const STOCK_SESSION_UNDO_CLOSED_BY_MERGE = 'undo_closed:products_merged'
export const STOCK_SESSION_CLOSED_AUDIT_ACTION = 'stock_session_undo_closed'

export const isUndoClosedByMerge = (row: { reversible?: unknown; last_error?: unknown } | null | undefined): boolean =>
  Boolean(row) && !Number(row?.reversible || 0) && row?.last_error === STOCK_SESSION_UNDO_CLOSED_BY_MERGE

// The branch consolidation closes Undo for entries that could write stock back into the retired
// branch (marker undo_closed:branch_retired) and for its own ~3,400 move entries (marker
// undo_closed:branch_cutover_move). Same shape as the merge closure above: a recorded row with
// reversible = 0; the replay entry points answer 409 with the code instead of a generic
// "recorded only" 400, and the default History list hides the move entries.
// The markers, codes and messages are lib/branchCutoverHistory.ts's (the cutover writes the markers); they are
// restated here, not imported, because this module's test harnesses wire its imports by name.
// test-cutover-ld-historical-readers-native.cjs pins every string equal to that module's constants.
const BRANCH_CUTOVER_CLOSURES: Readonly<Record<string, { code: string; message: string }>> = {
  'undo_closed:branch_retired': {
    code: 'undo_closed_branch_retired',
    message: 'Undo closed: this was done at the old branch before the branch consolidation. Make a new change instead. Nothing was changed.',
  },
  'undo_closed:branch_cutover_move': {
    code: 'undo_closed_branch_cutover_move',
    message: 'Undo closed: this is part of the branch consolidation. Nothing was changed.',
  },
}
export function branchCutoverClosureRefusal(row: { reversible?: unknown; last_error?: unknown } | null | undefined): { code: string; message: string } | null {
  if (!row || Number(row.reversible || 0)) return null
  return Object.hasOwn(BRANCH_CUTOVER_CLOSURES, String(row.last_error)) ? BRANCH_CUTOVER_CLOSURES[String(row.last_error)] : null
}

export type OpenStockSession = { operationId: string; historyId: number; status: string }

const OPEN_STOCK_SESSION_WHERE = `h.status IN ('undoable', 'redoable')
      AND EXISTS (SELECT 1 FROM stock_session_members m WHERE m.operation_id = o.id
        AND m.product_id IN (SELECT CAST(value AS INTEGER) FROM json_each(@closeProductIds)))`

export async function readOpenStockSessions(
  db: ReturnType<typeof getDb>,
  productIds: number[],
): Promise<OpenStockSession[]> {
  const ids = productIds.filter((id) => Number.isSafeInteger(id) && id > 0)
  if (!ids.length) return []
  return db.prepare(`
    SELECT o.id AS operationId, h.id AS historyId, h.status AS status
    FROM stock_session_operations o
    JOIN action_history h ON h.id = o.history_id
    WHERE ${OPEN_STOCK_SESSION_WHERE}
    ORDER BY h.id
  `).all<OpenStockSession>({ closeProductIds: JSON.stringify(ids) })
}

// Two statements for a merge's own db.batch. Both pick the sessions by the same
// predicate at write time, so a session created after the merge was planned is
// closed too and none can be left undoable on a folded product. The audit
// insert comes first because it selects the sessions the update then closes.
export function closeStockSessionsStatements(
  productIds: number[],
  user: { id?: number | null; name?: string | null; username?: string | null } | null,
  mergeOperationId: string | null,
  mergedIntoProductId: number,
): AtomicMergeStatement[] {
  const closeProductIds = JSON.stringify(productIds.filter((id) => Number.isSafeInteger(id) && id > 0))
  return [
    {
      sql: `INSERT INTO audit_logs(user_id, user_name, action, entity, entity_id, details, table_name, record_id)
        SELECT @closeActor, @closeName, @closeAction, 'stock_session', o.id,
          json_object('reason', 'products merged', 'operationId', o.id, 'actionHistoryId', h.id,
            'previousStatus', h.status, 'mergeOperationId', @closeMergeOperation, 'mergedIntoProductId', @closeKeeper),
          'stock_session_operations', o.id
        FROM stock_session_operations o JOIN action_history h ON h.id = o.history_id
        WHERE ${OPEN_STOCK_SESSION_WHERE}`,
      params: {
        closeProductIds,
        closeActor: user?.id ?? null,
        closeName: actorSnapshot(user),
        closeAction: STOCK_SESSION_CLOSED_AUDIT_ACTION,
        closeMergeOperation: mergeOperationId,
        closeKeeper: mergedIntoProductId,
      },
    },
    {
      sql: `UPDATE action_history SET status = 'recorded', reversible = 0, last_error = @closeMarker, updated_at = CURRENT_TIMESTAMP
        WHERE id IN (SELECT h.id FROM stock_session_operations o JOIN action_history h ON h.id = o.history_id
          WHERE ${OPEN_STOCK_SESSION_WHERE})`,
      params: { closeProductIds, closeMarker: STOCK_SESSION_UNDO_CLOSED_BY_MERGE },
    },
  ]
}

const MERGE_REPARENT_ALLOWED = new Set(MERGE_REPARENT_TABLES.map((t) => `${t.table}.${t.column}`))

// The forward fold lives in routes/products.ts; rather than have this lib
// import a route module (a lib->route dependency, and a require cycle since the
// route imports MergeReversal from here), the route REGISTERS the fold at
// module load and the redo path calls it through this seam. A redo loads the
// route first when nothing has yet.
export type MergeFoldFn = (
  env: Env,
  db: ReturnType<typeof getDb>,
  user: SessionUser | null,
  canonical: { id: number; name: string | null },
  dup: { id: number; name: string | null; image_path?: string | null },
  branchNameById: Map<number, string>,
  mergeContext: string,
  stockDisposition?: MergeStockDisposition,
  economicsOverride?: ProductMergeEconomics,
  keeperChoice?: ProductMergeKeeperChoice,
  reviewReplay?: { outcome: MergeCostOutcome; operationId: string; generation: number; guards: AtomicMergeStatement[]; complete: (reversal: MergeReversal) => AtomicMergeStatement[] },
  removal?: MergeRemoval,
) => Promise<{ reversal: MergeReversal }>

let mergeFoldFn: MergeFoldFn | null = null
export function registerMergeFold(fn: MergeFoldFn): void {
  mergeFoldFn = async (...args) => {
    try {
      return await fn(...args)
    } catch (error) {
      // Stock moved under the redo's write batch: nothing was written, so this is a 409 to try again, not a fault.
      if (String(error).includes(UNDO_MERGE_CONFLICT_RETRY_CODE)) {
        throw new UndoConflictError('Stock changed while the merge was being redone. Redo was refused. Nothing was changed. Try again.', UNDO_MERGE_CONFLICT_RETRY_CODE)
      }
      throw error
    }
  }
}

function savedBulkClusterEconomics(reversal: MergeReversal): ProductMergeEconomics | undefined {
  if (!Object.prototype.hasOwnProperty.call(reversal, 'bulkClusterPlan')) {
    return reversal.typedPrices || reversal.editedFrom
      ? { merged: {}, distinctCosts: {}, issues: [], ...(reversal.typedPrices ? { typed: reversal.typedPrices } : {}), ...(reversal.editedFrom ? { editedFrom: reversal.editedFrom, redo: true as const } : {}) }
      : undefined
  }
  const plan = parseProductMergeClusterPlan(reversal.bulkClusterPlan)
  if (!plan || plan.keeperId !== Number(reversal.keeperId) || !plan.memberIds.includes(Number(reversal.dupId))) {
    throw new UndoConflictError('This merge has an invalid saved cluster plan, so it cannot be redone safely.')
  }
  const economics = resolveProductMergeClusterPlanEconomics(plan)
  if (economics.issues.length) {
    throw new UndoConflictError('This merge has invalid saved cluster economics, so it cannot be redone safely.')
  }
  return economics
}

function preserveBulkClusterPlan(source: MergeReversal, fresh: MergeReversal): void {
  if (Object.prototype.hasOwnProperty.call(source, 'bulkClusterPlan')) {
    fresh.bulkClusterPlan = source.bulkClusterPlan
  }
}

// D1 parses with a maximum expression depth of 100 and a left-leaning chain of
// conjuncts costs about three levels per term, so a wide row's equality guard
// must be a balanced tree: depth grows with log(terms), not terms.
export function joinBalanced(terms: readonly string[], operator: 'AND' | 'OR'): string {
  if (terms.length === 0) throw new Error('joinBalanced needs at least one term')
  if (terms.length === 1) return terms[0]
  const middle = Math.ceil(terms.length / 2)
  return `(${joinBalanced(terms.slice(0, middle), operator)} ${operator} ${joinBalanced(terms.slice(middle), operator)})`
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

const intIds = (arr: unknown): number[] =>
  (Array.isArray(arr) ? arr : []).map(Number).filter((n) => Number.isInteger(n) && n > 0)

async function runMergeFingerprintReadBatch(
  db: ReturnType<typeof getDb>,
  reads: ReadonlyArray<{ key: string; sql: string; params?: unknown[] }>,
): Promise<Map<string, Array<Record<string, unknown>>>> {
  if (!reads.length) return new Map()
  const results = await db.batch(reads.map(({ sql, params }) => ({ sql, params })))
  if (results.length !== reads.length) throw new Error('Merge fingerprint read batch returned an incomplete result set.')
  return new Map(reads.map((read, index) => [
    read.key,
    Array.isArray(results[index]?.results) ? results[index].results as Array<Record<string, unknown>> : [],
  ]))
}

type MergeFingerprintRead = { key: string; sql: string; params?: unknown[] }

function mergeFingerprintReadGuard(read: MergeFingerprintRead, rows: Array<Record<string, unknown>>): AtomicMergeStatement {
  const columns = Object.keys(rows[0] || {})
  if (columns.some((column) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column))) {
    throw new UndoConflictError('Invalid merge fingerprint column.')
  }
  let index = 0
  const query = read.sql.replace(/\?/g, () => `@fingerprintValue${index++}`)
  if (index !== (read.params || []).length) throw new UndoConflictError('Invalid merge fingerprint bindings.')
  const equality = !columns.length ? '' : joinBalanced(columns.map((column) => `live."${column}" IS json_extract(saved.value,'$.${column}')`), 'AND')
  return {
    sql: `WITH live AS MATERIALIZED (${query})
      SELECT CASE WHEN (SELECT COUNT(*) FROM live)=json_array_length(@fingerprintRows)
        ${columns.length ? `AND NOT EXISTS(SELECT 1 FROM json_each(@fingerprintRows) saved
          WHERE NOT EXISTS(SELECT 1 FROM live WHERE ${equality}))` : ''}
        THEN 1 ELSE json_extract('', '$') END AS product_merge_group_graph_guard`,
    params: { fingerprintRows: JSON.stringify(rows),
      ...Object.fromEntries((read.params || []).map((value, i) => [`fingerprintValue${i}`, value])) },
  }
}

function mergeFingerprintReads(reversals: MergeReversal[], lockAllBatchMetadata = false, currentCostEntries = false): MergeFingerprintRead[] {
  const productIds = [...new Set(reversals.flatMap(r => [Number(r.keeperId),Number(r.dupId)]).filter(id => Number.isInteger(id) && id>0))].sort((a,b)=>a-b)
  const fullBatchMetadata = reversals.some(reversal => reversal.fullBatchMetadataFingerprint)
  const reads: MergeFingerprintRead[] = []
  const productChunks = chunk(productIds, 80)
  for (const [index, ids] of productChunks.entries()) {
    const placeholders = ids.map(() => '?').join(',')
    reads.push(
      { key: `products:${index}`, sql: `SELECT * FROM products WHERE id IN (${placeholders})`, params: ids },
      { key: `branchStock:${index}`, sql: `SELECT product_id, branch_id, quantity, rfid_confirmed_qty FROM branch_stock WHERE product_id IN (${placeholders})`, params: ids },
      { key: `batches:${index}`, sql: `SELECT ${fullBatchMetadata ? '*' : 'id, variant_product_id, batch_key, batch_number, is_active'} FROM product_batches WHERE variant_product_id IN (${placeholders})`, params: ids },
      { key: `movementHeads:${index}`, sql: `SELECT product_id, MAX(id) AS max_id, COUNT(*) AS row_count FROM inventory_movements WHERE product_id IN (${placeholders}) GROUP BY product_id`, params: ids },
      { key: `productImages:${index}`, sql: `SELECT * FROM product_images WHERE product_id IN (${placeholders})`, params: ids },
      { key: `stockSessions:${index}`, sql: `SELECT * FROM stock_session_members WHERE product_id IN (${placeholders})`, params: ids },
      {
        key: `batchStockByProduct:${index}`,
        sql: `SELECT bbs.batch_id, bbs.branch_id, bbs.quantity
              FROM branch_batch_stock bbs
              JOIN product_batches pb ON pb.id=bbs.batch_id
              WHERE pb.variant_product_id IN (${placeholders})`,
        params: ids,
      },
    )
    if (currentCostEntries) reads.push({ key: `currentCostEntries:${index}`,
      sql: `SELECT id,product_id,cost_usd,baseline_batch_id FROM product_cost_entries WHERE product_id IN (${placeholders})`, params: ids })
    // Old fingerprints intentionally project only lot identity/activation.
    // Preserve that serialized contract, but lock the entire current lot row
    // (received date, cost, supplier, etc.) against races during group undo.
    if (lockAllBatchMetadata && !fullBatchMetadata) reads.push({
      key: `casBatchMetadata:${index}`,
      sql: `SELECT * FROM product_batches WHERE variant_product_id IN (${placeholders})`, params: ids,
    })
  }
  const savedBatchIds = reversals.flatMap((r) => [
    ...(r.repointedBatches || []).map((b) => Number(b.id)),
    ...(r.foldedBatches || []).flatMap((b) => [Number(b.dupBatchId), Number(b.keeperBatchId)]),
    ...(r.writtenOffBatches || []).map((b) => Number(b.batchId)),
  ])
  const uniqueSavedBatchIds = [...new Set(savedBatchIds.filter((id) => Number.isInteger(id) && id > 0))]
  for (const [index, ids] of chunk(uniqueSavedBatchIds, 80).entries()) {
    reads.push({ key: `batchStockBySaved:${index}`, sql: `SELECT batch_id, branch_id, quantity FROM branch_batch_stock WHERE batch_id IN (${ids.map(() => '?').join(',')})`, params: ids })
  }
  for (const [reversalIndex, reversal] of reversals.entries()) {
    if (reversal.adjustmentMovementMarker) {
      reads.push({
        key: `adjustments:${reversalIndex}:marker`,
        sql: `SELECT * FROM inventory_movements
              WHERE product_id=? AND movement_type IN ('adjustment','write_off')
                AND instr(COALESCE(reason, ''), ?) > 0`,
        // The merge marker is literal data. D1 rejects some long LIKE patterns,
        // while instr preserves the intended contains check without wildcard parsing.
        params: [reversal.keeperId, String(reversal.adjustmentMovementMarker)],
      })
    } else {
      for (const [index, ids] of chunk(intIds(reversal.adjustmentMovementIds), 80).entries()) {
        reads.push({ key: `adjustments:${reversalIndex}:${index}`, sql: `SELECT * FROM inventory_movements WHERE id IN (${ids.map(() => '?').join(',')})`, params: ids })
      }
    }
  }
  for (const [tableIndex, entry] of MERGE_REPARENT_TABLES.entries()) {
    const ids = [...new Set(reversals.flatMap((r) => (r.reparentedByTable || [])
      .filter((saved) => saved.table === entry.table && saved.column === entry.column)
      .flatMap((saved) => intIds(saved.ids))))]
    if (!ids.length) continue
    for (const [index, group] of chunk(ids, 80).entries()) {
      reads.push({ key: `linked:${tableIndex}:${index}`, sql: `SELECT * FROM ${entry.table} WHERE id IN (${group.map(() => '?').join(',')})`, params: group })
    }
  }
  const promotionIds = [...new Set(reversals.flatMap((r) => (r.promotionRulesBefore || []).map((row) => Number(row.id))).filter((id) => Number.isInteger(id) && id > 0))]
  for (const [index, ids] of chunk(promotionIds, 80).entries()) reads.push({ key: `promotionRules:${index}`, sql: `SELECT * FROM promotion_rules WHERE id IN (${ids.map(() => '?').join(',')})`, params: ids })
  const childIds = [...new Set(reversals.flatMap((r) => intIds(r.reparentedChildProductIds)))]
  for (const [index, ids] of chunk(childIds, 80).entries()) reads.push({ key: `childProducts:${index}`, sql: `SELECT id,parent_id,updated_at FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, params: ids })
  const allocationIds = {
    sale: [...new Set(reversals.flatMap((r) => (r.foldedBatches || []).flatMap((b) => intIds(b.saleAllocationIds))))],
    returns: [...new Set(reversals.flatMap((r) => (r.foldedBatches || []).flatMap((b) => intIds(b.returnAllocationIds))))],
  }
  for (const [index, ids] of chunk(allocationIds.sale, 80).entries()) reads.push({ key: `saleAllocations:${index}`, sql: `SELECT * FROM sale_item_batch_allocations WHERE id IN (${ids.map(() => '?').join(',')})`, params: ids })
  for (const [index, ids] of chunk(allocationIds.returns, 80).entries()) reads.push({ key: `returnAllocations:${index}`, sql: `SELECT * FROM return_item_batch_allocations WHERE id IN (${ids.map(() => '?').join(',')})`, params: ids })

  return reads
}

export async function mergeStateFingerprint(
  db: ReturnType<typeof getDb>, reversals: MergeReversal[], transactionGuards?: AtomicMergeStatement[], options: { currentCostEntries?: boolean } = {},
): Promise<string> {
  const productIds = [...new Set(reversals.flatMap((r) => [Number(r.keeperId), Number(r.dupId)]).filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b)
  if (!productIds.length) return ''
  const fullBatchMetadata = reversals.some((reversal) => reversal.fullBatchMetadataFingerprint)
  const products: Array<Record<string, unknown>> = []
  const branchStock: Array<Record<string, unknown>> = []
  const batches: Array<Record<string, unknown>> = []
  const movementHeads: Array<Record<string, unknown>> = []
  const productImages: Array<Record<string, unknown>> = []
  const stockSessions: Array<Record<string, unknown>> = []
  const adjustmentRows: Array<Record<string, unknown>> = []
  const linkedRows: Record<string, Array<Record<string, unknown>>> = {}
  const promotionRules: Array<Record<string, unknown>> = []
  const childProducts: Array<Record<string, unknown>> = []
  const saleAllocations: Array<Record<string, unknown>> = []
  const returnAllocations: Array<Record<string, unknown>> = []
  const currentCostEntries: Array<Record<string, unknown>> = []
  const reads = mergeFingerprintReads(reversals, Boolean(transactionGuards), options.currentCostEntries)
  const resultSets = await runMergeFingerprintReadBatch(db, reads)
  if (transactionGuards) {
    // Re-run the exact fingerprint projections inside the write transaction.
    // Count + exact row equality protects additions/removals as well as edits,
    // including empty scopes. Reuse these reads so CAS cannot drift from the
    // saved fingerprint's products, lots, links, allocations or promotions.
    for (const read of reads) {
      const rows = resultSets.get(read.key)!
      transactionGuards.push(mergeFingerprintReadGuard(read, rows))
    }
  }
  for (const [key, rows] of resultSets) {
    if (key.startsWith('products:')) products.push(...rows)
    else if (key.startsWith('currentCostEntries:')) currentCostEntries.push(...rows)
    else if (key.startsWith('branchStock:')) branchStock.push(...rows)
    else if (key.startsWith('batches:')) batches.push(...rows)
    else if (key.startsWith('movementHeads:')) movementHeads.push(...rows)
    else if (key.startsWith('productImages:')) productImages.push(...rows)
    else if (key.startsWith('stockSessions:')) stockSessions.push(...rows)
    else if (key.startsWith('adjustments:')) adjustmentRows.push(...rows.map(withoutSortedLater))
    else if (key.startsWith('promotionRules:')) promotionRules.push(...rows)
    else if (key.startsWith('childProducts:')) childProducts.push(...rows)
    else if (key.startsWith('saleAllocations:')) saleAllocations.push(...rows)
    else if (key.startsWith('returnAllocations:')) returnAllocations.push(...rows)
    else if (key.startsWith('linked:')) {
      const [, tableIndexText] = key.split(':')
      const entry = MERGE_REPARENT_TABLES[Number(tableIndexText)]
      if (entry) (linkedRows[`${entry.table}.${entry.column}`] ??= []).push(...rows.map(withoutSortedLater))
    }
  }
  const batchStockByKey = new Map<string, Record<string, unknown>>()
  for (const [key, rows] of resultSets) {
    if (!key.startsWith('batchStockBy')) continue
    for (const row of rows) batchStockByKey.set(`${Number(row.batch_id)}:${Number(row.branch_id)}`, row)
  }
  const batchStock = [...batchStockByKey.values()]
  const byNumbers = (keys: string[]) => (a: Record<string, unknown>, b: Record<string, unknown>) => {
    for (const key of keys) {
      const difference = Number(a[key]) - Number(b[key])
      if (difference) return difference
    }
    return 0
  }
  products.sort(byNumbers(['id']))
  branchStock.sort(byNumbers(['product_id', 'branch_id']))
  batches.sort(byNumbers(['id']))
  batchStock.sort(byNumbers(['batch_id', 'branch_id']))
  movementHeads.sort(byNumbers(['product_id']))
  adjustmentRows.sort(byNumbers(['id']))
  productImages.sort(byNumbers(['id']))
  stockSessions.sort((a, b) => String(a.operation_id).localeCompare(String(b.operation_id)) || Number(a.product_id) - Number(b.product_id))
  promotionRules.sort(byNumbers(['id']))
  childProducts.sort(byNumbers(['id']))
  saleAllocations.sort(byNumbers(['id']))
  returnAllocations.sort(byNumbers(['id']))
  for (const rows of Object.values(linkedRows)) rows.sort(byNumbers(['id']))
  currentCostEntries.sort(byNumbers(['id']))
  return JSON.stringify({ ...(options.currentCostEntries ? { costDependencyVersion: 1, currentCostEntries } : {}), products, branchStock, batches, batchStock, movementHeads, adjustmentRows, productImages, stockSessions, linkedRows, promotionRules, childProducts, saleAllocations, returnAllocations })
}

type MergeReviewGraph = Record<string, unknown>
const mergeReviewRows = (graph: MergeReviewGraph, key: string): Array<Record<string, unknown>> =>
  Array.isArray(graph[key]) ? graph[key] as Array<Record<string, unknown>> : []

export function mergeReviewGroupGraph(graph: MergeReviewGraph, ids: number[]): MergeReviewGraph {
  const members = new Set(ids)
  const batches = mergeReviewRows(graph, 'batches').filter(row => members.has(Number(row.variant_product_id)))
  const batchIds = new Set(batches.map(row => Number(row.id)))
  return { ...graph,
    products: mergeReviewRows(graph, 'products').filter(row => members.has(Number(row.id))),
    batches, batchStock: mergeReviewRows(graph, 'batchStock').filter(row => batchIds.has(Number(row.batch_id))),
    ...Object.fromEntries(['branchStock','movementHeads','productImages','stockSessions','currentCostEntries']
      .map(key => [key, mergeReviewRows(graph, key).filter(row => members.has(Number(row.product_id)))])),
  }
}

export function mergeReviewGroupGuards(graph: MergeReviewGraph, ids: number[]): AtomicMergeStatement[] {
  const scoped = mergeReviewGroupGraph(graph, ids)
  const reads = mergeFingerprintReads(ids.map(id => ({ keeperId: id, dupId: id, fullBatchMetadataFingerprint: true } as MergeReversal)), true, true)
  return reads.map(read => mergeFingerprintReadGuard(read, mergeReviewRows(scoped,
    read.key.startsWith('batchStockByProduct:') ? 'batchStock' : read.key.split(':')[0])))
}

export async function readMergeReviewGroups(db: ReturnType<typeof getDb>, groups: number[][]) {
  const ids = [...new Set(groups.flat())].sort((a,b)=>a-b)
  const serialized = await mergeStateFingerprint(db, ids.map(id => ({ keeperId: id, dupId: id, fullBatchMetadataFingerprint: true } as MergeReversal)), undefined, { currentCostEntries: true })
  const graph = JSON.parse(serialized) as MergeReviewGraph
  return groups.map(members => ({ graph: mergeReviewGroupGraph(graph, members) }))
}

// Migration 0313 rounds long cost values (over 4 places) to 4 places. A merge records, at merge time, a fingerprint of the merged products, lots and
// cost entries and (for a cost-dependency merge) a graph receipt of the same rows. Undo compares them with the live rows. A cost that 0313 rounded in
// between is not later activity, so the comparison accepts it, and ONLY it: every differing value must be a cost column 0313 rounds, the saved value
// must be a number, and the live value must be that saved number stored to 4 places by EITHER rule: roundStoredCost (nearest, half away from zero on the
// decimal the double prints as) or the migration's HALF_UP_4DP (isCostRoundingOf; they differ on a near-tie double, and 0313 used the second).
// Any other column, a cost moved by more than rounding, a saved value that is already at 4 places, NULL against a number (either way), and a row added, removed or reordered stay refused.
const MERGE_PRODUCT_COST_COLUMNS: readonly string[] = ['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr']
const COST_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  products: MERGE_PRODUCT_COST_COLUMNS,
  batches: ['unit_cost_usd', 'received_cost_usd'],
  casBatchMetadata: ['unit_cost_usd', 'received_cost_usd'],
  currentCostEntries: ['cost_usd', 'cost_khr', 'previous_cost_usd'],
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

// A merge keeps whole rows (SELECT *) of many tables, so a saved receipt holds the column list its tables had that day. A column added later is no later
// activity: the receipt never knew it, and no undo or redo writes it, so it is left out of the comparison, whatever it holds. Every column the receipt knows is
// still compared exactly. The exception is a column that carries a state a later action sets (a lot a later merge folded): it must be empty in every live row.
// A new column on one of these tables is a decision between the two: scripts/test-saved-rows-and-new-columns-pure.cjs names the tables and fails until it is made.
const RECEIPT_STATE_COLUMNS: readonly string[] = ['merge_deactivated_at']
// Never compared, also when the receipt could know it: people sort a loss into its group later (lib/lossSorting.ts), and neither undo nor redo depends on the group.
const SORTED_LATER_COLUMNS: readonly string[] = ['removal_kind']
const withoutSortedLater = (row: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(row).filter(([field]) => !SORTED_LATER_COLUMNS.includes(field)))

/**
 * One graph read ([column names, rows]) as the live schema serialises it, projected onto the saved column list; null when a saved column is missing live or a
 * later state column is set in some row. A row is an array of groups of up to 15 cells, so it is re-grouped.
 */
function projectGraphEntryOntoSaved(savedEntry: unknown[], liveEntry: unknown[]): unknown[] | null {
  const savedColumns = savedEntry[0], liveColumns = liveEntry[0], liveRows = liveEntry[1]
  if (!Array.isArray(savedColumns) || !Array.isArray(liveColumns) || !Array.isArray(liveRows)) return null
  const keep: number[] = [], added: number[] = []
  liveColumns.forEach((name, index) => (typeof name === 'string' && !savedColumns.includes(name) ? added : keep).push(index))
  if (!added.length || !same(keep.map((index) => liveColumns[index]), savedColumns)) return null
  const state = added.filter((index) => RECEIPT_STATE_COLUMNS.includes(liveColumns[index] as string))
  const rows: unknown[] = []
  for (const row of liveRows) {
    if (!Array.isArray(row) || !row.every(Array.isArray)) return null
    const cells = (row as unknown[][]).flat()
    if (cells.length !== liveColumns.length || state.some((index) => !same(cells[index], ['null', null]))) return null
    rows.push(chunk(keep.map((index) => cells[index]), GRAPH_GROUP_SIZE))
  }
  return [savedColumns, rows]
}

/** A live fingerprint row without the columns the saved row did not know; the row as it is (and so unequal) when one of them is a later state that is set. */
function dropAddedRowColumns(savedRow: unknown, liveRow: unknown): unknown {
  if (!isRecord(savedRow) || !isRecord(liveRow)) return liveRow
  const added = Object.keys(liveRow).filter((field) => !Object.hasOwn(savedRow, field))
  if (!added.length || added.some((field) => RECEIPT_STATE_COLUMNS.includes(field) && liveRow[field] !== null)) return liveRow
  return Object.fromEntries(Object.entries(liveRow).filter(([field]) => !added.includes(field)))
}

/** One entry of the plain fingerprint: a list of rows, or (linkedRows) such a list per table. */
function projectFingerprintEntryOntoSaved(saved: unknown, live: unknown): unknown {
  if (Array.isArray(saved) && Array.isArray(live)) return live.map((row, index) => dropAddedRowColumns(saved[index], row))
  if (isRecord(saved) && isRecord(live)) return Object.fromEntries(Object.entries(live).map(([key, rows]) => [key, projectFingerprintEntryOntoSaved(saved[key], rows)]))
  return live
}

/** The plain merge fingerprint: do the two differ only by columns added since (RECEIPT_STATE_COLUMNS empty), nothing else? Never accepts rounding. */
export function mergeFingerprintAddedColumnsOnly(saved: string, live: string): boolean {
  let a: unknown, b: unknown
  try { a = JSON.parse(saved); b = JSON.parse(live) } catch { return false }
  if (!isRecord(a) || !isRecord(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length || keys.some((key) => !Object.hasOwn(b, key))) return false
  return keys.every((key) => same(a[key], projectFingerprintEntryOntoSaved(a[key], b[key])))
}

/** The graph receipt text: do the two differ only by columns added since (RECEIPT_STATE_COLUMNS empty), nothing else? Never accepts rounding. */
export function mergeGraphStateAddedColumnsOnly(saved: string, live: string): boolean {
  let a: unknown, b: unknown
  try { a = JSON.parse(saved); b = JSON.parse(live) } catch { return false }
  if (!isRecord(a) || !isRecord(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length || keys.some((key) => !Object.hasOwn(b, key))) return false
  return keys.every((key) => {
    const savedEntry = a[key], liveEntry = b[key]
    if (!Array.isArray(savedEntry) || !Array.isArray(liveEntry) || savedEntry.length !== 2 || liveEntry.length !== 2) return false
    if (same(savedEntry, liveEntry)) return true
    const projected = same(savedEntry[0], liveEntry[0]) ? null : projectGraphEntryOntoSaved(savedEntry, liveEntry)
    return projected !== null && same(savedEntry, projected)
  })
}

/** True when `live` is `saved` stored to 4 places and is not `saved` itself. Both must be numbers: NULL is never rounding. */
function isCostRounding(saved: unknown, live: unknown): boolean {
  return isCostRoundingOf(saved, live)
}

/** The plain merge fingerprint (a JSON object of row arrays): do the two differ only by 0313 cost rounding? */
export function mergeFingerprintDiffersOnlyByCostRounding(saved: string, live: string): boolean {
  let a: unknown, b: unknown
  try { a = JSON.parse(saved); b = JSON.parse(live) } catch { return false }
  if (!isRecord(a) || !isRecord(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length || keys.some((key) => !Object.hasOwn(b, key))) return false
  for (const key of keys) {
    const columns = COST_COLUMNS[key]
    // A column added since the receipt was saved is not a difference (RECEIPT_STATE_COLUMNS says which must be empty).
    const savedRows = a[key], liveRows = projectFingerprintEntryOntoSaved(a[key], b[key])
    if (!columns) { if (!same(savedRows, liveRows)) return false; continue }
    if (!Array.isArray(savedRows) || !Array.isArray(liveRows) || savedRows.length !== liveRows.length) return false
    for (let index = 0; index < savedRows.length; index += 1) {
      const savedRow = savedRows[index], liveRow = liveRows[index]
      if (!isRecord(savedRow) || !isRecord(liveRow)) return false
      const fields = Object.keys(savedRow)
      if (fields.length !== Object.keys(liveRow).length || fields.some((field) => !Object.hasOwn(liveRow, field))) return false
      for (const field of fields) {
        if (same(savedRow[field], liveRow[field])) continue
        if (!(columns.includes(field) && isCostRounding(savedRow[field], liveRow[field]))) return false
      }
    }
  }
  return true
}

const GRAPH_GROUP_SIZE = 15

/**
 * The product revision bumps migration 0313 makes to a product whose cost it rounded: its first UPDATE of the row (the four cost columns) bumps once,
 * and its second UPDATE (cost_price_usd and purchase_price_usd, 0313's recompute) bumps once more for a product with a USD cost column in the repair set.
 */
export const revisionBumps = (usdColumnRounded: boolean): number => (usdColumnRounded ? 2 : 1)

/**
 * The merge graph receipt text (mergeReplayGraphSql): { "<read key>": [ [column names], [ row, ... ] ] }, each row an array of groups of up to 15
 * cells and each cell [typeof, value] with a real written as its 17-digit text. Returns, for each product whose cost 0313 rounded, the number of product
 * revision bumps 0313 made to it (see revisionBumps), when the two texts differ only by 0313 cost rounding (an empty map when they are identical),
 * else null.
 *
 * 0313's own UPDATEs of a product row fire the product revision trigger (0124): the receipt's revision of a rounded product is higher than saved by
 * exactly the bumps 0313 made, and every other product's revision is unchanged. Any other revision difference refuses (a no-op UPDATE, an A-B-A edit,
 * a change in a table the graph does not read).
 */
export function mergeGraphStateCostRounding(saved: string, live: string): Map<string, number> | null {
  let a: unknown, b: unknown
  try { a = JSON.parse(saved); b = JSON.parse(live) } catch { return null }
  if (!isRecord(a) || !isRecord(b)) return null
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length || keys.some((key) => !Object.hasOwn(b, key))) return null
  // product id -> whether a USD cost column (cost_price_usd, purchase_price_usd) was among the rounded cells
  const roundedColumns = new Map<string, boolean>()
  let revisions: { saved: unknown; live: unknown } | null = null
  for (const key of keys) {
    const savedEntry = a[key]
    const liveRaw = b[key]
    if (!Array.isArray(savedEntry) || !Array.isArray(liveRaw) || savedEntry.length !== 2 || liveRaw.length !== 2) return null
    let liveEntry: unknown[] = liveRaw
    const columns = savedEntry[0]
    if (!Array.isArray(columns)) return null
    // A column added since the receipt was saved is projected away; the rest of the comparison is unchanged (RECEIPT_STATE_COLUMNS).
    if (!same(columns, liveEntry[0])) {
      const projected = projectGraphEntryOntoSaved(savedEntry, liveEntry)
      if (!projected) return null
      liveEntry = projected
    }
    const base = key.split(':')[0]
    const costColumns = COST_COLUMNS[base]
    const savedRows = savedEntry[1], liveRows = liveEntry[1]
    if (!Array.isArray(savedRows) || !Array.isArray(liveRows) || savedRows.length !== liveRows.length) return null
    if (base === 'graphRevisions') { revisions = { saved: savedRows, live: liveRows }; continue }
    for (let index = 0; index < savedRows.length; index += 1) {
      if (same(savedRows[index], liveRows[index])) continue
      if (!costColumns) return null
      const savedGroups = savedRows[index], liveGroups = liveRows[index]
      if (!Array.isArray(savedGroups) || !Array.isArray(liveGroups) || savedGroups.length !== liveGroups.length) return null
      for (let group = 0; group < savedGroups.length; group += 1) {
        const savedCells = savedGroups[group], liveCells = liveGroups[group]
        if (!Array.isArray(savedCells) || !Array.isArray(liveCells) || savedCells.length !== liveCells.length) return null
        for (let cell = 0; cell < savedCells.length; cell += 1) {
          if (same(savedCells[cell], liveCells[cell])) continue
          const column = columns[group * GRAPH_GROUP_SIZE + cell]
          const savedCell = savedCells[cell], liveCell = liveCells[cell]
          if (typeof column !== 'string' || !costColumns.includes(column) || !Array.isArray(savedCell) || !Array.isArray(liveCell)) return null
          // A long cost is a real. The live cost is a real or, when it rounded to a whole number, an integer.
          if (savedCell[0] !== 'real' || (liveCell[0] !== 'real' && liveCell[0] !== 'integer')) return null
          if (!isCostRounding(Number(savedCell[1]), Number(liveCell[1]))) return null
          if (base === 'products') {
            const idColumn = columns.indexOf('id')
            const idCell = idColumn < 0 ? null : (savedGroups[Math.floor(idColumn / GRAPH_GROUP_SIZE)] as unknown[] | undefined)?.[idColumn % GRAPH_GROUP_SIZE]
            if (!Array.isArray(idCell)) return null
            roundedColumns.set(String(idCell[1]), roundedColumns.get(String(idCell[1])) === true || column === 'cost_price_usd' || column === 'purchase_price_usd')
          }
        }
      }
    }
  }
  const rounded = new Map<string, number>([...roundedColumns].map(([id, usd]) => [id, revisionBumps(usd)]))
  if (revisions) {
    const savedRows = revisions.saved as unknown[], liveRows = revisions.live as unknown[]
    const flat = (row: unknown): unknown[] | null => Array.isArray(row) ? row.flatMap((group) => Array.isArray(group) ? group : []) : null
    for (let index = 0; index < savedRows.length; index += 1) {
      if (same(savedRows[index], liveRows[index]) && !rounded.has(String((flat(savedRows[index]) as unknown[][] | null)?.[1]?.[1]))) continue
      const before = flat(savedRows[index]), after = flat(liveRows[index])
      // graphRevisions columns: entity_type, entity_key, revision.
      const cells = (row: unknown[] | null) => row && row.length === 3 && row.every(Array.isArray) ? row as unknown[][] : null
      const x = cells(before), y = cells(after)
      if (!x || !y || !same(x[0], y[0]) || !same(x[1], y[1])) return null
      if (x[0][1] !== 'product' && !same(x[2], y[2])) return null
      if (x[0][1] === 'product') {
        if (x[2][0] !== 'integer' || y[2][0] !== 'integer') return null
        if (Number(y[2][1]) - Number(x[2][1]) !== (rounded.get(String(x[1][1])) ?? 0)) return null
      }
    }
  }
  return rounded
}

export const mergeGraphStateDiffersOnlyByCostRounding = (saved: string, live: string): boolean => mergeGraphStateCostRounding(saved, live) !== null

/** The live fingerprint (its in-transaction guards pushed to `guards`) equals the saved one, or differs only by a column a deploy's migration added. */
export async function mergeStateFingerprintMatches(
  db: ReturnType<typeof getDb>, reversals: MergeReversal[], saved: string, guards?: AtomicMergeStatement[],
): Promise<boolean> {
  const live = await mergeStateFingerprint(db, reversals, guards)
  return live === saved || mergeFingerprintAddedColumnsOnly(saved, live)
}

async function assertMergeStateUnchanged(
  db: ReturnType<typeof getDb>, reversals: MergeReversal[], expected?: string, transactionGuards?: AtomicMergeStatement[],
): Promise<void> {
  if (reversals.some((reversal) => reversal.fingerprintPending)) {
    throw new UndoConflictError('This merge is missing its completed safety fingerprint, so it cannot be replayed automatically.')
  }
  // Legacy snapshots predate fingerprints; keep them replayable under their
  // existing row-level guards. Every snapshot written by the atomic path has
  // fingerprintPending until a complete expected value is stored.
  if (transactionGuards && !expected) throw new UndoConflictError('This group merge is missing its safety fingerprint.')
  // 0313 rounds a long cost after the merge; that alone is not later activity (mergeFingerprintDiffersOnlyByCostRounding above). The in-transaction guards pushed by
  // mergeStateFingerprint compare the rows just read with the rows at commit, so an accepted rounding is still checked against races.
  const live = expected ? await mergeStateFingerprint(db, reversals, transactionGuards) : ''
  if (expected && live !== expected && !mergeFingerprintDiffersOnlyByCostRounding(expected, live)) {
    throw new UndoConflictError('This merge has later stock or received-date activity, so it can no longer be undone safely.', UNDO_RECORD_CHANGED_CODE)
  }
}

// FX-undo2 (R-undo C11): the LEGACY product.merge / product.merge.bulk undo,
// for snapshots recorded before 357bc6de7 (2026-09-05) and so carrying no
// mergedStateFingerprint (every later recorder stores one, or
// fingerprintPending until it has one, and a redo always does). That undo
// writes ABSOLUTE values -- the keeper's branch stock and folded-into lots from
// their before-images, its prices and its cover -- so it first derives from the
// snapshot what the fold (routes/products.ts foldDuplicateProductInto as it
// stood then) left behind, and proves both products still hold exactly that:
//   * their activity: the discarded row inactive, the keeper active;
//   * every branch_stock row of both: the keeper's before-image plus the
//     discarded row's stock (unless it was written off), none on the other;
//   * every lot the fold touched: its product, its activity where the fold set
//     it, and the per-branch stock of each lot whose stock the snapshot holds;
//   * the keeper's selling and wholesale prices: the higher of the saved
//     before-price and the discarded row's own (resolveMergedPricing);
//   * the keeper's cover, when this actor's undo would restore it.
// A whole-catalog run is undone newest fold first, so each fold's in-batch
// check is derived from the state the folds after it restore. Cost is not
// compared: 0175/0195 re-derive it from lots, as step 8 of the undo does. A
// snapshot that cannot be read this way, or whose undo would also write what
// this derivation does not cover (catalog, barcode, parent links, promotion
// lists, lot allocations -- written only by fingerprinted recorders), is
// refused, never guessed.
type LegacyMergeStock = Map<number, number>

interface LegacyMergeFold {
  keeperId: number
  dupId: number
  moveStock: boolean
  keeperStock: LegacyMergeStock
  dupStock: LegacyMergeStock
  repointed: number[]
  folded: Array<{ dupLot: number; keeperLot: number; dupStock: LegacyMergeStock; keeperStock: LegacyMergeStock }>
  writtenOff: Array<{ lot: number; stock: LegacyMergeStock }>
  // Exactly what the undo writes back (buildMergeReversalStatements step 1).
  prices: { su: number; sk: number; wu?: number; wk?: number } | null
  cover: string | null
}

interface LegacyMergeModel {
  active: Map<number, number>
  stock: Map<number, LegacyMergeStock>
  lots: Map<number, { product: number; active: number | null }>
  lotStock: Map<number, LegacyMergeStock>
  // dupId: the discarded row whose price or cover the fold may have adopted;
  // null once an undo has written the saved value back.
  prices: Map<number, { dupId: number | null; su: number; sk: number; wu?: number; wk?: number }>
  covers: Map<number, { dupId: number | null; before: string | null }>
}

const LEGACY_MERGE_EPSILON = 0.00005

const positiveId = (value: unknown): number | null => {
  const id = Number(value)
  return Number.isInteger(id) && id > 0 ? id : null
}

function legacyMergeStock(rows: unknown): LegacyMergeStock | null {
  if (!Array.isArray(rows)) return null
  const stock: LegacyMergeStock = new Map()
  for (const row of rows) {
    const branchId = positiveId((row as { branch_id?: unknown } | null)?.branch_id)
    const quantity = legacyFiniteNumber((row as { quantity?: unknown } | null)?.quantity)
    if (branchId === null || quantity === null || stock.has(branchId)) return null
    stock.set(branchId, quantity)
  }
  return stock
}

function legacyMergeFold(r: MergeReversal): LegacyMergeFold | null {
  if (!r || typeof r !== 'object') return null
  const keeperId = positiveId(r.keeperId)
  const dupId = positiveId(r.dupId)
  if (keeperId === null || dupId === null || keeperId === dupId) return null
  // Present (or non-empty) only on fingerprinted snapshots; the undo would
  // write them, and nothing below derives what they must match.
  const listed = (value: unknown) => value != null && (!Array.isArray(value) || value.length > 0)
  if (r.keeperCatalogBefore || r.keeperBarcodeBefore !== undefined || r.keeperParentIdBefore != null
    || listed(r.promotionRulesBefore) || listed(r.reparentedChildProductIds)) return null
  const keeperStock = legacyMergeStock(r.keeperStockBefore)
  const dupStock = legacyMergeStock(r.dupStockBefore)
  if (!keeperStock || !dupStock || !Array.isArray(r.repointedBatches) || !Array.isArray(r.foldedBatches)) return null
  const repointed: number[] = []
  for (const batch of r.repointedBatches) {
    const id = positiveId(batch?.id)
    if (id === null) return null
    repointed.push(id)
  }
  const folded: LegacyMergeFold['folded'] = []
  for (const batch of r.foldedBatches) {
    const dupLot = positiveId(batch?.dupBatchId)
    const keeperLot = positiveId(batch?.keeperBatchId)
    const lotDupStock = legacyMergeStock(batch?.dupStockBefore)
    const lotKeeperStock = legacyMergeStock(batch?.keeperStockBefore)
    if (dupLot === null || keeperLot === null || dupLot === keeperLot || !lotDupStock || !lotKeeperStock
      || listed(batch?.saleAllocationIds) || listed(batch?.returnAllocationIds)) return null
    folded.push({ dupLot, keeperLot, dupStock: lotDupStock, keeperStock: lotKeeperStock })
  }
  const writtenOff: LegacyMergeFold['writtenOff'] = []
  if (r.writtenOffBatches != null) {
    if (!Array.isArray(r.writtenOffBatches)) return null
    for (const batch of r.writtenOffBatches) {
      const lot = positiveId(batch?.batchId)
      const stock = legacyMergeStock(batch?.stockBefore)
      if (lot === null || !stock) return null
      writtenOff.push({ lot, stock })
    }
  }
  let prices: LegacyMergeFold['prices'] = null
  const pricing = r.keeperPricingBefore
  if (pricing) {
    if (typeof pricing !== 'object' || Array.isArray(pricing)) return null
    const wholesaleUsd = pricing.wholesale_price_usd ?? pricing.special_price_usd
    const wholesaleKhr = pricing.wholesale_price_khr ?? pricing.special_price_khr
    prices = {
      su: Number(pricing.selling_price_usd) || 0,
      sk: Number(pricing.selling_price_khr) || 0,
      ...(wholesaleUsd !== undefined || wholesaleKhr !== undefined
        ? { wu: Number(wholesaleUsd) || 0, wk: Number(wholesaleKhr) || 0 }
        : {}),
    }
  }
  const cover = r.keeperImagePathBefore ?? null
  if (cover !== null && typeof cover !== 'string') return null
  return {
    keeperId, dupId, moveStock: r.stockDisposition !== 'write_off', keeperStock, dupStock,
    repointed, folded, writtenOff, prices, cover,
  }
}

function legacyMergeFoldLots(fold: LegacyMergeFold): number[] {
  return [...new Set([
    ...fold.repointed,
    ...fold.folded.flatMap((batch) => [batch.dupLot, batch.keeperLot]),
    ...fold.writtenOff.map((batch) => batch.lot),
  ])]
}

const addLegacyMergeStock = (base: LegacyMergeStock, added: LegacyMergeStock): LegacyMergeStock => {
  const sum = new Map(base)
  for (const [branchId, quantity] of added) sum.set(branchId, (sum.get(branchId) ?? 0) + quantity)
  return sum
}

// What the folds left behind, applied in their recorded order (a later fold
// of the same keeper recorded the earlier one's result as its before-image).
function legacyMergeApplied(folds: LegacyMergeFold[]): LegacyMergeModel {
  const model: LegacyMergeModel = {
    active: new Map(), stock: new Map(), lots: new Map(), lotStock: new Map(), prices: new Map(), covers: new Map(),
  }
  for (const fold of folds) {
    model.active.set(fold.dupId, 0)
    model.active.set(fold.keeperId, 1)
    model.stock.set(fold.keeperId, fold.moveStock ? addLegacyMergeStock(fold.keeperStock, fold.dupStock) : new Map(fold.keeperStock))
    model.stock.set(fold.dupId, new Map())
    for (const lot of fold.repointed) model.lots.set(lot, { product: fold.keeperId, active: null })
    for (const batch of fold.folded) {
      model.lots.set(batch.dupLot, { product: fold.dupId, active: 0 })
      model.lotStock.set(batch.dupLot, new Map())
      model.lots.set(batch.keeperLot, { product: fold.keeperId, active: null })
      model.lotStock.set(batch.keeperLot, addLegacyMergeStock(batch.keeperStock, batch.dupStock))
    }
    for (const batch of fold.writtenOff) {
      model.lots.set(batch.lot, { product: fold.dupId, active: 0 })
      model.lotStock.set(batch.lot, new Map())
    }
    if (fold.prices) model.prices.set(fold.keeperId, { dupId: fold.dupId, ...fold.prices })
    model.covers.set(fold.keeperId, { dupId: fold.dupId, before: fold.cover })
  }
  return model
}

// The same writes buildMergeReversalStatements makes for one fold.
function legacyMergeUndone(model: LegacyMergeModel, fold: LegacyMergeFold, canChangeProductImages: boolean): void {
  model.active.set(fold.dupId, 1)
  if (fold.prices) model.prices.set(fold.keeperId, { dupId: null, ...fold.prices })
  if (canChangeProductImages) model.covers.set(fold.keeperId, { dupId: null, before: fold.cover })
  const restore = (current: LegacyMergeStock | undefined, dupBefore: LegacyMergeStock, keeperBefore: LegacyMergeStock) => {
    const keeper = new Map(current ?? [])
    for (const branchId of dupBefore.keys()) {
      if (keeperBefore.has(branchId)) keeper.set(branchId, keeperBefore.get(branchId)!)
      else keeper.delete(branchId)
    }
    return keeper
  }
  const putBack = (current: LegacyMergeStock | undefined, before: LegacyMergeStock) => {
    const stock = new Map(current ?? [])
    for (const [branchId, quantity] of before) stock.set(branchId, quantity)
    return stock
  }
  model.stock.set(fold.keeperId, restore(model.stock.get(fold.keeperId), fold.dupStock, fold.keeperStock))
  model.stock.set(fold.dupId, putBack(model.stock.get(fold.dupId), fold.dupStock))
  for (const lot of fold.repointed) model.lots.set(lot, { product: fold.dupId, active: model.lots.get(lot)?.active ?? null })
  for (const batch of fold.folded) {
    model.lots.set(batch.dupLot, { product: fold.dupId, active: 1 })
    model.lotStock.set(batch.keeperLot, restore(model.lotStock.get(batch.keeperLot), batch.dupStock, batch.keeperStock))
    model.lotStock.set(batch.dupLot, putBack(model.lotStock.get(batch.dupLot), batch.dupStock))
  }
  for (const batch of fold.writtenOff) {
    model.lots.set(batch.lot, { product: fold.dupId, active: 1 })
    model.lotStock.set(batch.lot, putBack(model.lotStock.get(batch.lot), batch.stock))
  }
}

// The model, for these products and lots, as one boolean SQL expression over
// JSON lists (a fixed number of bound values, whatever the size of the run).
// Stock is compared as non-zero quantities, so a zero row and no row agree.
function legacyMergeExpectation(
  model: LegacyMergeModel, productIds: number[], lotIds: number[], canChangeProductImages: boolean,
): { sql: string; params: Record<string, unknown> } {
  const nonZero = (quantity: number) => Math.abs(quantity) >= LEGACY_MERGE_EPSILON
  const products = productIds.filter((id) => model.active.has(id)).map((id) => ({ id, a: model.active.get(id) }))
  const stock = products.flatMap(({ id }) => [...(model.stock.get(id) ?? [])]
    .filter(([, quantity]) => nonZero(quantity)).map(([branchId, quantity]) => ({ p: id, b: branchId, q: quantity })))
  const lots = lotIds.filter((id) => model.lots.has(id))
    .map((id) => ({ id, p: model.lots.get(id)!.product, a: model.lots.get(id)!.active }))
  const stockLots = lotIds.filter((id) => model.lotStock.has(id))
  const lotStock = stockLots.flatMap((id) => [...model.lotStock.get(id)!]
    .filter(([, quantity]) => nonZero(quantity)).map(([branchId, quantity]) => ({ l: id, b: branchId, q: quantity })))
  const prices = productIds.filter((id) => model.prices.has(id)).map((id) => {
    const { dupId, ...values } = model.prices.get(id)!
    return { k: id, d: dupId, ...values }
  })
  const covers = canChangeProductImages
    ? productIds.filter((id) => model.covers.has(id)).map((id) => ({ k: id, d: model.covers.get(id)!.dupId, before: model.covers.get(id)!.before }))
    : []
  // resolveMergedPricing: the higher of the two rows, a blank row skipped.
  const merged = (column: string, key: string) => `(CASE WHEN d.id IS NULL OR d.${column} IS NULL OR d.${column} = ''
      THEN json_extract(e.value, '$.${key}') ELSE MAX(json_extract(e.value, '$.${key}'), CAST(d.${column} AS REAL)) END)`
  const priceDiffers = (column: string, key: string) => `ABS(COALESCE(k.${column}, 0) - ${merged(column, key)}) >= @epsilon`
  return {
    sql: `(NOT EXISTS (SELECT 1 FROM json_each(@products) e LEFT JOIN products p ON p.id = json_extract(e.value, '$.id')
        WHERE p.id IS NULL OR COALESCE(p.is_active, 0) <> json_extract(e.value, '$.a'))
      AND NOT EXISTS (SELECT 1 FROM json_each(@stock) e
        WHERE ABS(COALESCE((SELECT SUM(bs.quantity) FROM branch_stock bs WHERE bs.product_id = json_extract(e.value, '$.p')
          AND bs.branch_id = json_extract(e.value, '$.b')), 0) - json_extract(e.value, '$.q')) >= @epsilon)
      AND NOT EXISTS (SELECT 1 FROM branch_stock bs
        WHERE bs.product_id IN (SELECT json_extract(value, '$.id') FROM json_each(@products))
          AND ABS(COALESCE(bs.quantity, 0)) >= @epsilon
          AND NOT EXISTS (SELECT 1 FROM json_each(@stock) e
            WHERE json_extract(e.value, '$.p') = bs.product_id AND json_extract(e.value, '$.b') = bs.branch_id))
      AND NOT EXISTS (SELECT 1 FROM json_each(@lots) e LEFT JOIN product_batches pb ON pb.id = json_extract(e.value, '$.id')
        WHERE pb.id IS NULL OR pb.variant_product_id IS NOT json_extract(e.value, '$.p')
          OR (json_extract(e.value, '$.a') IS NOT NULL AND COALESCE(pb.is_active, 0) <> json_extract(e.value, '$.a')))
      AND NOT EXISTS (SELECT 1 FROM json_each(@lotStock) e
        WHERE ABS(COALESCE((SELECT SUM(bbs.quantity) FROM branch_batch_stock bbs WHERE bbs.batch_id = json_extract(e.value, '$.l')
          AND bbs.branch_id = json_extract(e.value, '$.b')), 0) - json_extract(e.value, '$.q')) >= @epsilon)
      AND NOT EXISTS (SELECT 1 FROM branch_batch_stock bbs
        WHERE bbs.batch_id IN (SELECT value FROM json_each(@stockLots))
          AND ABS(COALESCE(bbs.quantity, 0)) >= @epsilon
          AND NOT EXISTS (SELECT 1 FROM json_each(@lotStock) e
            WHERE json_extract(e.value, '$.l') = bbs.batch_id AND json_extract(e.value, '$.b') = bbs.branch_id))
      AND NOT EXISTS (SELECT 1 FROM json_each(@prices) e JOIN products k ON k.id = json_extract(e.value, '$.k')
        LEFT JOIN products d ON d.id = json_extract(e.value, '$.d')
        WHERE ${priceDiffers('selling_price_usd', 'su')} OR ${priceDiffers('selling_price_khr', 'sk')}
          OR (json_extract(e.value, '$.wu') IS NOT NULL AND ${priceDiffers('wholesale_price_usd', 'wu')})
          OR (json_extract(e.value, '$.wk') IS NOT NULL AND ${priceDiffers('wholesale_price_khr', 'wk')}))
      AND NOT EXISTS (SELECT 1 FROM json_each(@covers) e JOIN products k ON k.id = json_extract(e.value, '$.k')
        LEFT JOIN products d ON d.id = json_extract(e.value, '$.d')
        WHERE COALESCE(k.image_path, '') IS NOT COALESCE(CASE
            WHEN COALESCE(json_extract(e.value, '$.before'), '') <> '' THEN json_extract(e.value, '$.before')
            WHEN COALESCE(d.image_path, '') <> '' THEN d.image_path
            ELSE json_extract(e.value, '$.before') END, '')))`,
    params: {
      products: JSON.stringify(products),
      stock: JSON.stringify(stock),
      lots: JSON.stringify(lots),
      lotStock: JSON.stringify(lotStock),
      stockLots: JSON.stringify(stockLots),
      prices: JSON.stringify(prices),
      covers: JSON.stringify(covers),
      epsilon: LEGACY_MERGE_EPSILON,
    },
  }
}

// Checks the derived state of the whole run now, and returns one in-batch
// twin per fold (index = the fold's position) that aborts that fold's undo
// batch through a malformed JSON path if its products change in between. Only
// for a snapshot without a fingerprint (undoSavedMerge).
async function assertLegacyMergeUnchanged(
  db: ReturnType<typeof getDb>, reversals: MergeReversal[], canChangeProductImages: boolean,
): Promise<AtomicMergeStatement[]> {
  const folds: LegacyMergeFold[] = []
  for (const reversal of reversals) {
    const fold = legacyMergeFold(reversal)
    if (!fold) {
      throw new UndoConflictError('This merge was saved without the details needed to check the two products are unchanged, so it cannot be undone safely. Nothing was changed.', UNDO_RECORD_CHANGED_CODE)
    }
    folds.push(fold)
  }
  const model = legacyMergeApplied(folds)
  const whole = legacyMergeExpectation(
    model,
    [...new Set(folds.flatMap((fold) => [fold.keeperId, fold.dupId]))],
    [...new Set(folds.flatMap(legacyMergeFoldLots))],
    canChangeProductImages,
  )
  const row = await db.prepare(`SELECT CASE WHEN ${whole.sql} THEN 1 ELSE 0 END AS ok`).get<{ ok: number }>(whole.params)
  if (Number(row?.ok) !== 1) {
    throw new UndoConflictError('These products changed after the merge (stock, received dates, prices or cover image), so it can no longer be undone safely. Nothing was changed.', UNDO_RECORD_CHANGED_CODE)
  }
  const guards: AtomicMergeStatement[] = new Array(folds.length)
  for (let i = folds.length - 1; i >= 0; i--) {
    const fold = folds[i]
    const scoped = legacyMergeExpectation(model, [fold.keeperId, fold.dupId], legacyMergeFoldLots(fold), canChangeProductImages)
    guards[i] = {
      sql: `SELECT CASE WHEN ${scoped.sql} THEN 1 ELSE json_extract('[1]', '$[product_merge_changed]') END AS product_merge_guard`,
      params: scoped.params,
    }
    legacyMergeUndone(model, fold, canChangeProductImages)
  }
  return guards
}

async function saleStateFingerprint(db: ReturnType<typeof getDb>, saleId: number): Promise<string> {
  const sale = await db.prepare('SELECT * FROM sales WHERE id = ?').get<Record<string, unknown>>([saleId])
  const lines = await db.prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id').all<Record<string, unknown>>([saleId])
  const amendmentHead = await db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM sale_amendments WHERE sale_id = ?').get<{ id: number }>([saleId])
  return JSON.stringify({ sale, lines, amendmentHeadId: Number(amendmentHead?.id) || 0 })
}

export function sameSaleStateFingerprint(currentJson: string, expectedJson: string): boolean {
  if (currentJson === expectedJson) return true
  try {
    const current = JSON.parse(currentJson), expected = JSON.parse(expectedJson)
    if (!current?.sale || !expected?.sale || !samePrecisionCompatibleState(current.sale,expected.sale)) return false
    // Only absent legacy pricing provenance may project a newly added NULL.
    // Non-NULL provenance and all other line fields remain exact conflicts.
    if (!Array.isArray(current.lines) || !Array.isArray(expected.lines) || current.lines.length!==expected.lines.length) return false
    const lines=current.lines.map((row:Record<string,unknown>,index:number)=>{
      if (Object.prototype.hasOwnProperty.call(expected.lines[index],'pricing_snapshot_json')) return row
      if (row.pricing_snapshot_json!==null) return row
      const legacy={...row}; delete legacy.pricing_snapshot_json; return legacy
    })
    return JSON.stringify({ ...current, sale: expected.sale, lines }) === expectedJson
  } catch { return false }
}

// FX-undo2 (R-undo C10): the LEGACY sale.add_items replay, for snapshots the
// old POST /sales/:id/items recorded on 2026-09-04..05 before the atomic path
// (no operation id, no sale revision; the oldest without saleStateFingerprint
// either). Both directions write ABSOLUTE values -- an undo restores
// moneyBefore, a redo restores moneyAfter -- so each first proves the sale is
// still exactly as the other direction left it, derived from the snapshot:
//   undo: the money columns equal moneyAfter, every recorded line is still on
//         the sale as recorded, and the lines sum to moneyAfter's subtotal
//         (that route summed the subtotal from the sale's own lines);
//   redo: the money columns equal moneyBefore, no recorded line is on the
//         sale, and its lines sum to moneyAfter's subtotal less the recorded
//         lines this redo adds back.
// A snapshot too incomplete to derive that from is refused, never guessed.
const LEGACY_ADD_ITEMS_REQUIRED_MONEY = ['subtotal_usd', 'subtotal_khr', 'total_usd', 'total_khr', 'change_usd', 'change_khr']
// Optional keys saleMoneyUpdateStatement also writes when a snapshot has them.
const LEGACY_ADD_ITEMS_OPTIONAL_MONEY = ['exchange_rate', 'money_precision_version', 'calculated_total_usd', 'rounding_adjustment_usd',
  'change_is_actual', 'change_exchange_rate', 'discount_khr', 'tax_usd', 'tax_khr', 'delivery_fee_khr', 'membership_discount_khr']
const LEGACY_ADD_ITEMS_EPSILON = 0.00005
// The legacy subtotal was round2(existing lines + round2(added lines)).
const LEGACY_ADD_ITEMS_SUM_TOLERANCE = 0.0101

function legacyFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function legacySaleAddItemsExpectation(
  reversal: SaleAddItemsReversal, direction: 'undo' | 'redo',
): { sql: string; params: Record<string, unknown> } | null {
  const saleId = Number(reversal?.saleId)
  const money = (direction === 'undo' ? reversal?.moneyAfter : reversal?.moneyBefore) as unknown as Record<string, unknown> | undefined
  const subtotalAfter = legacyFiniteNumber(reversal?.moneyAfter?.subtotal_usd)
  const lines = Array.isArray(reversal?.lines) ? reversal.lines : []
  if (!Number.isInteger(saleId) || saleId <= 0 || !money || typeof money !== 'object' || subtotalAfter === null || !lines.length) return null
  const params: Record<string, unknown> = { saleId, epsilon: LEGACY_ADD_ITEMS_EPSILON, sumTolerance: LEGACY_ADD_ITEMS_SUM_TOLERANCE }
  const moneyTerms: string[] = []
  for (const column of [...LEGACY_ADD_ITEMS_REQUIRED_MONEY, ...LEGACY_ADD_ITEMS_OPTIONAL_MONEY]) {
    const present = Object.prototype.hasOwnProperty.call(money, column)
    const value = present ? legacyFiniteNumber(money[column]) : null
    if (LEGACY_ADD_ITEMS_REQUIRED_MONEY.includes(column) ? value === null : present && value === null && money[column] !== null) return null
    if (!present) continue
    params[`m_${column}`] = value
    moneyTerms.push(`ABS(COALESCE(s.${column}, 0) - COALESCE(@m_${column}, 0)) < @epsilon`)
  }
  const recorded: Array<{ id: number; productId: number; quantity: number; total: number }> = []
  let recordedTotal = 0
  for (const line of lines) {
    const id = Number(line?.saleItemId)
    const productId = Number(line?.productId)
    const quantity = legacyFiniteNumber(line?.quantity)
    const total = legacyFiniteNumber(line?.lineTotalUsd)
    if (!Number.isInteger(id) || id <= 0 || recorded.some((r) => r.id === id)
      || !Number.isInteger(productId) || productId <= 0 || quantity === null || total === null) return null
    recorded.push({ id, productId, quantity, total })
    recordedTotal += total
  }
  params.lines = JSON.stringify(recorded)
  params.lineSum = direction === 'undo' ? subtotalAfter : subtotalAfter - recordedTotal
  let lineTerm: string
  if (direction === 'undo') {
    params.lineCount = recorded.length
    lineTerm = `(SELECT COUNT(*) FROM json_each(@lines) j JOIN sale_items si ON si.id = json_extract(j.value, '$.id')
        WHERE si.sale_id = @saleId AND si.product_id = json_extract(j.value, '$.productId')
          AND ABS(COALESCE(si.quantity, 0) - json_extract(j.value, '$.quantity')) < @epsilon
          AND ABS(COALESCE(si.total_usd, 0) - json_extract(j.value, '$.total')) < @epsilon) = @lineCount`
  } else {
    lineTerm = `NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = @saleId
        AND si.id IN (SELECT json_extract(value, '$.id') FROM json_each(@lines)))`
  }
  return {
    sql: `(EXISTS (SELECT 1 FROM sales s WHERE s.id = @saleId AND ${moneyTerms.join(' AND ')})
      AND ${lineTerm}
      AND ABS((SELECT COALESCE(SUM(total_usd), 0) FROM sale_items WHERE sale_id = @saleId) - @lineSum) <= @sumTolerance)`,
    params,
  }
}

// Checks the derived state now and returns its in-batch twin, which aborts the
// replay's whole batch through a malformed JSON path (the supplier.backfill
// guard mechanism) if the sale changes between this check and the write.
async function assertLegacySaleAddItemsUnchanged(
  db: ReturnType<typeof getDb>, reversal: SaleAddItemsReversal, direction: 'undo' | 'redo',
): Promise<{ sql: string; params: Record<string, unknown> }> {
  const verb = direction === 'undo' ? 'undone' : 'redone'
  const expectation = legacySaleAddItemsExpectation(reversal, direction)
  if (!expectation) {
    throw new UndoConflictError(`These added items were saved without the totals needed to check the sale is unchanged, so they cannot be ${verb} safely. Nothing was changed.`, UNDO_RECORD_CHANGED_CODE)
  }
  const row = await db.prepare(`SELECT CASE WHEN ${expectation.sql} THEN 1 ELSE 0 END AS ok`).get<{ ok: number }>(expectation.params)
  if (Number(row?.ok) !== 1) {
    throw new UndoConflictError(direction === 'undo'
      ? 'This sale was edited after the items were added, so this can no longer be undone safely.'
      : 'This sale was edited after these items were removed, so they can no longer be added back safely. Nothing was changed.', UNDO_RECORD_CHANGED_CODE)
  }
  return {
    sql: `SELECT CASE WHEN ${expectation.sql} THEN 1 ELSE json_extract('[1]', '$[sale_add_items_changed]') END AS sale_add_items_guard`,
    params: expectation.params,
  }
}

function legacySaleAddItemsRaceError(error: unknown, direction: 'undo' | 'redo'): unknown {
  const activeGuard = productStockGuardError(error)
  if (activeGuard) return activeGuard
  return /JSON path error|sale_add_items_changed/i.test(String((error as Error)?.message ?? error))
    ? new UndoConflictError(`This sale changed while the added items were being ${direction === 'undo' ? 'removed' : 'added back'}. Nothing was changed.`, UNDO_RECORD_CHANGED_CODE)
    : error
}

type AtomicSaleAddItemsReversal = SaleAddItemsReversal & {
  operationId?: unknown
  saleStateRevision?: unknown
}

type ReplayStatement = { sql: string; params: Record<string, unknown> }

function saleAddItemsAuditStatement(
  user: SessionUser,
  saleId: number,
  direction: 'undo' | 'redo',
  operationId: string,
  lineCount: number,
): ReplayStatement {
  const details = JSON.stringify({ via: 'undo_applier', applier: SALE_ADD_ITEMS_ACTION_KIND, operation_id: operationId, lines: lineCount })
  return {
    sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
          VALUES(@userId,@userName,@action,'sale',@saleId,@details,'sale',@saleId,@details)`,
    params: {
      userId: user.id,
      userName: actorSnapshot(user),
      action: direction === 'undo' ? 'action_undo' : 'action_redo',
      saleId,
      details,
    },
  }
}

function salePrecisionLedgerFields(value: Record<string,unknown>): Record<string,unknown> {
  return Object.fromEntries(['money_precision_version','calculated_total_usd','rounding_adjustment_usd','sale_status']
    .filter(key => Object.prototype.hasOwnProperty.call(value,key)).map(key => [key,value[key]]))
}

async function replayAtomicSaleAddItems(
  db: ReturnType<typeof getDb>,
  reversal: AtomicSaleAddItemsReversal,
  snapshotId: number,
  snapshotStatus: string,
  payload: Record<string, unknown>,
  ctx: UndoApplierContext,
): Promise<void> {
  if (!ctx.user || !Number.isSafeInteger(ctx.historyId) || !Number.isSafeInteger(ctx.generation) || Number(ctx.generation) < 0) {
    throw new UndoConflictError('Refresh history before replaying these added items.', UNDO_HISTORY_STALE_CODE)
  }
  const user = ctx.user
  if (typeof reversal.saleStateRevision !== 'number' || !Number.isSafeInteger(reversal.saleStateRevision) || reversal.saleStateRevision < 0) {
    throw new UndoConflictError('The saved sale revision is invalid.')
  }
  const historyId = Number(ctx.historyId)
  const generation = Number(ctx.generation)
  const operationId = String(payload.operation_id || '')
  if (!operationId || String(reversal.operationId || '') !== operationId || payload.generation !== generation) {
    throw new UndoConflictError('This added-items receipt does not match its history generation.', UNDO_HISTORY_STALE_CODE)
  }
  const saleId = Number(reversal.saleId)
  const expectedRevision = reversal.saleStateRevision
  const operation = await db.prepare(`
    SELECT id,sale_id,history_id,generation,sale_revision FROM sale_mutation_receipts
    WHERE id=? AND mutation_kind='add_items'
  `).get<Record<string, unknown>>([operationId])
  if (!operation || Number(operation.sale_id) !== saleId || Number(operation.history_id) !== historyId
    || Number(operation.generation) !== generation || Number(operation.sale_revision) !== expectedRevision) {
    throw new UndoConflictError('This added-items receipt changed or no longer matches its history.', UNDO_HISTORY_STALE_CODE)
  }
  const revision = await db.prepare('SELECT COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=?),0) AS revision')
    .get<{ revision: number }>([saleId])
  if (Number(revision?.revision) !== expectedRevision) {
    throw new UndoConflictError('This sale was edited after the items were added. Nothing was reversed.', UNDO_RECORD_CHANGED_CODE)
  }

  const currentSale=await db.prepare('SELECT * FROM sales WHERE id=?').get<Record<string,unknown>>([saleId])
  const currentLines=await db.prepare('SELECT * FROM sale_items WHERE sale_id=? ORDER BY id').all<Record<string,unknown>>([saleId])
  if(!currentSale||!currentLines.length)throw new UndoConflictError('The recorded sale basket is unavailable.')
  let lineage:{condition:string;params:Record<string,unknown>}={condition:'1=1',params:{}}
  if(Number(currentSale.money_precision_version)===1||currentLines.every(line=>line.pricing_snapshot_json!=null)){
    try{
      const resolved=await resolveProductMergeLineage(db,saleId,currentLines)
      if(Number(currentSale.money_precision_version)===1)validateCapturedSaleBasket(currentLines,currentSale,resolved.bindings)
      lineage=resolved
    }catch{throw new UndoConflictError('Recorded product merge evidence changed. Nothing was reversed.', UNDO_RECORD_CHANGED_CODE)}
  }
  const currentHeaderJson=JSON.stringify(currentSale),currentLinesJson=JSON.stringify(currentLines)
  // An ordinary basket (header + lines up to 500,000 bytes, the size the old code accepted) keeps the single one-parameter guard it always had.
  const inlineBasket=new TextEncoder().encode(currentHeaderJson+currentLinesJson).byteLength<=500_000
  const stateKeys=(row:Record<string,unknown>)=>Object.keys(row).map(key=>{
    if(!/^[a-z][a-z0-9_]*$/.test(key))throw new UndoConflictError('The recorded sale basket shape is invalid.')
    return key
  })
  const all=(terms:readonly string[]):string=>{
    if(!terms.length)return '1=1'
    if(terms.length===1)return terms[0]
    const middle=Math.floor(terms.length/2)
    return `(${all(terms.slice(0,middle))} AND ${all(terms.slice(middle))})`
  }
  const basketLineMatch=all(stateKeys(currentLines[0]).map(key=>`current.${key} IS json_extract(expected.value,'$.${key}')`))
  // A larger basket: the header and the line COUNT in the main guard; the lines in groups (each group's JSON stays under STORED_COPY_CHUNK_BYTES,
  // because a 62-line sale's snapshots are 2.6 MB and one parameter above D1's 2,000,000-byte cap fails the whole replay). Every line read
  // must equal a current row and the counts must match, which together prove the same set the single all-lines parameter did.
  const basketCondition=inlineBasket
    ? `EXISTS(SELECT 1 FROM sales current WHERE current.id=@saleId AND ${all(stateKeys(currentSale).map(key=>`current.${key} IS json_extract(@replaySale,'$.${key}')`))})
    AND (SELECT COUNT(*) FROM sale_items WHERE sale_id=@saleId)=json_array_length(@replayLines)
    AND NOT EXISTS(SELECT 1 FROM json_each(@replayLines) expected WHERE NOT EXISTS(SELECT 1 FROM sale_items current WHERE current.sale_id=@saleId
      AND ${basketLineMatch}))`
    : `EXISTS(SELECT 1 FROM sales current WHERE current.id=@saleId AND ${all(stateKeys(currentSale).map(key=>`current.${key} IS json_extract(@replaySale,'$.${key}')`))})
    AND (SELECT COUNT(*) FROM sale_items WHERE sale_id=@saleId)=@replayLineCount`
  const basketLineGuards=inlineBasket?[]:chunkRowsByJsonBytes(currentLines).flatMap(group=>[
    { sql: 'DELETE FROM sale_mutation_guards WHERE id=1', params: {} },
    saleMutationGuard(`NOT EXISTS(SELECT 1 FROM json_each(@replayLines) expected WHERE NOT EXISTS(SELECT 1 FROM sale_items current WHERE current.sale_id=@saleId
      AND ${basketLineMatch}))`, { saleId, replayLines: JSON.stringify(group) }),
  ])

  const lines = reversal.lines || []
  if (!lines.length || lines.length > 25) throw new UndoConflictError('The saved added-items line set is invalid.')
  const guardParams: Record<string, unknown> = {
    operation: operationId,
    history: historyId,
    generation,
    saleId,
    revision: expectedRevision,
    snapshot: snapshotId,
    snapshotStatus: ctx.direction === 'undo' ? 'applied' : 'reversed',
    historyStatus: ctx.direction === 'undo' ? 'undoable' : 'redoable',
    saleStatus: statusBeforeReplay(ctx.direction, reversal),
    replaySale:currentHeaderJson,...(inlineBasket?{replayLines:currentLinesJson}:{replayLineCount:currentLines.length}),...lineage.params,
  }
  const memberGuards: string[] = []
  const lineGuards: string[] = []
  for (const [ordinal, line] of lines.entries()) {
    const lineId = Number(line.saleItemId)
    if (!Number.isSafeInteger(lineId) || lineId <= 0) throw new UndoConflictError('A saved sale line identity is invalid.')
    const key = `line${ordinal}`
    guardParams[key] = lineId
    memberGuards.push(`EXISTS(SELECT 1 FROM sale_mutation_members WHERE operation_id=@operation AND entity_kind='sale_item' AND ordinal=${ordinal} AND entity_id=@${key})`)
    lineGuards.push(ctx.direction === 'undo'
      ? `EXISTS(SELECT 1 FROM sale_items WHERE id=@${key} AND sale_id=@saleId)`
      : `NOT EXISTS(SELECT 1 FROM sale_items WHERE id=@${key})`)
  }
  const expectedSnapshotStatus = ctx.direction === 'undo' ? 'applied' : 'reversed'
  if (snapshotStatus !== expectedSnapshotStatus) throw new UndoConflictError('These added items were already replayed.', UNDO_ALREADY_DONE_CODE)
  const guard = saleMutationGuard(`
    NOT EXISTS(SELECT 1 FROM system_flags WHERE key='maintenance')
    AND EXISTS(
      SELECT 1 FROM sale_mutation_receipts r
      JOIN action_history h ON h.id=r.history_id
      JOIN undo_snapshots s ON s.id=@snapshot
      JOIN sales sale ON sale.id=r.sale_id
      WHERE r.id=@operation AND r.sale_id=@saleId AND r.history_id=@history
        AND r.mutation_kind='add_items' AND r.generation=@generation AND r.sale_revision=@revision
        AND COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=r.sale_id),0)=@revision
        AND h.status=@historyStatus AND s.kind='sale.add_items' AND s.status=@snapshotStatus
        AND sale.sale_status=@saleStatus
        AND json_extract(h.undo_payload,'$.operation_id')=@operation
        AND json_extract(h.redo_payload,'$.operation_id')=@operation
        AND json_extract(h.undo_payload,'$.snapshot_id')=@snapshot
        AND json_extract(h.redo_payload,'$.snapshot_id')=@snapshot
        AND json_extract(h.undo_payload,'$.generation')=@generation
        AND json_extract(h.redo_payload,'$.generation')=@generation
        AND EXISTS(SELECT 1 FROM sale_mutation_members WHERE operation_id=@operation AND entity_kind='undo_snapshot' AND entity_id=@snapshot AND ordinal=0)
    )
    ${[...memberGuards, ...lineGuards].map((predicate) => `AND ${predicate}`).join('\n')}
    AND (${basketCondition}) AND (${lineage.condition})
  `, guardParams)
  const stamp = new Date().toISOString()
  const statements: ReplayStatement[] = [
    { sql: 'DELETE FROM sale_mutation_guards', params: {} },
    { sql: 'DELETE FROM sale_bulk_guards', params: {} },
    guard,
    ...basketLineGuards,
  ]

  if (ctx.direction === 'undo') {
    const removal = planSaleLineRemoval({
      saleId,
      lines,
      reason: `Undo: items added to sale ${reversal.receiptNumber || `#${saleId}`} removed`,
      userId: ctx.user.id,
      userName: actorSnapshot(ctx.user),
    })
    const undoGroupId = crypto.randomUUID()
    statements.push(
      ...removal.statements,
      saleMoneyUpdateStatement(saleId, reversal.moneyBefore),
      ...(reversal.lineMoneyBefore ? chunkRowsByJsonBytes(reversal.lineMoneyBefore).map((group) => saleLineKhrSnapshotStatement(saleId, group)) : []),
      ...lines.map((line) => amendmentEntryStatement({
        ...(hasRecordedSaleMoneyPrecision(reversal.moneyAfter) ? {moneyPrecisionVersion:1 as const,
          before:salePrecisionLedgerFields(reversal.moneyAfter),after:salePrecisionLedgerFields(reversal.moneyBefore)} : {}),
        saleId, kind: 'line_removed', groupId: undoGroupId,
        saleItemId: line.saleItemId, productId: line.productId, productName: line.productName,
        quantityBefore: line.quantity, quantityAfter: 0,
        totalBeforeUsd: reversal.moneyAfter.total_usd, totalAfterUsd: reversal.moneyBefore.total_usd,
        unitsMoved: line.heldUnits, via: 'undo',
        note: `Undo: items added to sale ${reversal.receiptNumber || `#${saleId}`} removed`,
        userId: user.id, userName: actorSnapshot(user),
      })),
    )
  } else {
    const plannedLines = lines.map(plannedLineFromRecord)
    const plan = planSaleLineAddition({
      saleId,
      saleStatus: reversal.saleStatus,
      lines: plannedLines,
      exchangeRate: Number(reversal.moneyAfter.exchange_rate ?? reversal.exchangeRate) || 4100,
      userId: ctx.user.id,
      userName: actorSnapshot(ctx.user),
    })
    const redoGroupId = crypto.randomUUID()
    statements.push(...planUnlottedSaleLineGuards(plan.lines))
    const ordinalByStatement = new Map(plan.saleItemStatementIndexByLine.map((statementIndex, ordinal) => [statementIndex, ordinal]))
    for (const [statementIndex, statement] of plan.statements.entries()) {
      statements.push(statement)
      const ordinal = ordinalByStatement.get(statementIndex)
      if (ordinal !== undefined) statements.push({
        sql: `UPDATE sale_mutation_members SET entity_id=last_insert_rowid()
              WHERE operation_id=@operation AND entity_kind='sale_item' AND ordinal=@ordinal`,
        params: { operation: operationId, ordinal },
      })
    }
    statements.push(
      ...buildOperationAllocationStatements(plan.lines, operationId, stamp),
      saleMoneyUpdateStatement(saleId, reversal.moneyAfter),
      ...(reversal.lineMoneyAfter ? chunkRowsByJsonBytes(reversal.lineMoneyAfter).map((group) => saleLineKhrSnapshotStatement(saleId, group)) : []),
      ...plan.lines.map((line) => amendmentEntryStatement({
        ...(hasRecordedSaleMoneyPrecision(reversal.moneyAfter) ? {moneyPrecisionVersion:1 as const,
          before:salePrecisionLedgerFields(reversal.moneyBefore),after:salePrecisionLedgerFields(reversal.moneyAfter)} : {}),
        saleId, kind: 'line_added', groupId: redoGroupId,
        productId: line.productId, productName: line.productName,
        quantityBefore: 0, quantityAfter: line.quantity,
        totalBeforeUsd: reversal.moneyBefore.total_usd, totalAfterUsd: reversal.moneyAfter.total_usd,
        unitsMoved: -line.heldUnits || 0, via: 'redo',
        note: `Redo: items re-added to sale ${reversal.receiptNumber || `#${saleId}`}`,
        userId: user.id, userName: actorSnapshot(user),
      })),
    )
  }

  let snapshotPayload = 'payload_json'
  if (ctx.direction === 'redo') {
    for (const ordinal of lines.keys()) {
      snapshotPayload = `json_set(${snapshotPayload},'$.lines[${ordinal}].saleItemId',(SELECT entity_id FROM sale_mutation_members WHERE operation_id=@operation AND entity_kind='sale_item' AND ordinal=${ordinal}))`
    }
  }
  snapshotPayload = `json_set(${snapshotPayload},'$.saleStateRevision',COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@saleId),0))`
  const nextGeneration = generation + 1
  statements.push(
    {
      sql: `UPDATE undo_snapshots SET status=@status,payload_json=${snapshotPayload},updated_at=@stamp WHERE id=@snapshot`,
      params: { status: ctx.direction === 'undo' ? 'reversed' : 'applied', stamp, snapshot: snapshotId, operation: operationId, saleId },
    },
    {
      sql: `UPDATE sale_mutation_receipts SET generation=@nextGeneration,
            sale_revision=COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@saleId),0),updated_at=@stamp
            WHERE id=@operation`,
      params: { nextGeneration, saleId, stamp, operation: operationId },
    },
    {
      sql: `UPDATE action_history SET status=@status,last_error=NULL,updated_at=@stamp,
            undo_payload=json_set(undo_payload,'$.generation',@nextGeneration),
            redo_payload=json_set(redo_payload,'$.generation',@nextGeneration)
            WHERE id=@history`,
      params: { status: ctx.direction === 'undo' ? 'redoable' : 'undoable', stamp, nextGeneration, history: historyId },
    },
    saleAddItemsAuditStatement(ctx.user, saleId, ctx.direction, operationId, lines.length),
    { sql: 'DELETE FROM sale_mutation_guards', params: {} },
    { sql: 'DELETE FROM sale_bulk_guards', params: {} },
  )
  try {
    await executeStockTransaction(db, statements, 'retry')
  } catch (error) {
    const activeGuard = productStockGuardError(error)

    if (activeGuard) throw activeGuard

    if (/constraint|guard_value/i.test(String(error))) {
      throw new UndoConflictError('This sale or added-items receipt changed. Nothing was reversed.', UNDO_RECORD_CHANGED_CODE)
    }
    throw error
  }
}

export type AtomicMergeStatement = { sql: string; params?: Record<string, unknown> }
// The caller may carry these directly from the two INSERT results in its
// already-committed atomic batch. Older D1 adapters can omit that metadata;
// finalizeAtomicMergeHistory then retains its operation-id discovery path.
export type AtomicMergeKnownIds = Readonly<{ snapshotId: number; actionHistoryId: number }>

// These statements are appended to the SAME D1 batch as one forward fold.
// If any graph mutation, snapshot, history, or audit insert fails, D1 rolls
// back the whole case. last_insert_rowid() is read immediately after the
// snapshot insert, before another insert can replace it.
export function buildAtomicMergeHistoryStatements(
  user: SessionUser | null,
  reversal: MergeReversal,
  operationId: string,
  auditDetails: Record<string, unknown>,
  receipt?: AtomicMergeGraphReceipt,
): AtomicMergeStatement[] {
  if (reversal.costReviewOutcome && !receipt) throw new Error('A committed merge graph receipt is required.')
  if (!operationId) throw new Error('A merge operation id is required.')
  const stored = { ...reversal, operationId, fingerprintPending: true }
  const keeperName = reversal.keeperName || `#${reversal.keeperId}`
  const dupName = reversal.dupName || `#${reversal.dupId}`
  const actorId = user?.id ?? null
  const actorName = actorSnapshot(user)
  const details = JSON.stringify(auditDetails)
  const reviewPointer = reversal.costReviewOutcome ? ",'merge_version',3,'generation',0" : ''
  return [
    {
      sql: `INSERT INTO undo_snapshots(kind,status,payload_json,created_by_id,created_by_name)
            VALUES('product.merge','applied',${receipt ? `json_set(@payload,'$.costReviewState',${mergeReplayStateSql(receipt.graph)})` : '@payload'},@byId,@byName)`,
      params: { payload: JSON.stringify(stored), byId: actorId, byName: actorName, ...(receipt ? { nextGeneration: 0, direction: 'apply', generation: -1,
        keeper: String(reversal.keeperId), discarded: String(reversal.dupId), ...receipt.graph.params } : {}) },
    },
    {
      sql: `INSERT INTO action_history(scope,entity,entity_id,label,undo_label,redo_label,reversible,status,
              undo_payload,redo_payload,created_by_id,created_by_name)
            VALUES('products','product',@entityId,@label,@undoLabel,@redoLabel,0,'recorded',
              json_object('applier','product.merge','snapshot_id',last_insert_rowid(),'operation_id',@operationId${reviewPointer}),
              json_object('applier','product.merge','snapshot_id',last_insert_rowid(),'operation_id',@operationId${reviewPointer}),
              @byId,@byName)`,
      params: {
        entityId: String(reversal.dupId),
        label: `Merged "${dupName}" into "${keeperName}"`,
        undoLabel: `Undo merge of "${dupName}"`,
        redoLabel: `Redo merge of "${dupName}"`,
        operationId,
        byId: actorId,
        byName: actorName,
      },
    },
    {
      sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
            VALUES(@byId,@byName,'merge_duplicate','product',@entityId,@details,'product',@entityId,@details)`,
      params: { byId: actorId, byName: actorName, entityId: String(reversal.dupId), details },
    },
    ...(receipt ? [{ sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM undo_snapshots WHERE kind='product.merge'
      AND json_extract(payload_json,'$.operationId')=@operationId
      AND length(CAST(json_extract(payload_json,'$.costReviewState.graph_state') AS BLOB))<=131072)
      THEN 1 ELSE json_extract('', '$') END AS merge_cost_graph_size_guard`, params: { operationId } }] : []),
  ]
}

export async function finalizeAtomicMergeHistory(
  env: Env,
  operationId: string,
  reversal: MergeReversal,
  dbOverride?: ReturnType<typeof getDb>,
  knownIds?: AtomicMergeKnownIds,
  preparedGraph?: AtomicMergeGraphReceipt,
): Promise<{
  operationId: string
  committed: true
  snapshotId: number | null
  actionHistoryId: number | null
  historyResolved: boolean
  fingerprintReady: boolean
}> {
  let resolvedSnapshotId: number | null = null
  let resolvedActionHistoryId: number | null = null
  const pending = () => ({
    operationId,
    committed: true as const,
    snapshotId: resolvedSnapshotId,
    actionHistoryId: resolvedActionHistoryId,
    historyResolved: resolvedSnapshotId != null && resolvedActionHistoryId != null,
    fingerprintReady: false,
  })
  try {
    // The graph mutation, snapshot, history and audit were committed in the
    // caller's preceding atomic batch. Every operation below is reconciliation
    // of that durable fact and therefore must never turn a committed case into
    // a reported failure. Reuse the caller's counted adapter when supplied so
    // these reads and the final batch remain inside its request budget.
    const db = dbOverride ?? getDb(env)
    let snapshotId = Number(knownIds?.snapshotId)
    let actionHistoryId = Number(knownIds?.actionHistoryId)
    let mergeVersion = preparedGraph ? 3 : 0
    // A new fold knows both rows are pending because the INSERT statements are
    // fixed immediately above the audit insert. Missing metadata and explicit
    // reconciliation calls still discover and inspect the durable rows.
    if (!Number.isSafeInteger(snapshotId) || snapshotId <= 0 || !Number.isSafeInteger(actionHistoryId) || actionHistoryId <= 0) {
      const history = await db.prepare(`
        SELECT id, reversible, status, CAST(json_extract(undo_payload,'$.snapshot_id') AS INTEGER) AS snapshot_id,json_extract(undo_payload,'$.merge_version') AS merge_version
        FROM action_history
        WHERE json_extract(undo_payload,'$.operation_id')=@operationId
          AND json_extract(undo_payload,'$.applier')='product.merge'
        ORDER BY id DESC LIMIT 1
      `).get<{ id: number; reversible: number; status: string; snapshot_id: number; merge_version: number | null }>({ operationId })
      snapshotId = Number(history?.snapshot_id)
      actionHistoryId = Number(history?.id)
      mergeVersion = Number(history?.merge_version)
      if (!Number.isSafeInteger(snapshotId) || snapshotId <= 0 || !Number.isSafeInteger(actionHistoryId) || actionHistoryId <= 0) {
        return pending()
      }
      resolvedSnapshotId = snapshotId
      resolvedActionHistoryId = actionHistoryId
      const ready = await db.prepare(`
        SELECT CAST(json_extract(payload_json,'$.fingerprintPending') AS INTEGER) AS pending
        FROM undo_snapshots WHERE id=@snapshotId AND kind='product.merge' AND status='applied'
      `).get<{ pending: number | null }>({ snapshotId })
      if (mergeVersion !== 3 && !Object.hasOwn(reversal, 'costReviewOutcome') && Number(ready?.pending) === 0 && Number(history?.reversible) === 1 && history?.status === 'undoable') {
        return { operationId, committed: true, snapshotId, actionHistoryId, historyResolved: true, fingerprintReady: true }
      }
    }
    resolvedSnapshotId = snapshotId
    resolvedActionHistoryId = actionHistoryId
    if (mergeVersion === 3 || Object.hasOwn(reversal, 'costReviewOutcome')) {
      const fingerprintReady = await finalizeMergeCostGraph(db, snapshotId, actionHistoryId, operationId, preparedGraph)
      return { operationId, committed: true, snapshotId, actionHistoryId, historyResolved: true, fingerprintReady }
    }
    const mergedStateFingerprint = await mergeStateFingerprint(db, [reversal])
    const stored = { ...reversal, operationId, fingerprintPending: false, mergedStateFingerprint }
    await db.batch([
      {
        sql: `UPDATE undo_snapshots SET payload_json=@payload,updated_at=CURRENT_TIMESTAMP
              WHERE id=@snapshotId AND kind='product.merge' AND status='applied'
                AND json_extract(payload_json,'$.operationId')=@operationId
                AND json_extract(payload_json,'$.fingerprintPending')=1`,
        params: { payload: JSON.stringify(stored), snapshotId, operationId },
      },
      {
        sql: `UPDATE action_history SET reversible=1,status='undoable',updated_at=CURRENT_TIMESTAMP
              WHERE id=@historyId AND reversible=0 AND status='recorded'
                AND json_extract(undo_payload,'$.operation_id')=@operationId`,
        params: { historyId: actionHistoryId, operationId },
      },
      {
        sql: `SELECT CASE WHEN
                EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@snapshotId AND kind='product.merge' AND status='applied'
                  AND json_extract(payload_json,'$.operationId')=@operationId
                  AND json_extract(payload_json,'$.fingerprintPending')=0)
                AND EXISTS(SELECT 1 FROM action_history WHERE id=@historyId AND reversible=1 AND status='undoable'
                  AND json_extract(undo_payload,'$.operation_id')=@operationId
                  AND json_extract(undo_payload,'$.applier')='product.merge')
              THEN 1 ELSE json_extract('', '$') END AS merge_history_guard`,
        params: { snapshotId, historyId: actionHistoryId, operationId },
      },
    ])
    return { operationId, committed: true, snapshotId, actionHistoryId, historyResolved: true, fingerprintReady: true }
  } catch {
    // The merge and its audit are already durable. Keep the history visibly
    // non-reversible while the explicit pending flag makes undo fail closed;
    // never advertise an Undo control before its fingerprint is complete.
    return pending()
  }
}

// Record a completed merge as an undoable/redoable action: the large reversal
// goes to undo_snapshots, and a small action_history row points at it. Returns
// both ids so the merge endpoint can hand the action id back to the client.
export async function recordMergeUndoSnapshot(
  env: Env,
  user: SessionUser | null,
  reversal: MergeReversal,
): Promise<{ snapshotId: number; actionHistoryId: number }> {
  const db = getDb(env)
  const stored = { ...reversal, mergedStateFingerprint: await mergeStateFingerprint(db, [reversal]) }
  const snap = await db.prepare(`
    INSERT INTO undo_snapshots (kind, status, payload_json, created_by_id, created_by_name)
    VALUES ('product.merge', 'applied', @payload, @byId, @byName)
  `).run({ payload: JSON.stringify(stored), byId: user?.id ?? null, byName: actorSnapshot(user) })
  const snapshotId = Number(snap.lastInsertRowid ?? 0)
  const payload = JSON.stringify({ applier: 'product.merge', snapshot_id: snapshotId })
  const keeperName = reversal.keeperName || `#${reversal.keeperId}`
  const dupName = reversal.dupName || `#${reversal.dupId}`
  const hist = await db.prepare(`
    INSERT INTO action_history (
      scope, entity, entity_id, label, undo_label, redo_label, reversible, status,
      undo_payload, redo_payload, created_by_id, created_by_name
    ) VALUES ('products', 'product', @entityId, @label, @undoLabel, @redoLabel, 1, 'undoable',
              @payload, @payload, @byId, @byName)
  `).run({
    entityId: String(reversal.dupId),
    label: `Merged "${dupName}" into "${keeperName}"`,
    undoLabel: `Undo merge of "${dupName}"`,
    redoLabel: `Redo merge of "${dupName}"`,
    payload,
    byId: user?.id ?? null,
    byName: actorSnapshot(user),
  })
  return { snapshotId, actionHistoryId: Number(hist.lastInsertRowid ?? 0) }
}

// Bulk variant: the whole-catalog POST /merge-duplicates folds MANY duplicates
// (across many keepers) in one run, and the person expects to undo the whole
// cleanup with one click -- not hunt down N separate history rows, and not risk
// undoing them out of order (a later fold in a group folds into batches an
// earlier fold already moved onto the keeper, so the reversals are ORDER-
// DEPENDENT). So the run is recorded as ONE composite action: every per-fold
// reversal, in application order, in a single undo_snapshots row, behind one
// action_history row. Undo replays them in REVERSE; redo re-runs the folds
// FORWARD (see the 'product.merge.bulk' applier). Records nothing (returns
// null) when the run folded nothing, so an empty cleanup leaves no dead row.
export async function recordBulkMergeUndoSnapshot(
  env: Env,
  user: SessionUser | null,
  reversals: MergeReversal[],
): Promise<{ snapshotId: number; actionHistoryId: number } | null> {
  const list = Array.isArray(reversals) ? reversals.filter((r) => r && Number(r.dupId) > 0) : []
  if (!list.length) return null
  const db = getDb(env)
  const mergedStateFingerprint = await mergeStateFingerprint(db, list)
  const snap = await db.prepare(`
    INSERT INTO undo_snapshots (kind, status, payload_json, created_by_id, created_by_name)
    VALUES ('product.merge.bulk', 'applied', @payload, @byId, @byName)
  `).run({ payload: JSON.stringify({ reversals: list, mergedStateFingerprint }), byId: user?.id ?? null, byName: actorSnapshot(user) })
  const snapshotId = Number(snap.lastInsertRowid ?? 0)
  const payload = JSON.stringify({ applier: 'product.merge.bulk', snapshot_id: snapshotId })
  const n = list.length
  const noun = n === 1 ? 'duplicate product' : 'duplicate products'
  const hist = await db.prepare(`
    INSERT INTO action_history (
      scope, entity, entity_id, label, undo_label, redo_label, reversible, status,
      undo_payload, redo_payload, created_by_id, created_by_name
    ) VALUES ('products', 'product', @entityId, @label, @undoLabel, @redoLabel, 1, 'undoable',
              @payload, @payload, @byId, @byName)
  `).run({
    entityId: String(list[0].keeperId),
    label: `Merged ${n} ${noun}`,
    undoLabel: `Undo merge of ${n} ${noun}`,
    redoLabel: `Redo merge of ${n} ${noun}`,
    payload,
    byId: user?.id ?? null,
    byName: actorSnapshot(user),
  })
  return { snapshotId, actionHistoryId: Number(hist.lastInsertRowid ?? 0) }
}

// Restore both products to their exact pre-merge state from the snapshot.
export function mergeKeeperRestoreStatement(r: MergeReversal, canChangeProductImages: boolean) {
  const imageSet = canChangeProductImages ? 'image_path=@path,' : ''
  const catalog = r.keeperCatalogBefore
  const catalogSet = catalog
    ? `category=@category,categories=@categories,brand=@brand,brands=@brands,unit=@unit,unit_normalized=@unitNormalized,brand_compact=@brandCompact,`
    : ''
  // products.name is NOT NULL: a snapshot without a usable name leaves it alone.
  const restoresName = typeof r.keeperNameBefore === 'string'
  const nameSet = restoresName ? 'name=@name,name_normalized=@nameNormalized,' : ''
  return {
    sql: `UPDATE products SET ${imageSet}${r.keeperBarcodeBefore !== undefined ? 'barcode=@barcode,' : ''}${nameSet}${catalogSet}updated_at=CURRENT_TIMESTAMP WHERE id=@keeperId`,
    params: {
      keeperId: Number(r.keeperId),
      ...(canChangeProductImages ? { path: r.keeperImagePathBefore ?? null } : {}),
      ...(r.keeperBarcodeBefore !== undefined ? { barcode: r.keeperBarcodeBefore } : {}),
      ...(restoresName ? { name: r.keeperNameBefore, nameNormalized: r.keeperNameNormalizedBefore ?? null } : {}),
      ...(catalog ? {
        category: catalog.category ?? null,
        categories: catalog.categories ?? null,
        brand: catalog.brand ?? null,
        brands: catalog.brands ?? null,
        unit: catalog.unit ?? null,
        unitNormalized: catalog.unit_normalized ?? null,
        brandCompact: catalog.brand_compact ?? null,
      } : {}),
    },
  }
}

// The set-based reversal of a merge's lot folds: one statement per kind, however many lots were folded (it was about 8 per lot, plus one per
// extra branch). Each statement binds one JSON parameter read with json_each (far below D1's 100 bindings, flat expression depth); the id
// maps are chunked so no parameter or correlated lookup grows with the lot count. ORDER (the B3 order): lots are reactivated first, every
// lot's stock is put back, and only then is a kept lot's own active flag restored: the 0154 stock trigger refuses stock on an inactive lot.
// Tolerant of older snapshots: a fold without the id lists or keeperLotBefore restores nothing for them rather than zeroing a column, and a
// fold recorded with sourceWasActive false (an earlier build of this lane) keeps its source lot inactive.
const UNDO_FOLD_CHUNK = 200
export function mergeFoldReversalStatements(folds: NonNullable<MergeReversal['foldedBatches']>): Array<{ sql: string; params: Record<string, unknown> }> {
  const stmts: Array<{ sql: string; params: Record<string, unknown> }> = []
  const json = (rows: unknown[]) => JSON.stringify(rows)
  const reactivate: number[] = []
  const saleAllocations: Array<{ id: number; dup: number }> = []
  const returnAllocations: Array<{ id: number; dup: number }> = []
  const saleLines: Array<{ id: number; dup: number; keeper: number }> = []
  const returnLines: Array<{ id: number; dup: number; keeper: number }> = []
  const keeperRestore = new Map<string, { batch: number; branch: number; q: number }>()
  const keeperRemove = new Map<string, { batch: number; branch: number }>()
  const dupPut = new Map<string, { batch: number; branch: number; q: number }>()
  const keeperLotRestores = new Map<number, NonNullable<NonNullable<MergeReversal['foldedBatches']>[number]['keeperLotBefore']>>()
  for (const fb of folds) {
    const dup = Number(fb.dupBatchId)
    const keeper = Number(fb.keeperBatchId)
    if (fb.sourceWasActive !== false) reactivate.push(dup)
    for (const id of intIds(fb.saleAllocationIds)) saleAllocations.push({ id, dup })
    for (const id of intIds(fb.returnAllocationIds)) returnAllocations.push({ id, dup })
    for (const id of intIds(fb.saleItemIds)) saleLines.push({ id, dup, keeper })
    for (const id of intIds(fb.returnItemIds)) returnLines.push({ id, dup, keeper })
    const keeperBefore = new Map((fb.keeperStockBefore || []).map((x) => [Number(x.branch_id), Number(x.quantity) || 0]))
    for (const d of (fb.dupStockBefore || [])) {
      const branch = Number(d.branch_id)
      const key = `${keeper}:${branch}`
      if (keeperBefore.has(branch)) { keeperRemove.delete(key); keeperRestore.set(key, { batch: keeper, branch, q: keeperBefore.get(branch)! }) }
      else { keeperRestore.delete(key); keeperRemove.set(key, { batch: keeper, branch }) }
      dupPut.set(`${dup}:${branch}`, { batch: dup, branch, q: Number(d.quantity) || 0 })
    }
    const before = fb.keeperLotBefore
    if (before && typeof before === 'object' && !keeperLotRestores.has(keeper)) keeperLotRestores.set(keeper, before)
  }
  for (const ids of chunk(reactivate, 400)) {
    stmts.push({ sql: 'UPDATE product_batches SET is_active = 1, merge_deactivated_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id IN (SELECT value FROM json_each(@ids))', params: { ids: json(ids) } })
  }
  const lookup = (field: string, column: string) => `(SELECT CAST(json_extract(m.value, '$.${field}') AS INTEGER) FROM json_each(@rows) m WHERE CAST(json_extract(m.value, '$.id') AS INTEGER) = ${column})`
  const rowIds = "SELECT CAST(json_extract(value, '$.id') AS INTEGER) FROM json_each(@rows)"
  for (const part of chunk(saleAllocations, UNDO_FOLD_CHUNK)) stmts.push({ sql: `UPDATE sale_item_batch_allocations SET batch_id = ${lookup('dup', 'sale_item_batch_allocations.id')} WHERE id IN (${rowIds})`, params: { rows: json(part) } })
  for (const part of chunk(returnAllocations, UNDO_FOLD_CHUNK)) stmts.push({ sql: `UPDATE return_item_batch_allocations SET batch_id = ${lookup('dup', 'return_item_batch_allocations.id')} WHERE id IN (${rowIds})`, params: { rows: json(part) } })
  // Guarded by the kept lot id: a line the fold re-pointed goes back; one that has moved on since is left alone.
  for (const part of chunk(saleLines, UNDO_FOLD_CHUNK)) stmts.push({ sql: `UPDATE sale_items SET batch_id = ${lookup('dup', 'sale_items.id')} WHERE id IN (${rowIds}) AND batch_id = ${lookup('keeper', 'sale_items.id')}`, params: { rows: json(part) } })
  for (const part of chunk(returnLines, UNDO_FOLD_CHUNK)) stmts.push({ sql: `UPDATE return_items SET batch_id = ${lookup('dup', 'return_items.id')} WHERE id IN (${rowIds}) AND batch_id = ${lookup('keeper', 'return_items.id')}`, params: { rows: json(part) } })
  // Stock: the kept lots' branch rows back to their before-image (or removed when the branch had none), then each source lot's own rows back.
  const pairs = "SELECT CAST(json_extract(value, '$.batch') AS INTEGER), CAST(json_extract(value, '$.branch') AS INTEGER) FROM json_each(@rows)"
  const keeperQuantity = "(SELECT json_extract(m.value, '$.q') FROM json_each(@rows) m WHERE CAST(json_extract(m.value, '$.batch') AS INTEGER) = branch_batch_stock.batch_id AND CAST(json_extract(m.value, '$.branch') AS INTEGER) = branch_batch_stock.branch_id)"
  for (const part of chunk([...keeperRestore.values()], UNDO_FOLD_CHUNK)) stmts.push({ sql: `UPDATE branch_batch_stock SET quantity = ${keeperQuantity}, updated_at = CURRENT_TIMESTAMP WHERE (batch_id, branch_id) IN (${pairs})`, params: { rows: json(part) } })
  for (const part of chunk([...keeperRemove.values()], UNDO_FOLD_CHUNK)) stmts.push({ sql: `DELETE FROM branch_batch_stock WHERE (batch_id, branch_id) IN (${pairs})`, params: { rows: json(part) } })
  for (const part of chunk([...dupPut.values()], UNDO_FOLD_CHUNK)) {
    stmts.push({ sql: `DELETE FROM branch_batch_stock WHERE (batch_id, branch_id) IN (${pairs})`, params: { rows: json(part) } })
    stmts.push({
      sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity, updated_at)
            SELECT CAST(json_extract(value, '$.batch') AS INTEGER), CAST(json_extract(value, '$.branch') AS INTEGER), json_extract(value, '$.q'), CURRENT_TIMESTAMP FROM json_each(@rows) WHERE true`,
      params: { rows: json(part) },
    })
  }
  // The kept lot's own cost, expiry and activity before the fold, once per kept lot, written AFTER every folded lot's stock is back.
  const restoreRows = [...keeperLotRestores].map(([id, before]) => ({
    id,
    cost: roundStoredCost(before.unit_cost_usd),
    expiry: before.expiry_date == null ? null : String(before.expiry_date),
    active: before.is_active == null ? null : Number(before.is_active),
    // Exactly the stamp the lot had (null included). A before-image saved before the stamp was recorded has no key and is stamped now, as it was.
    ...(Object.hasOwn(before, 'updated_at') ? { stamp: before.updated_at == null ? null : String(before.updated_at) } : {}),
  }))
  for (const part of chunk(restoreRows, UNDO_FOLD_CHUNK)) {
    const field = (name: string) => `(SELECT json_extract(m.value, '$.${name}') FROM json_each(@rows) m WHERE CAST(json_extract(m.value, '$.id') AS INTEGER) = product_batches.id)`
    stmts.push({
      sql: `UPDATE product_batches SET unit_cost_usd = ${field('cost')}, expiry_date = ${field('expiry')},
              is_active = COALESCE(${field('active')}, is_active),
              updated_at = CASE WHEN (SELECT json_type(m.value, '$.stamp') FROM json_each(@rows) m WHERE CAST(json_extract(m.value, '$.id') AS INTEGER) = product_batches.id) IS NULL
                THEN CURRENT_TIMESTAMP ELSE ${field('stamp')} END WHERE id IN (${rowIds})`,
      params: { rows: json(part) },
    })
  }
  return stmts
}

async function buildMergeReversalStatements(env: Env, r: MergeReversal, canChangeProductImages = true): Promise<AtomicMergeStatement[]> {
  const db = getDb(env)
  const keeperId = Number(r.keeperId)
  const dupId = Number(r.dupId)
  if (!Number.isInteger(keeperId) || keeperId <= 0 || !Number.isInteger(dupId) || dupId <= 0) {
    throw new Error('This merge cannot be undone: its saved details are missing a product id.')
  }
  const [keeper, dupRow] = await Promise.all([
    db.prepare('SELECT id FROM products WHERE id = ?').get<{ id: number }>([keeperId]),
    db.prepare('SELECT id FROM products WHERE id = ?').get<{ id: number }>([dupId]),
  ])
  if (!keeper) throw new Error('The product this merge kept no longer exists, so the merge cannot be undone.')
  if (!dupRow) throw new Error('The merged-away product record no longer exists, so the merge cannot be undone.')

  const stmts: Array<{ sql: string; params?: Record<string, unknown> }> = []

  // 1. Reactivate the merged-away product; restore keeper's image_path.
  // A snapshot without dupBarcodeBefore (every merge but a Resolve barcode swap) leaves the barcode alone.
  const restoresDupBarcode = r.dupBarcodeBefore !== undefined
  stmts.push({
    sql: `UPDATE products SET is_active = 1, ${restoresDupBarcode ? 'barcode = @dupBarcode, ' : ''}updated_at = CURRENT_TIMESTAMP WHERE id = @dupId`,
    params: { dupId, ...(restoresDupBarcode ? { dupBarcode: r.dupBarcodeBefore } : {}) },
  })
  if (r.editedFrom) {
    // Never two products with one barcode: if another took the old one since, say so and change nothing.
    const oldBarcode = String(r.editedFrom.barcode ?? '').trim()
    const taken = oldBarcode ? await db.prepare('SELECT name FROM products WHERE is_active = 1 AND TRIM(barcode) = ? AND id NOT IN (?, ?) LIMIT 1')
      .get<{ name: string | null }>([oldBarcode, dupId, keeperId]) : null
    if (taken) throw new UndoConflictError(`Product "${taken.name}" now has the barcode ${oldBarcode}. Change that barcode first, then Undo.`)
    stmts.push({ sql: 'UPDATE products SET name = @name, barcode = @barcode WHERE id = @dupId', params: { dupId, name: r.editedFrom.name, barcode: r.editedFrom.barcode } })
  }
  stmts.push(mergeKeeperRestoreStatement(r, canChangeProductImages))
  if (r.transferMembers?.length) {
    stmts.push({ sql: 'DROP TRIGGER IF EXISTS transfer_members_immutable_update' })
    for (const side of ['source', 'destination'] as const) {
      const rows = r.transferMembers.filter((member) => member[side]).map((member) => [member.receiptId, member.ordinal])
      if (rows.length) stmts.push({
        sql: `UPDATE transfer_operation_members SET ${side}_product_id = @dupId WHERE ${side}_product_id = @keeperId
              AND EXISTS(SELECT 1 FROM json_each(@rows) j WHERE json_extract(j.value,'$[0]') = receipt_id AND json_extract(j.value,'$[1]') = ordinal)`,
        params: { dupId, keeperId, rows: JSON.stringify(rows) },
      })
    }
    stmts.push({ sql: TRANSFER_MEMBERS_IMMUTABLE_TRIGGER_SQL })
  }
  if (r.keeperPricingBefore) {
    // Cost is restored only when the snapshot recorded it. A pre-Sep-4-2026
    // snapshot has no cost_price_* in its payload, and writing `|| 0` for a
    // missing field would wipe a real cost off the keeper on undo -- so the
    // two columns join the SET list only when they are actually present.
    // Each column is restored exactly as snapshotted, unknown (NULL) included; one the snapshot never recorded is left alone.
    // A snapshot written before the 4-place rule can hold a cost over 4 places; it is restored rounded (nearest, half away from zero).
    const savedCost = (value: number | null | undefined): number | null => roundStoredCost(value)
    const hasUsdCost = r.keeperPricingBefore.cost_price_usd !== undefined
    const hasKhrCost = r.keeperPricingBefore.cost_price_khr !== undefined
    const hasUsdTwin = r.keeperPricingBefore.purchase_price_usd !== undefined
    const hasKhrTwin = r.keeperPricingBefore.purchase_price_khr !== undefined
    const costSet = `${hasUsdCost ? `,
                cost_price_usd = @costUsd` : ''}${hasKhrCost ? `,
                cost_price_khr = @costKhr` : ''}${hasUsdTwin ? `,
                purchase_price_usd = @purchaseUsd` : ''}${hasKhrTwin ? `,
                purchase_price_khr = @purchaseKhr` : ''}`
    const costParams = {
      ...(hasUsdCost ? { costUsd: savedCost(r.keeperPricingBefore.cost_price_usd) } : {}),
      ...(hasKhrCost ? { costKhr: savedCost(r.keeperPricingBefore.cost_price_khr) } : {}),
      ...(hasUsdTwin ? { purchaseUsd: savedCost(r.keeperPricingBefore.purchase_price_usd) } : {}),
      ...(hasKhrTwin ? { purchaseKhr: savedCost(r.keeperPricingBefore.purchase_price_khr) } : {}),
    }
    // The wholesale tier, restored the same conditional way cost is, and for
    // the same reason. Three snapshot vintages reach this line:
    //   * current      -- wholesale_price_usd/khr, restored verbatim.
    //   * pre-S4-32    -- special_price_usd/khr holding the SAME numbers under
    //                     the name migration 0111 retired. Post-0111 those
    //                     values are the wholesale price, so they are read as
    //                     the fallback rather than written back to the dead
    //                     column (which no reader would ever look at again).
    //   * pre-merge-pricing -- neither key. Writing `|| 0` for a missing field
    //                     would wipe a real wholesale price off the keeper on
    //                     undo, which is the exact silent data loss S4-32
    //                     exists to close, so the columns stay out of the SET
    //                     list entirely.
    const wholesaleUsdBefore = r.keeperPricingBefore.wholesale_price_usd ?? r.keeperPricingBefore.special_price_usd
    const wholesaleKhrBefore = r.keeperPricingBefore.wholesale_price_khr ?? r.keeperPricingBefore.special_price_khr
    const hasWholesale = wholesaleUsdBefore !== undefined || wholesaleKhrBefore !== undefined
    const wholesaleSet = hasWholesale
      ? `,
                wholesale_price_usd = @wholesaleUsd,
                wholesale_price_khr = @wholesaleKhr`
      : ''
    const wholesaleParams = hasWholesale
      ? {
        wholesaleUsd: Number(wholesaleUsdBefore) || 0,
        wholesaleKhr: Number(wholesaleKhrBefore) || 0,
      }
      : {}
    stmts.push({
      sql: `UPDATE products
            SET selling_price_usd = @sellingUsd,
                selling_price_khr = @sellingKhr${wholesaleSet}${costSet},
                updated_at = CURRENT_TIMESTAMP
            WHERE id = @keeperId`,
      params: {
        keeperId,
        sellingUsd: Number(r.keeperPricingBefore.selling_price_usd) || 0,
        sellingKhr: Number(r.keeperPricingBefore.selling_price_khr) || 0,
        ...wholesaleParams,
        ...costParams,
      },
    })
  }

  // 2. branch_stock, for exactly the branches the fold touched (the dup's):
  //    the keeper keeps its row and we UPDATE only quantity back (preserving
  //    rfid_confirmed_qty, which delete+reinsert would wipe), or DELETE the row
  //    the fold created for a branch it had none in; the dup's deleted rows are
  //    re-inserted with their captured quantity AND rfid_confirmed_qty.
  const keeperQtyByBranch = new Map((r.keeperStockBefore || []).map((x) => [Number(x.branch_id), Number(x.quantity) || 0]))
  for (const d of (r.dupStockBefore || [])) {
    const b = Number(d.branch_id)
    if (keeperQtyByBranch.has(b)) {
      stmts.push({ sql: 'UPDATE branch_stock SET quantity = @q WHERE product_id = @keeperId AND branch_id = @b', params: { keeperId, b, q: keeperQtyByBranch.get(b) } })
    } else {
      stmts.push({ sql: 'DELETE FROM branch_stock WHERE product_id = @keeperId AND branch_id = @b', params: { keeperId, b } })
    }
    stmts.push({ sql: 'DELETE FROM branch_stock WHERE product_id = @dupId AND branch_id = @b', params: { dupId, b } })
    stmts.push({ sql: 'INSERT INTO branch_stock (product_id, branch_id, quantity, rfid_confirmed_qty) VALUES (@dupId, @b, @q, @rfid)', params: { dupId, b, q: Number(d.quantity) || 0, rfid: Number(d.rfid_confirmed_qty) || 0 } })
  }

  // 3. inventory_movements: delete the fold's adjustment rows (by captured id,
  //    or by the dup-specific reason fragment for a snapshot from before ids
  //    were captured); move the re-parented history back to the dup.
  const adjIds = intIds(r.adjustmentMovementIds)
  if (adjIds.length) {
    for (const grp of chunk(adjIds, 400)) stmts.push({ sql: `DELETE FROM inventory_movements WHERE id IN (${grp.join(',')})` })
  } else if (r.adjustmentMovementMarker) {
    stmts.push({
      sql: `DELETE FROM inventory_movements
            WHERE product_id=@keeperId AND movement_type IN ('adjustment','write_off')
              AND instr(COALESCE(reason, ''), @marker) > 0`,
      params: { keeperId, marker: String(r.adjustmentMovementMarker) },
    })
  } else {
    stmts.push({ sql: `DELETE FROM inventory_movements WHERE product_id = @keeperId AND movement_type = 'adjustment' AND reason LIKE @frag`, params: { keeperId, frag: `%(#${dupId}) into this product%` } })
  }
  for (const grp of chunk(intIds(r.reparentedMovementIds), 400)) {
    stmts.push({ sql: `UPDATE inventory_movements SET product_id = @dupId WHERE id IN (${grp.join(',')})`, params: { dupId } })
  }

  // 4. sale_items back to the dup.
  for (const grp of chunk(intIds(r.reparentedSaleItemIds), 400)) {
    stmts.push({ sql: `UPDATE sale_items SET product_id = @dupId WHERE id IN (${grp.join(',')})`, params: { dupId } })
  }

  // 4b. Every OTHER foreign key the fold moved (return_items, damaged lots,
  //     RFID tags, promotions...). Re-applying a table already covered above is
  //     idempotent, so the two overlapping records cannot conflict. Table and
  //     column names come out of a stored snapshot, so they are checked against
  //     MERGE_REPARENT_TABLES before being interpolated -- never trusted.
  for (const entry of (r.reparentedByTable || [])) {
    const table = String(entry?.table || '')
    const column = String(entry?.column || '')
    if (!MERGE_REPARENT_ALLOWED.has(`${table}.${column}`)) continue
    for (const grp of chunk(intIds(entry?.ids), 400)) {
      stmts.push({ sql: `UPDATE ${table} SET ${column} = @dupId WHERE id IN (${grp.join(',')})`, params: { dupId } })
    }
  }

  // 4c. promotion_rules.product_ids: put back the exact array the fold rewrote.
  //     Restored as the captured STRING, so a rule whose list also carried ids
  //     the fold never touched comes back byte-for-byte rather than
  //     re-serialized.
  for (const rule of (r.promotionRulesBefore || [])) {
    const ruleId = Number(rule?.id)
    if (!Number.isInteger(ruleId) || ruleId <= 0) continue
    stmts.push({
      sql: 'UPDATE promotion_rules SET product_ids = @ids, updated_at = CURRENT_TIMESTAMP WHERE id = @id',
      params: { ids: String(rule?.product_ids ?? '[]'), id: ruleId },
    })
  }

  // 4d. products.parent_id: the children the fold moved onto the keeper go back
  //     onto the discarded row, and a keeper that was itself a child of that row
  //     gets its cleared parent link back.
  for (const grp of chunk(intIds(r.reparentedChildProductIds), 400)) {
    stmts.push({ sql: `UPDATE products SET parent_id = @dupId, updated_at = CURRENT_TIMESTAMP WHERE id IN (${grp.join(',')})`, params: { dupId } })
  }
  if (r.keeperParentIdBefore != null) {
    stmts.push({
      sql: 'UPDATE products SET parent_id = @parentId, updated_at = CURRENT_TIMESTAMP WHERE id = @keeperId',
      params: { keeperId, parentId: Number(r.keeperParentIdBefore) },
    })
  }

  // 4e. A chosen name was synced onto the survivor's history rows; the rows
  //     reparented above are back on the discarded id, so this touches only
  //     the survivor's own.
  const chosenName = r.keeperChoice?.fields?.name
  if (typeof r.keeperNameBefore === 'string' && typeof chosenName === 'string' && chosenName !== r.keeperNameBefore) {
    stmts.push(...productNameSnapshotStatements(keeperId, r.keeperNameBefore))
  }

  // 5. product_images: pull the moved paths off the keeper, restore the dup's
  //    gallery (the fold had deleted every dup image row).
  if (canChangeProductImages) {
    const movedPaths = (r.imagesMovedToKeeper || []).map(String).filter(Boolean)
    for (const grp of chunk(movedPaths, 50)) {
      if (!grp.length) continue
      // sql-bound-params: bounded by construction -- this loop caps each group
      // at 50 image paths, plus keeperId, safely below D1's 100-bind ceiling.
      const placeholders = grp.map((_, i) => `@p${i}`).join(',')
      const params: Record<string, unknown> = { keeperId }
      grp.forEach((p, i) => { params[`p${i}`] = p })
      stmts.push({ sql: `DELETE FROM product_images WHERE product_id = @keeperId AND image_path IN (${placeholders})`, params })
    }
    for (const img of (r.dupImagesBefore || [])) {
      stmts.push({ sql: 'INSERT INTO product_images (product_id, image_path, sort_order) VALUES (@dupId, @path, @order)', params: { dupId, path: String(img.image_path), order: img.sort_order == null ? 0 : Number(img.sort_order) } })
    }
  }

  // 6. product_batches: point the re-pointed batches back at the dup with their
  //    original number; reactivate each folded batch, re-insert its per-branch
  //    stock, and restore the keeper batch's stock for the folded branches.
  // A date that was ever transferred may not change its product; the guard is lifted only when one of these was.
  const movedBack = (r.repointedBatches || []).map((b) => Number(b.id))
  const transferred = movedBack.length ? await db.prepare(`SELECT 1 AS found FROM transfer_operation_members m, json_each(m.allocations_json) a
    WHERE json_extract(a.value,'$.source_batch_id') IN (SELECT value FROM json_each(?)) OR json_extract(a.value,'$.destination_batch_id') IN (SELECT value FROM json_each(?)) LIMIT 1`)
    .get<{ found: number }>([JSON.stringify(movedBack), JSON.stringify(movedBack)]) : null
  if (transferred) stmts.push({ sql: 'DROP TRIGGER IF EXISTS transfer_batch_identity_update' })
  for (const b of (r.repointedBatches || [])) {
    stmts.push({ sql: 'UPDATE product_batches SET variant_product_id = @dupId, batch_number = @num, updated_at = CURRENT_TIMESTAMP WHERE id = @id', params: { dupId, num: b.batchNumber == null ? null : Number(b.batchNumber), id: Number(b.id) } })
    if (typeof b.batchKeyBefore === 'string' && b.batchKeyBefore) {
      stmts.push({ sql: 'UPDATE product_batches SET batch_key = @key WHERE id = @id AND variant_product_id = @dupId', params: { key: b.batchKeyBefore, id: Number(b.id), dupId } })
    }
  }
  if (transferred) stmts.push({ sql: TRANSFER_BATCH_IDENTITY_TRIGGER_SQL })
  // The kept lot's own cost, expiry and activity before the fold, once per kept lot, written AFTER every folded lot's stock is back:
  // a kept lot that was archived goes back to archived only once nothing sits on it (the 0154 stock trigger refuses stock on an
  // inactive lot), and with several discarded lots folded into one kept lot the first restore would otherwise run while a later
  // lot's stock still sat on it. Each fold entry carries the same before-image, so the first one per kept lot is the one used.
  stmts.push(...mergeFoldReversalStatements(r.foldedBatches || []))

  // 6b. WRITE-OFF undo: the discarded row's lots were deactivated in place and
  //     their per-branch stock cleared (nothing was moved onto the keeper), so
  //     reversing is exactly reactivate + re-insert the captured quantities.
  //     The balancing negative inventory_movements rows the write-off wrote are
  //     deleted by step 3 (they were captured into adjustmentMovementIds).
  for (const wb of (r.writtenOffBatches || [])) {
    const batchId = Number(wb?.batchId)
    if (!Number.isInteger(batchId) || batchId <= 0) continue
    if (wb.wasActive !== false) stmts.push({ sql: 'UPDATE product_batches SET is_active = 1, merge_deactivated_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = @id', params: { id: batchId } })
    for (const s of (wb.stockBefore || [])) {
      stmts.push({ sql: 'DELETE FROM branch_batch_stock WHERE batch_id = @b AND branch_id = @br', params: { b: batchId, br: Number(s.branch_id) } })
      stmts.push({ sql: 'INSERT INTO branch_batch_stock (batch_id, branch_id, quantity, updated_at) VALUES (@b, @br, @q, CURRENT_TIMESTAMP)', params: { b: batchId, br: Number(s.branch_id), q: Number(s.quantity) || 0 } })
    }
  }

  // 7. Recompute both products' denormalized stock_quantity from the truth.
  stmts.push({ sql: 'UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @keeperId), updated_at = CURRENT_TIMESTAMP WHERE id = @keeperId', params: { keeperId } })
  stmts.push({ sql: 'UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @dupId), updated_at = CURRENT_TIMESTAMP WHERE id = @dupId', params: { dupId } })

  // 8. U-cost (supervisor decision, 2026-09-25): the keeper's cost restored in
  //    step 1 is a snapshot, and re-pointing lots (step 6) fires no 0195
  //    trigger. Re-derive both rows from the lots they now hold, so a lot that
  //    sold out since the merge never counts again. No-op when already right.
  //    A group undo's intermediate step lands on its predecessor's post-merge
  //    row; productMergeGroupPredecessorTimestamps accepts the derived figure
  //    for the two cost columns (the lot restores above fire the triggers anyway).
  stmts.push(catalogCostRecomputeIfChangedStatement(keeperId))
  stmts.push(catalogCostRecomputeIfChangedStatement(dupId))

  return stmts
}

const mergeChangedMeanwhile = () => new UndoConflictError(
  'These products changed while the merge was being undone, so the undo stopped before overwriting that change.', UNDO_RECORD_CHANGED_CODE)

/**
 * Undoes one saved merge, or every fold of a bulk merge, and marks the record reversed. The newest fold goes first: a later fold may have folded into a lot an
 * earlier one moved, so only that order gives the old state back.
 *
 * With a fingerprint, all of it is ONE batch. In front stand the comparisons once more, made inside the batch: the record is still applied, and every row is
 * still the one just compared. A sale, a removal or a second Undo in between stops the whole undo.
 * Without one (before 5 Sep 2026) each fold is a batch behind its own check from assertLegacyMergeUnchanged.
 */
async function undoSavedMerge(
  env: Env, snapshotId: number, reversals: MergeReversal[], fingerprint: string | undefined, canChangeProductImages: boolean,
): Promise<void> {
  const db = getDb(env)
  const markReversed = { sql: "UPDATE undo_snapshots SET status = 'reversed', updated_at = CURRENT_TIMESTAMP WHERE id = @id", params: { id: snapshotId } }
  if (!fingerprint) {
    await assertMergeStateUnchanged(db, reversals)
    const legacyGuards = await assertLegacyMergeUnchanged(db, reversals, canChangeProductImages)
    for (let i = reversals.length - 1; i >= 0; i--) {
      const statements = await buildMergeReversalStatements(env, reversals[i], canChangeProductImages)
      try {
        await executeStockTransaction(db, [legacyGuards[i], ...statements], 'retry')
      } catch (error) {
        if (/JSON path error|product_merge_changed/i.test(String((error as Error)?.message ?? error))) throw mergeChangedMeanwhile()
        throw error
      }
    }
    await db.prepare(markReversed.sql).run(markReversed.params)
    return
  }
  const statements: AtomicMergeStatement[] = [{
    sql: "SELECT CASE WHEN EXISTS(SELECT 1 FROM undo_snapshots WHERE id = @id AND status = 'applied') THEN 1 ELSE json_extract('', '$') END AS merge_applied_guard",
    params: { id: snapshotId },
  }]
  await assertMergeStateUnchanged(db, reversals, fingerprint, statements)
  for (let i = reversals.length - 1; i >= 0; i--) statements.push(...await buildMergeReversalStatements(env, reversals[i], canChangeProductImages))
  try {
    await executeStockTransaction(db, [...statements, markReversed], 'retry')
  } catch (error) {
    if (!/malformed JSON/i.test(String((error as Error)?.message ?? error))) throw error
    const now = await db.prepare('SELECT status FROM undo_snapshots WHERE id = ?').get<{ status: string }>([snapshotId])
    if (now?.status !== 'applied') throw new UndoConflictError('This merge has already been undone.', UNDO_ALREADY_DONE_CODE)
    throw mergeChangedMeanwhile()
  }
}

// Redo a whole bulk merge: re-run the SAME production folds in FORWARD order
// (deterministic because undo restored the exact pre-bulk state), then recompute
// each distinct keeper's denormalized stock_quantity once. Returns the fresh
// reversals so the snapshot can be overwritten for a future undo. Mirrors the
// single 'product.merge' redo, extended across the run.
async function redoBulkMergeFolds(
  env: Env,
  user: SessionUser | null,
  reversals: MergeReversal[],
): Promise<MergeReversal[]> {
  if (!mergeFoldFn) await import('../routes/products')
  const db = getDb(env)
  const branchRows = await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string }>({})
  const branchNameById = new Map<number, string>(branchRows.map((b) => [b.id, b.name]))
  const fresh: MergeReversal[] = []
  const keeperIds = new Set<number>()
  for (const r of reversals) {
    const keeperId = Number(r.keeperId)
    const dupId = Number(r.dupId)
    const [keeper, dupRow] = await Promise.all([
      db.prepare('SELECT id, name, is_active FROM products WHERE id = ?').get<{ id: number; name: string | null; is_active: number }>([keeperId]),
      db.prepare('SELECT id, name, image_path, is_active FROM products WHERE id = ?').get<{ id: number; name: string | null; image_path: string | null; is_active: number }>([dupId]),
    ])
    if (!keeper || !dupRow) throw new Error('One of the merged products no longer exists, so this merge cannot be redone.')
    if (!keeper.is_active || !dupRow.is_active) throw new Error('One of the merged products is no longer active, so this merge cannot be redone.')
    const economicsOverride = savedBulkClusterEconomics(r)
    const { reversal: one } = await mergeFoldFn!(
      env, db, user,
      { id: keeperId, name: keeper.name },
      { id: dupId, name: dupRow.name, image_path: dupRow.image_path },
      branchNameById,
      r.mergeContext || 'redo merge',
      // A redo must repeat the operator's ORIGINAL stock decision, never
      // silently fall back to merging stock the reviewer chose to write off.
      r.stockDisposition === 'write_off' ? 'write_off' : 'merge',
      economicsOverride,
      r.keeperChoice,
      undefined,
      r.removal,
    )
    preserveBulkClusterPlan(r, one)
    fresh.push(one)
    keeperIds.add(keeperId)
  }
  for (const keeperId of keeperIds) {
    await executeStockTransaction(db, [{ sql: 'UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @id), updated_at = CURRENT_TIMESTAMP WHERE id = @id', params: { id: keeperId } }], 'retry')
  }
  return fresh
}

// ---------------------------------------------------------------------------
// supplier.backfill -- reload-durable undo/redo for attributing a supplier to a
// product's blank/name-only lots after the fact.
//
// Supplier attribution lives on the LOT (product_batches.supplier_id/_name,
// migration 0062): matched by exact normalized name at receive time, so a name
// that had no suppliers-table match then keeps supplier_id NULL and "stays
// linkable later". This action does that later linking -- it sets supplier_id
// (+ the supplier's canonical name) on the chosen unattributed lots. UNDO
// restores each lot's exact prior (supplier_id, supplier_name); REDO re-applies
// the current canonical name for the supplier. The lot set is bounded per
// product but the reversal still lives in undo_snapshots (0097) for the same
// reason the merge does -- the action_history payload stays a tiny pointer.
// ---------------------------------------------------------------------------
export interface SupplierBackfillReversal {
  productId: number
  supplierId: number
  supplierName: string | null
  lots: Array<{ id: number; prevSupplierId: number | null; prevSupplierName: string | null }>
}

// Record a completed backfill as one undoable/redoable action.
export async function recordSupplierBackfillSnapshot(
  env: Env,
  user: SessionUser | null,
  reversal: SupplierBackfillReversal,
): Promise<{ snapshotId: number; actionHistoryId: number } | null> {
  const lots = Array.isArray(reversal.lots) ? reversal.lots.filter((l) => Number(l.id) > 0) : []
  if (!lots.length) return null
  const db = getDb(env)
  const snap = await db.prepare(`
    INSERT INTO undo_snapshots (kind, status, payload_json, created_by_id, created_by_name)
    VALUES ('supplier.backfill', 'applied', @payload, @byId, @byName)
  `).run({ payload: JSON.stringify({ ...reversal, lots }), byId: user?.id ?? null, byName: actorSnapshot(user) })
  const snapshotId = Number(snap.lastInsertRowid ?? 0)
  const payload = JSON.stringify({ applier: 'supplier.backfill', snapshot_id: snapshotId })
  const supplierName = reversal.supplierName || `#${reversal.supplierId}`
  const n = lots.length
  const noun = n === 1 ? 'lot' : 'lots'
  const hist = await db.prepare(`
    INSERT INTO action_history (
      scope, entity, entity_id, label, undo_label, redo_label, reversible, status,
      undo_payload, redo_payload, created_by_id, created_by_name
    ) VALUES ('products', 'product', @entityId, @label, @undoLabel, @redoLabel, 1, 'undoable',
              @payload, @payload, @byId, @byName)
  `).run({
    entityId: String(reversal.productId),
    label: `Attributed ${n} ${noun} to "${supplierName}"`,
    undoLabel: `Undo supplier attribution of ${n} ${noun}`,
    redoLabel: `Redo supplier attribution of ${n} ${noun}`,
    payload,
    byId: user?.id ?? null,
    byName: actorSnapshot(user),
  })
  return { snapshotId, actionHistoryId: Number(hist.lastInsertRowid ?? 0) }
}

// Staleness (FX-undo): a replay may only rewrite a lot that still carries the
// attribution the recorded action left on it. An undo expects every lot to
// still be attributed to the backfilled supplier under the name the action
// stamped (the snapshot's supplierName, which a redo keeps current) or the
// supplier's current name (a rename that carried to its lots re-stamps them --
// that is the same attribution); a redo expects every lot to still hold the
// prior attribution the undo restored. Anything else is a later edit (a batch
// edit, including one that changed only the lot's supplier name -- FX-undo2,
// R-undo C8 -- a supplier merge, another backfill) that the replay must refuse
// rather than overwrite. A lot that no longer exists counts as changed.
function supplierBackfillLotsJson(r: SupplierBackfillReversal): string {
  return JSON.stringify((r.lots || []).filter((l) => Number(l.id) > 0).map((l) => ({
    id: Number(l.id),
    prevSupplierId: l.prevSupplierId == null ? null : Number(l.prevSupplierId),
    prevSupplierName: l.prevSupplierName ?? null,
  })))
}

function supplierBackfillLotMatchesSql(direction: 'undo' | 'redo'): string {
  return direction === 'undo'
    ? `b.supplier_id IS @supplierId
       AND lower(trim(COALESCE(b.supplier_name, ''))) IN (lower(trim(COALESCE(@supplierName, ''))),
         (SELECT lower(trim(COALESCE(s.name, ''))) FROM suppliers s WHERE s.id = @supplierId))`
    : `b.supplier_id IS json_extract(l.value, '$.prevSupplierId')
       AND lower(trim(COALESCE(b.supplier_name, ''))) = lower(trim(COALESCE(json_extract(l.value, '$.prevSupplierName'), '')))`
}

function supplierBackfillStaleLotsParams(r: SupplierBackfillReversal): Record<string, unknown> {
  return { lots: supplierBackfillLotsJson(r), supplierId: Number(r.supplierId), supplierName: r.supplierName ?? null }
}

function supplierBackfillStaleLotsSql(direction: 'undo' | 'redo'): string {
  return `SELECT json_extract(l.value, '$.id') AS id FROM json_each(@lots) l
    WHERE NOT EXISTS (SELECT 1 FROM product_batches b
      WHERE b.id = json_extract(l.value, '$.id') AND ${supplierBackfillLotMatchesSql(direction)})`
}

async function assertSupplierBackfillLotsUnchanged(
  db: ReturnType<typeof getDb>, r: SupplierBackfillReversal, direction: 'undo' | 'redo',
): Promise<void> {
  const stale = await db.prepare(supplierBackfillStaleLotsSql(direction))
    .all<{ id: number }>(supplierBackfillStaleLotsParams(r))
  if (stale.length) {
    const noun = stale.length === 1 ? 'lot was' : 'lots were'
    throw new UndoConflictError(`${stale.length} ${noun} re-attributed after this change, so it can no longer be ${direction === 'undo' ? 'undone' : 'redone'} without overwriting that edit. Nothing was changed.`, UNDO_RECORD_CHANGED_CODE)
  }
}

// In-batch twin of the check above: aborts the whole batch through a malformed
// JSON path (the ordinaryBusinessMaintenanceGuard mechanism) when any lot
// changed between the check and the write.
function supplierBackfillGuardStatement(r: SupplierBackfillReversal, direction: 'undo' | 'redo') {
  return {
    sql: `SELECT CASE WHEN NOT EXISTS (${supplierBackfillStaleLotsSql(direction)})
      THEN 1 ELSE json_extract('[1]', '$[supplier_backfill_lot_changed]') END AS supplier_backfill_guard`,
    params: supplierBackfillStaleLotsParams(r),
  }
}

async function runSupplierBackfillBatch(
  db: ReturnType<typeof getDb>, r: SupplierBackfillReversal, direction: 'undo' | 'redo',
  stmts: Array<{ sql: string; params: Record<string, unknown> }>,
): Promise<void> {
  if (!stmts.length) return
  try {
    await db.batch([supplierBackfillGuardStatement(r, direction), ...stmts])
  } catch (error) {
    if (/JSON path error|supplier_backfill_lot_changed/i.test(String((error as Error)?.message ?? error))) {
      throw new UndoConflictError(`A lot was re-attributed while this change was being ${direction === 'undo' ? 'undone' : 'redone'}. Nothing was changed.`, UNDO_RECORD_CHANGED_CODE)
    }
    throw error
  }
}

// UNDO: restore each lot's exact prior attribution.
async function applySupplierBackfillUndo(env: Env, r: SupplierBackfillReversal): Promise<void> {
  const db = getDb(env)
  await assertSupplierBackfillLotsUnchanged(db, r, 'undo')
  const stmts = (r.lots || [])
    .filter((l) => Number(l.id) > 0)
    .map((l) => ({
      sql: 'UPDATE product_batches SET supplier_id = @sid, supplier_name = @sname, updated_at = CURRENT_TIMESTAMP WHERE id = @id',
      params: { id: Number(l.id), sid: l.prevSupplierId == null ? null : Number(l.prevSupplierId), sname: l.prevSupplierName ?? null },
    }))
  await runSupplierBackfillBatch(db, r, 'undo', stmts)
}

// REDO: re-apply the supplier to the same lots, using the supplier's CURRENT
// canonical name (mirrors the forward action, which stamps the name at write
// time). Refuses if the supplier no longer exists -- guessing a name is worse.
async function applySupplierBackfillRedo(env: Env, r: SupplierBackfillReversal): Promise<string | null> {
  const db = getDb(env)
  const supplierId = Number(r.supplierId)
  const supplier = await db.prepare('SELECT id, name FROM suppliers WHERE id = ?').get<{ id: number; name: string }>([supplierId])
  if (!supplier) throw new Error('That supplier no longer exists, so this attribution cannot be redone.')
  await assertSupplierBackfillLotsUnchanged(db, r, 'redo')
  const name = supplier.name
  const stmts = (r.lots || [])
    .filter((l) => Number(l.id) > 0)
    .map((l) => ({
      sql: 'UPDATE product_batches SET supplier_id = @sid, supplier_name = @sname, updated_at = CURRENT_TIMESTAMP WHERE id = @id',
      params: { id: Number(l.id), sid: supplierId, sname: name },
    }))
  await runSupplierBackfillBatch(db, r, 'redo', stmts)
  return name
}

// ---------------------------------------------------------------------------
// sale.add_items -- reload-durable undo/redo for "add products to an existing
// sale" (routes/sales.ts POST /:id/items, S4-24b).
//
// This is the applier the sale-STATUS action never got. Sales.tsx records a
// status change with `undo_payload: {}` (actionHistory.ts's default), and
// resolveUndoApplier({}) returns null, so that row's Undo transitions the
// history entry and moves nothing -- the button lies. An action that MOVED
// STOCK must not repeat that, so this one carries a real payload and a real
// applier, and the pure test proves the applier reverses both the line and
// its stock.
//
// Payload shape: { applier: 'sale.add_items', snapshot_id }. The reversal is
// unbounded in line count (up to 50 lines, each with its own lot takes) and
// action_history's payload is a 20 KB column, so it lives in undo_snapshots
// exactly like the merge appliers above.
//
// UNDO returns the units to the SAME lots the addition drew from, in reverse
// draw order, as new 'return' movements (never by editing the original
// movements), deletes the added sale_items and their allocation rows, and
// restores the sale's money columns from the snapshot's moneyBefore.
// REDO re-inserts the same lines through the SAME production planner
// (planSaleLineAddition -- no second copy of the deduction SQL), drawing the
// exact lots recorded rather than re-running FIFO, then restores moneyAfter.
// The new sale_item ids are written back into the snapshot so the next undo
// deletes the rows that actually exist.
// ---------------------------------------------------------------------------

export async function recordSaleAddItemsUndoSnapshot(
  env: Env,
  user: SessionUser | null,
  reversal: SaleAddItemsReversal,
): Promise<{ snapshotId: number; actionHistoryId: number } | null> {
  if (!reversal || !(Number(reversal.saleId) > 0) || !Array.isArray(reversal.lines) || !reversal.lines.length) return null
  const db = getDb(env)
  const stored = { ...reversal, saleStateFingerprint: await saleStateFingerprint(db, reversal.saleId) }
  const snap = await db.prepare(`
    INSERT INTO undo_snapshots (kind, status, payload_json, created_by_id, created_by_name)
    VALUES ('sale.add_items', 'applied', @payload, @byId, @byName)
  `).run({ payload: JSON.stringify(stored), byId: user?.id ?? null, byName: actorSnapshot(user) })
  const snapshotId = Number(snap.lastInsertRowid ?? 0)
  const payload = JSON.stringify({ applier: 'sale.add_items', snapshot_id: snapshotId })
  const saleLabel = reversal.receiptNumber || `#${reversal.saleId}`
  const lineCount = reversal.lines.length
  const hist = await db.prepare(`
    INSERT INTO action_history (
      scope, entity, entity_id, label, undo_label, redo_label, reversible, status,
      undo_payload, redo_payload, created_by_id, created_by_name
    ) VALUES ('sales', 'sale', @entityId, @label, @undoLabel, @redoLabel, 1, 'undoable',
              @payload, @payload, @byId, @byName)
  `).run({
    entityId: String(reversal.saleId),
    label: `Added ${lineCount} item${lineCount === 1 ? '' : 's'} to sale ${saleLabel}`,
    undoLabel: `Undo items added to sale ${saleLabel}`,
    redoLabel: `Redo items added to sale ${saleLabel}`,
    payload,
    byId: user?.id ?? null,
    byName: actorSnapshot(user),
  })
  return { snapshotId, actionHistoryId: Number(hist.lastInsertRowid ?? 0) }
}

export interface ProductMergeGroupSnapshot {
  version: 1
  review_id: string
  group_key: string
  child_snapshot_ids: number[]
  prefix_fingerprint: string
  generation: number
  graph_receipt?: { version: 1; generation: number; operation_id:string; applied_prefix:number; graph_state: string }
}

export function productMergeGroupPrefixFingerprint(
  reviewId: string,
  groupKey: string,
  childSnapshotIds: number[],
  generation: number,
): Promise<string> {
  const canonicalize = (value: unknown): unknown => Array.isArray(value)
    ? value.map(canonicalize)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]))
      : value
  const preimage = JSON.stringify(canonicalize({
    version: 1,
    review_id: reviewId,
    group_key: groupKey,
    generation,
    child_snapshot_ids: childSnapshotIds,
  }))
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(preimage)).then((hashed) =>
    `sha256-${[...new Uint8Array(hashed)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`)
}

type ProductMergeGroupAssociation = {
  review_id: string
  group_ordinal: number
  group_key: string
  group_status: string
  group_operation_id: string | null
  reversal_generation: number
  action_history_id: number
  actor_id: number
  history_actor_id: number | null
  history_status: string
  history_reversible: number | null
  snapshot_actor_id: number | null
}

type ProductMergeGroupChild = {
  id: number
  status: string
  payload_json: string
  created_by_id: number | null
  member_ordinal: number
  product_id: number
  role: string
  member_status: string
  reversal: MergeReversal
}

export interface ProductMergeGroupRedoContext {
  env: Env
  db: ReturnType<typeof getDb>
  user: SessionUser
  reversal: MergeReversal
  reviewId: string
  groupOrdinal: number
  groupKey: string
  childSnapshotId: number
  childOrdinal: number
  historyId: number
  generation: number
  operationId: string
  graphReversals?: MergeReversal[]
  graphGuards?: AtomicMergeStatement[]
  /** The duplicate (merged) product ids of this child and every later one this redo still folds, in fold order. */
  redoDupIds: number[]
  completionStatements: (freshReversal: MergeReversal, receipt?: AtomicMergeGraphReceipt) => AtomicMergeStatement[]
}

// The products route owns the forward fold. It registers this narrow group
// seam after module load so redo can reuse that production fold while placing
// the child snapshot/member/group/history CAS statements in the SAME batch.
// A callback that cannot include completionStatements in its graph batch must
// reject; the applier deliberately has no non-atomic fallback.
export type ProductMergeGroupRedoFn = (ctx: ProductMergeGroupRedoContext) => Promise<void>
let productMergeGroupRedoFn: ProductMergeGroupRedoFn | null = null
export function registerProductMergeGroupRedo(fn: ProductMergeGroupRedoFn): void {
  productMergeGroupRedoFn = fn
}

function strictProductMergeGroupSnapshot(value: unknown): ProductMergeGroupSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const expected = ['child_snapshot_ids', 'generation', ...(Object.hasOwn(record,'graph_receipt') ? ['graph_receipt'] : []), 'group_key', 'prefix_fingerprint', 'review_id', 'version']
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return null
  const ids = Array.isArray(record.child_snapshot_ids) ? record.child_snapshot_ids.map(Number) : []
  if (!ids.length || ids.length > 3999 || ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) return null
  const generation = Number(record.generation)
  if (record.version !== 1 || !Number.isSafeInteger(generation) || generation < 0) return null
  const reviewId = String(record.review_id || '')
  const groupKey = String(record.group_key || '')
  const prefixFingerprint = String(record.prefix_fingerprint || '')
  if (!reviewId || !groupKey || !/^sha256-[0-9a-f]{64}$/.test(prefixFingerprint)) return null
  const receipt=record.graph_receipt as ProductMergeGroupSnapshot['graph_receipt']
  if (receipt && (Object.keys(receipt).sort().join(',')!=='applied_prefix,generation,graph_state,operation_id,version' || receipt.version!==1 || receipt.generation!==generation || typeof receipt.graph_state!=='string'
    || typeof receipt.operation_id!=='string' || !/^product-merge-group-[a-f0-9]{64}$/.test(receipt.operation_id) || !Number.isSafeInteger(receipt.applied_prefix) || receipt.applied_prefix<0 || receipt.applied_prefix>ids.length)) return null
  return { version: 1, review_id: reviewId, group_key: groupKey, child_snapshot_ids: ids, prefix_fingerprint: prefixFingerprint, generation, ...(receipt ? {graph_receipt:receipt} : {}) }
}

function strictProductMergeGroupPointer(payload: Record<string, unknown>): {
  snapshotId: number
  reviewId: string
  groupKey: string
  generation: number
  operationId?: string
  mergeVersion?: 3
} | null {
  const keys = Object.keys(payload).sort()
  const current = payload.merge_version === 3
  const expected = current ? ['applier', 'generation', 'group_key', 'merge_version', 'operation_id', 'review_id', 'snapshot_id']
    : ['applier', 'generation', 'group_key', 'review_id', 'snapshot_id']
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return null
  const snapshotId = Number(payload.snapshot_id)
  const generation = Number(payload.generation)
  const reviewId = String(payload.review_id || '')
  const groupKey = String(payload.group_key || '')
  if (payload.applier !== PRODUCT_MERGE_GROUP_ACTION_KIND || !Number.isSafeInteger(snapshotId) || snapshotId <= 0
    || !Number.isSafeInteger(generation) || generation < 0 || !reviewId || !groupKey
    || current && (typeof payload.operation_id !== 'string' || !/^product-merge-group-[a-f0-9]{64}$/.test(payload.operation_id))) return null
  return { snapshotId, reviewId, groupKey, generation, ...(current ? { mergeVersion: 3 as const, operationId: payload.operation_id as string } : {}) }
}

async function loadProductMergeGroupReplay(
  env: Env,
  payload: Record<string, unknown>,
  historyId: number,
): Promise<{
  db: ReturnType<typeof getDb>
  pointer: NonNullable<ReturnType<typeof strictProductMergeGroupPointer>>
  groupSnapshot: ProductMergeGroupSnapshot
  groupPayload: string
  association: ProductMergeGroupAssociation
  children: ProductMergeGroupChild[]
}> {
  const pointer = strictProductMergeGroupPointer(payload)
  if (!pointer) throw new UndoConflictError('This group merge has an invalid saved history pointer.')
  const db = getDb(env)
  const groupRow = await db.prepare(`
    SELECT payload_json,created_by_id FROM undo_snapshots WHERE id=? AND kind=?
  `).get<{ payload_json: string; created_by_id: number | null }>([pointer.snapshotId, PRODUCT_MERGE_GROUP_ACTION_KIND])
  if (!groupRow) throw new UndoConflictError('The saved group merge details are unavailable.')
  let groupSnapshot: ProductMergeGroupSnapshot | null = null
  try { groupSnapshot = strictProductMergeGroupSnapshot(JSON.parse(groupRow.payload_json)) } catch { groupSnapshot = null }
  if (!groupSnapshot || groupSnapshot.review_id !== pointer.reviewId || groupSnapshot.group_key !== pointer.groupKey) {
    throw new UndoConflictError('The saved group merge details are invalid.')
  }
  const expectedPrefixFingerprint = await productMergeGroupPrefixFingerprint(
    groupSnapshot.review_id,
    groupSnapshot.group_key,
    groupSnapshot.child_snapshot_ids,
    groupSnapshot.generation,
  )
  if (groupSnapshot.prefix_fingerprint !== expectedPrefixFingerprint) {
    throw new UndoConflictError('The saved group merge prefix fingerprint is invalid.')
  }
  const association = await db.prepare(`
    SELECT g.review_id,g.ordinal AS group_ordinal,g.group_key,g.status AS group_status,
           g.reversal_generation,g.action_history_id,g.operation_id AS group_operation_id,r.actor_id,
           h.created_by_id AS history_actor_id,h.status AS history_status,h.reversible AS history_reversible,@snapshot_actor AS snapshot_actor_id
    FROM product_conflict_action_groups g
    JOIN product_conflict_action_reviews r ON r.id=g.review_id
    JOIN action_history h ON h.id=g.action_history_id
    WHERE g.review_id=@review AND g.group_key=@groupKey AND g.action_history_id=@history
  `).get<ProductMergeGroupAssociation>({
    review: pointer.reviewId,
    groupKey: pointer.groupKey,
    history: historyId,
    snapshot_actor: groupRow.created_by_id,
  })
  if (!association || pointer.mergeVersion === 3 && association.group_operation_id !== pointer.operationId
    || Number(association.actor_id) <= 0
    || Number(association.history_actor_id) !== Number(association.actor_id)
    || Number(association.snapshot_actor_id) !== Number(association.actor_id)) {
    throw new UndoConflictError('This group merge is not associated with its authoritative actor and history row.')
  }
  const allMemberRows = await db.prepare(`
    SELECT member_ordinal,product_id,role,status AS member_status,undo_snapshot_id,operation_id
    FROM product_conflict_action_group_members
    WHERE review_id=? AND group_ordinal=?
    ORDER BY member_ordinal
  `).all<{ member_ordinal: number; product_id: number; role: string; member_status: string; undo_snapshot_id: number | null; operation_id: string | null }>([pointer.reviewId, Number(association.group_ordinal)])
  const keeperRows = allMemberRows.filter((row) => row.role === 'keeper')
  if (keeperRows.length !== 1 || keeperRows[0].undo_snapshot_id != null) {
    throw new UndoConflictError('This group merge has an invalid authoritative keeper member.')
  }
  const memberRows = allMemberRows.filter((row) => row.undo_snapshot_id != null) as Array<{
    member_ordinal: number; product_id: number; role: string; member_status: string; undo_snapshot_id: number; operation_id: string | null
  }>
  const memberIds = memberRows.map((row) => Number(row.undo_snapshot_id))
  if (memberIds.length !== groupSnapshot.child_snapshot_ids.length
    || memberIds.some((id, index) => id !== groupSnapshot!.child_snapshot_ids[index])) {
    throw new UndoConflictError('This group merge has foreign, missing, duplicated, or reordered child snapshots.')
  }
  const snapshotRows: Array<{ id: number; status: string; payload_json: string; created_by_id: number | null }> = []
  for (const ids of chunk(groupSnapshot.child_snapshot_ids, 80)) {
    const placeholders = ids.map(() => '?').join(',')
    snapshotRows.push(...await db.prepare(`
      SELECT id,status,payload_json,created_by_id FROM undo_snapshots
      WHERE kind=? AND id IN (${placeholders})
    `).all<{ id: number; status: string; payload_json: string; created_by_id: number | null }>([PRODUCT_MERGE_GROUP_CHILD_KIND, ...ids]))
  }
  if (snapshotRows.length !== groupSnapshot.child_snapshot_ids.length) {
    throw new UndoConflictError('This group merge has missing child snapshots.')
  }
  const snapshotsById = new Map(snapshotRows.map((row) => [Number(row.id), row]))
  const membersById = new Map(memberRows.map((row) => [Number(row.undo_snapshot_id), row]))
  const children = groupSnapshot.child_snapshot_ids.map((id) => {
    const row = snapshotsById.get(id)
    const member = membersById.get(id)
    if (!row || !member || Number(row.created_by_id) !== Number(association.actor_id)) {
      throw new UndoConflictError('This group merge has a foreign child snapshot.')
    }
    let reversal: MergeReversal
    try { reversal = JSON.parse(row.payload_json) as MergeReversal } catch { throw new UndoConflictError('A group merge child snapshot is unreadable.') }
    if (!reversal || Number(reversal.dupId) !== Number(member.product_id)
      || Number(reversal.keeperId) !== Number(keeperRows[0].product_id)
      || member.role !== 'merged' || !String(reversal.operationId || '').trim()
      || pointer.mergeVersion === 3 && (reversal.operationId !== member.operation_id
        || !parseMergeCostOutcome(reversal.costReviewOutcome)
        || parseMergeCostOutcome(reversal.costReviewOutcome)?.keeperId !== Number(keeperRows[0].product_id))) {
      throw new UndoConflictError('A group merge child snapshot does not match its authoritative member.')
    }
    return { ...row, ...member, reversal }
  })
  const firstReversed = children.findIndex((child) => child.status === 'reversed')
  if (children.some((child, index) => !['applied', 'reversed'].includes(child.status)
    || (firstReversed >= 0 && index >= firstReversed && child.status !== 'reversed'))) {
    throw new UndoConflictError('This group merge has an invalid child replay sequence.')
  }
  return { db, pointer, groupSnapshot, groupPayload:groupRow.payload_json, association, children }
}

function productMergeGroupCompletionStatements(args: {
  direction: 'undo' | 'redo'
  user: SessionUser
  historyId: number
  groupSnapshotId: number
  groupSnapshot: ProductMergeGroupSnapshot
  association: ProductMergeGroupAssociation
  child: ProductMergeGroupChild
  generation: number
  final: boolean
  nextPrefixFingerprint: string
  freshReversal?: MergeReversal
  graph?: AtomicMergeGraphReceipt
}): AtomicMergeStatement[] {
  const { direction, user, historyId, groupSnapshotId, association, child, generation, final } = args
  const fromSnapshotStatus = direction === 'undo' ? 'applied' : 'reversed'
  const toSnapshotStatus = direction === 'undo' ? 'reversed' : 'applied'
  const fromMemberStatus = direction === 'undo' ? 'undo_ready' : 'reversed'
  const toMemberStatus = direction === 'undo' ? 'reversed' : 'undo_ready'
  const finalGroupStatus = direction === 'undo' ? 'reversed' : 'completed'
  const finalHistoryStatus = direction === 'undo' ? 'redoable' : 'undoable'
  const nextGeneration = final ? generation + 1 : generation
  const payload = JSON.stringify(args.freshReversal
    ? { ...args.freshReversal, ...(args.graph ? { fingerprintPending:true } : {}) } : child.reversal)
  const stamp = new Date().toISOString()
  const guard = {
    sql: `SELECT CASE WHEN
      EXISTS(SELECT 1 FROM product_conflict_action_groups
        WHERE review_id=@review AND ordinal=@groupOrdinal AND group_key=@groupKey
          AND action_history_id=@history AND reversal_generation=@generation)
      AND EXISTS(SELECT 1 FROM product_conflict_action_reviews WHERE id=@review AND actor_id=@actor)
      AND EXISTS(SELECT 1 FROM undo_snapshots
        WHERE id=@groupSnapshot AND kind=@groupKind AND status=@groupSnapshotStatus AND created_by_id=@actor
          AND CAST(json_extract(payload_json,'$.generation') AS INTEGER)=@generation
          AND json_extract(payload_json,'$.prefix_fingerprint')=@prefixFingerprint)
      AND EXISTS(SELECT 1 FROM undo_snapshots
        WHERE id=@child AND kind=@childKind AND status=@fromSnapshot AND created_by_id=@actor AND payload_json=@childPayload)
      AND EXISTS(SELECT 1 FROM product_conflict_action_group_members
        WHERE review_id=@review AND group_ordinal=@groupOrdinal AND member_ordinal=@memberOrdinal
          AND product_id=@product AND undo_snapshot_id=@child AND status=@fromMember)
      AND EXISTS(SELECT 1 FROM action_history WHERE id=@history AND created_by_id=@actor AND status=@historyStatus)
      THEN 1 ELSE json_extract('', '$') END AS product_merge_group_guard`,
    params: {
      review: association.review_id, groupOrdinal: Number(association.group_ordinal), groupKey: association.group_key,
      history: historyId, generation, groupSnapshot: groupSnapshotId, groupKind: PRODUCT_MERGE_GROUP_ACTION_KIND,
      groupSnapshotStatus: direction === 'undo' ? 'applied' : 'reversed', prefixFingerprint: args.groupSnapshot.prefix_fingerprint,
      child: child.id, childKind: PRODUCT_MERGE_GROUP_CHILD_KIND, childPayload: child.payload_json,
      fromSnapshot: fromSnapshotStatus, memberOrdinal: child.member_ordinal, product: child.product_id,
      fromMember: fromMemberStatus, actor: Number(association.actor_id),
      historyStatus: direction === 'undo' ? 'undoable' : 'redoable',
    },
  }
  return [
    guard,
    {
      sql: `UPDATE undo_snapshots SET status=@status,payload_json=@payload,updated_at=@stamp
            WHERE id=@id AND kind=@kind AND status=@fromStatus`,
      params: { status: toSnapshotStatus, payload, stamp, id: child.id, kind: PRODUCT_MERGE_GROUP_CHILD_KIND, fromStatus: fromSnapshotStatus },
    },
    {
      sql: `UPDATE product_conflict_action_group_members SET status=@status,updated_at=@stamp
            WHERE review_id=@review AND group_ordinal=@groupOrdinal AND member_ordinal=@memberOrdinal
              AND undo_snapshot_id=@child AND status=@fromStatus`,
      params: { status: toMemberStatus, stamp, review: association.review_id, groupOrdinal: Number(association.group_ordinal), memberOrdinal: child.member_ordinal, child: child.id, fromStatus: fromMemberStatus },
    },
    {
      sql: `UPDATE product_conflict_action_groups SET status=CASE WHEN @redoFinal=1 AND EXISTS(
              SELECT 1 FROM product_conflict_action_group_members pending
              WHERE pending.review_id=product_conflict_action_groups.review_id
                AND pending.group_ordinal=product_conflict_action_groups.ordinal
                AND pending.role='merged' AND pending.status='planned')
              THEN 'partial' ELSE @status END,reversal_generation=@nextGeneration,updated_at=@stamp
            WHERE review_id=@review AND ordinal=@groupOrdinal AND reversal_generation=@generation`,
      params: { status: final ? finalGroupStatus : 'partial', redoFinal: direction === 'redo' && final ? 1 : 0,
        nextGeneration, stamp, review: association.review_id, groupOrdinal: Number(association.group_ordinal), generation },
    },
    ...(final ? [{
      sql: `UPDATE undo_snapshots SET status=@status,
            payload_json=json_set(payload_json,'$.generation',@nextGeneration,'$.prefix_fingerprint',@nextPrefixFingerprint),updated_at=@stamp
            WHERE id=@id AND kind=@kind AND CAST(json_extract(payload_json,'$.generation') AS INTEGER)=@generation`,
      params: { status: direction === 'undo' ? 'reversed' : 'applied', nextGeneration, nextPrefixFingerprint: args.nextPrefixFingerprint, stamp, id: groupSnapshotId, kind: PRODUCT_MERGE_GROUP_ACTION_KIND, generation },
    }, {
      sql: `UPDATE action_history SET status=@status,reversible=@reversible,last_error=NULL,updated_at=@stamp,
            undo_payload=json_set(undo_payload,'$.generation',@nextGeneration),
            redo_payload=json_set(redo_payload,'$.generation',@nextGeneration)
            WHERE id=@history AND status=@fromStatus`,
      params: { status: direction==='redo' && args.graph ? 'recorded' : finalHistoryStatus, reversible:direction==='redo' && args.graph ? 0 : 1, stamp, nextGeneration, history: historyId, fromStatus: direction === 'undo' ? 'undoable' : 'redoable' },
    }] : []),
    {
      sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
            VALUES(@actor,@actorName,@action,'product',@product,@details,'product',@product,@details)`,
      params: {
        actor: user.id,
        actorName: actorSnapshot(user),
        action: direction === 'undo' ? 'action_undo' : 'action_redo',
        product: String(child.product_id),
        details: JSON.stringify({ via: 'undo_applier', applier: PRODUCT_MERGE_GROUP_ACTION_KIND, review_id: association.review_id, group_key: association.group_key, child_snapshot_id: child.id, generation }),
      },
    },
    ...(args.graph ? captureProductMergeGroupGraph(args.graph.graph, association.review_id, Number(association.group_ordinal), nextGeneration) : []),
  ]
}

/** Restore only replay-written timestamps needed by the next older child.
 * The fingerprints remain immutable and include updated_at. Exact current-row
 * guards reject races; exact predecessor non-time fields must match AFTER the
 * reversal, before any timestamp is restored. Never bless a new fingerprint.
 */
export function productMergeGroupPredecessorTimestamps(child: ProductMergeGroupChild, predecessor?: ProductMergeGroupChild): {
  before: AtomicMergeStatement[]; after: AtomicMergeStatement[]
} {
  const before: AtomicMergeStatement[] = []
  const after: AtomicMergeStatement[] = []
  if (!predecessor) return { before, after }
  const parse = (value: string | undefined): Record<string, unknown> => {
    try {
      const parsed = JSON.parse(value || '')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* Fail closed rather than weakening a missing fingerprint. */ }
    throw new UndoConflictError('A group merge predecessor fingerprint is unavailable.')
  }
  const current = parse(child.reversal.mergedStateFingerprint)
  const prior = parse(predecessor.reversal.mergedStateFingerprint)
  const readRows = (fingerprint: Record<string, unknown>, keys: string[]): Map<number, Record<string, unknown>> => {
    const rows = new Map<number, Record<string, unknown>>()
    for (const key of keys) {
      if (!Array.isArray(fingerprint[key])) throw new UndoConflictError('A group merge fingerprint has invalid rows.')
      for (const value of fingerprint[key]) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UndoConflictError('Invalid group merge fingerprint row.')
        const row = value as Record<string, unknown>
        if (!Number.isSafeInteger(row.id) || Number(row.id) <= 0 || !Object.hasOwn(row, 'updated_at')
          || Object.keys(row).some((field) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field))) {
          throw new UndoConflictError('Invalid group merge timestamp provenance.')
        }
        // Full product rows take precedence over the child-product projection.
        if (!rows.has(Number(row.id))) rows.set(Number(row.id), row)
      }
    }
    return rows
  }
  // U-cost (0195): the on-hand triggers own a product's two USD cost columns.
  // Restoring a fold's lots re-derives them, so the post-undo check accepts
  // either the saved figure or the one derived from the lots now held (a
  // legacy after-image recorded the plan's merged cost, not the derivation).
  const derivedCostColumns = new Set(['cost_price_usd', 'purchase_price_usd'])
  // 0313 rounds a long cost of a product row after the merge, and undo writes costs back at 4 places, so a cost column also matches the saved figure
  // stored to 4 places by either rule: HALF_UP_4DP evaluated in SQL (0313's own text) or roundStoredCost's form, which the row carries in __r4 (the two
  // differ on a near-tie double). A saved NULL or a saved 4-place cost has no other form, so nothing else widens.
  const ROUNDED_TWIN = '__r4'
  const withRoundedTwin = (table: string, row: Record<string, unknown>): Record<string, unknown> => {
    if (table !== 'products') return row
    const twin: Record<string, number> = {}
    for (const field of MERGE_PRODUCT_COST_COLUMNS) {
      const value = row[field]
      const nearest = typeof value === 'number' && Number.isFinite(value) ? roundStoredCost(value) : null
      if (nearest !== null && nearest !== value) twin[field] = nearest
    }
    return Object.keys(twin).length ? { ...row, [ROUNDED_TWIN]: twin } : row
  }
  const fieldGuard = (table: string, field: string, derivedCost: boolean) => {
    const saved = `json_extract(saved.value,'$.${field}')`
    const rounded = table === 'products' && MERGE_PRODUCT_COST_COLUMNS.includes(field)
      ? ` OR (typeof(${saved}) IN ('integer','real') AND (live."${field}" IS ${HALF_UP_4DP(saved)}`
        + ` OR (json_type(saved.value,'$.${ROUNDED_TWIN}.${field}') IS NOT NULL AND live."${field}" IS json_extract(saved.value,'$.${ROUNDED_TWIN}.${field}'))))` : ''
    return derivedCost && table === 'products' && derivedCostColumns.has(field)
      ? `(live."${field}" IS ${saved}${rounded} OR live."${field}" IS (SELECT ${CATALOG_COST_DERIVE_SQL} FROM products WHERE products.id = live.id))`
      : rounded ? `(live."${field}" IS ${saved}${rounded})` : `live."${field}" IS ${saved}`
  }
  const rowGuards = (table: string, rows: Record<string, unknown>[], omitTimestamp: boolean): AtomicMergeStatement[] => {
    const shapes = new Map<string, Record<string, unknown>[]>()
    for (const row of rows.map((value) => withRoundedTwin(table, value))) {
      const key = JSON.stringify(Object.keys(row).filter((field) => field !== ROUNDED_TWIN && (!omitTimestamp || field !== 'updated_at')).sort())
      const group = shapes.get(key) || []
      group.push(row)
      shapes.set(key, group)
    }
    return [...shapes].map(([shape, values]) => ({
      sql: `SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM json_each(@rows) saved WHERE NOT EXISTS(
        SELECT 1 FROM ${table} live WHERE ${joinBalanced((JSON.parse(shape) as string[])
          .map((field) => fieldGuard(table, field, omitTimestamp)), 'AND')}
      )) THEN 1 ELSE json_extract('', '$') END AS product_merge_group_timestamp_guard`,
      params: { rows: JSON.stringify(values) },
    }))
  }
  before.push({
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM undo_snapshots
      WHERE id=@id AND kind=@kind AND status='applied' AND payload_json=@payload)
      THEN 1 ELSE json_extract('', '$') END AS product_merge_group_predecessor_guard`,
    params: { id: predecessor.id, kind: PRODUCT_MERGE_GROUP_CHILD_KIND, payload: predecessor.payload_json },
  })
  for (const [table, keys, affected] of [
    ['products', ['products', 'childProducts'], [child.reversal.keeperId, child.reversal.dupId, ...intIds(child.reversal.reparentedChildProductIds)]],
    ['promotion_rules', ['promotionRules'], (child.reversal.promotionRulesBefore || []).map((row) => row.id)],
  ] as const) {
    const currentRows = readRows(current, [...keys])
    const priorRows = readRows(prior, [...keys])
    const targetIds = [...new Set(affected.map(Number))].filter((id) => priorRows.has(id))
    if (!targetIds.length) continue
    if (targetIds.some((id) => !currentRows.has(id))) throw new UndoConflictError('Missing current group merge timestamp provenance.', UNDO_RECORD_CHANGED_CODE)
    before.push(...rowGuards(table, targetIds.map((id) => currentRows.get(id)!), false))
    const savedRows = targetIds.map((id) => priorRows.get(id)!)
    after.push(...rowGuards(table, savedRows, true), {
      sql: `UPDATE ${table} SET updated_at=(SELECT json_extract(value,'$.updated_at') FROM json_each(@rows)
        WHERE json_extract(value,'$.id')=${table}.id)
        WHERE id IN (SELECT json_extract(value,'$.id') FROM json_each(@rows))`,
      params: { rows: JSON.stringify(savedRows.map(({ id, updated_at }) => ({ id, updated_at }))) },
    })
  }
  return { before, after }
}

function productMergeGroupRedoCommitted(association:ProductMergeGroupAssociation,expectedGeneration:number):UndoConflictError {
  return Object.assign(new UndoConflictError(
    'Redo was saved, but its history receipt is not ready. Retry Redo to check the saved receipt; newer changes will be preserved.',
    UNDO_GROUP_REDO_COMMITTED_CODE,
  ),{params:{history_id:Number(association.action_history_id),group_operation_id:association.group_operation_id,expected_generation:expectedGeneration,committed:true}})
}

async function finalizeProductMergeGroupRedoReceipt(
  loaded:Awaited<ReturnType<typeof loadProductMergeGroupReplay>>, child:ProductMergeGroupChild,
  generation:number, schema?:Map<string,string[]>,
):Promise<void> {
  const {db,pointer,association,children}=loaded
  const final=children.every(row=>row.id===child.id || row.status==='applied')
  const currentReceipt = pointer.mergeVersion === 3
  const refreshed = await db.prepare(`SELECT payload_json FROM undo_snapshots
    WHERE id=@child AND kind=@kind AND status='applied'`).get<{ payload_json: string }>({ child: child.id, kind: PRODUCT_MERGE_GROUP_CHILD_KIND })
  if (!refreshed?.payload_json) throw new UndoConflictError('The redone group child receipt is unavailable.')
  let refreshedReversal: MergeReversal
  try { refreshedReversal = JSON.parse(refreshed.payload_json) as MergeReversal }
  catch { throw new UndoConflictError('The redone group child receipt is invalid.') }
  if (currentReceipt && (refreshedReversal.fingerprintPending !== true
    || refreshedReversal.operationId !== child.reversal.operationId
    || Number(refreshedReversal.keeperId) !== Number(child.reversal.keeperId) || Number(refreshedReversal.dupId) !== Number(child.reversal.dupId)
    || !parseMergeCostOutcome(refreshedReversal.costReviewOutcome))) throw new UndoConflictError('The pending group child receipt does not match its operation.')
  const readGuards: AtomicMergeStatement[] = []
  const fingerprinted = JSON.stringify({ ...refreshedReversal, fingerprintPending: false,
    mergedStateFingerprint: await mergeStateFingerprint(db, [refreshedReversal],readGuards) })
  const finalizeGuards:AtomicMergeStatement[]=[]
  if (currentReceipt) {
    const row=await db.prepare(`SELECT s.payload_json,h.undo_payload,h.redo_payload,h.status,h.reversible FROM undo_snapshots s JOIN action_history h ON h.id=@history WHERE s.id=@snapshot AND s.kind=@kind`).get<{payload_json:string;undo_payload:string;redo_payload:string;status:string;reversible:number}>({history:association.action_history_id,snapshot:pointer.snapshotId,kind:PRODUCT_MERGE_GROUP_ACTION_KIND})
    if(!row) throw new UndoConflictError('The committed group graph receipt is unavailable.')
    let currentPointer:ReturnType<typeof strictProductMergeGroupPointer>=null
    try { currentPointer=strictProductMergeGroupPointer(JSON.parse(row.undo_payload)) } catch { currentPointer=null }
    if(!currentPointer || currentPointer.mergeVersion!==3 || currentPointer.snapshotId!==pointer.snapshotId || currentPointer.operationId!==association.group_operation_id
      || currentPointer.generation!==generation || row.undo_payload!==row.redo_payload || (final ? row.status!=='recorded' || Number(row.reversible)!==0 : row.status!=='redoable' || Number(row.reversible)!==1)) throw new UndoConflictError('The pending group redo receipt is not current.')
    finalizeGuards.push({sql:`SELECT CASE WHEN EXISTS(SELECT 1 FROM action_history WHERE id=@id AND undo_payload=@payload AND redo_payload=@payload AND status=@status AND reversible=@reversible)
      THEN 1 ELSE json_extract('', '$') END AS product_merge_group_history_finalize_guard`,params:{id:association.action_history_id,payload:row.undo_payload,status:row.status,reversible:row.reversible}})
    const freshGraph=mergeReplayGraphSql(children.map(row=>row.id===child.id?refreshedReversal:row.reversal),schema ?? await mergeReplayColumns(db))
    finalizeGuards.push(productMergeGroupGraphGuard(freshGraph,pointer.snapshotId,row.payload_json,generation))
  }
  try { await db.batch([...finalizeGuards,...readGuards,{
    sql:`SELECT CASE WHEN EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@child AND kind=@kind AND status='applied' AND payload_json=@before)
      THEN 1 ELSE json_extract('', '$') END AS product_merge_group_finalizer_guard`,
    params:{child:child.id,kind:PRODUCT_MERGE_GROUP_CHILD_KIND,before:refreshed.payload_json},
  },{
    sql:`UPDATE undo_snapshots SET payload_json=@payload,updated_at=CURRENT_TIMESTAMP WHERE id=@child`,
    params:{payload:fingerprinted,child:child.id},
  },...(currentReceipt && final?[{sql:"UPDATE action_history SET status='undoable',reversible=1,last_error=NULL WHERE id=@history AND status='recorded' AND reversible=0",params:{history:Number(association.action_history_id)}}]:[])]) } catch {
    throw productMergeGroupRedoCommitted(association,final?generation-1:generation)
  }
}

async function replayProductMergeGroup(payload: Record<string, unknown>, ctx: UndoApplierContext): Promise<UndoApplierOutcome> {
  if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative group history identity is required.')
  const expectedGeneration = Number(ctx.generation)
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
    throw new UndoConflictError('An exact group reversal generation is required.', UNDO_HISTORY_STALE_CODE)
  }
  const loaded = await loadProductMergeGroupReplay(ctx.env, payload, Number(ctx.historyId))
  const { db, pointer, groupSnapshot, groupPayload, association, children } = loaded
  const generation = Number(association.reversal_generation)
  if (pointer.generation !== generation || groupSnapshot.generation !== generation) {
    throw new UndoConflictError('The saved group reversal generation is inconsistent.')
  }
  const appliedCount = children.filter((child) => child.status === 'applied').length
  const terminal = ctx.direction === 'undo' ? appliedCount === 0 : appliedCount === children.length
  if (pointer.mergeVersion===3 && ctx.direction==='redo' && children.some(row=>row.status==='applied'
    && row.reversal.fingerprintPending!==false && row.reversal.fingerprintPending!==true)) {
    throw new UndoConflictError('A current group child is missing its finalization state.',UNDO_HISTORY_STALE_CODE)
  }
  const pendingReceipt=children.filter(row=>row.status==='applied' && row.reversal.fingerprintPending===true)
  if (pointer.mergeVersion===3 && ctx.direction==='redo' && association.history_status==='recorded'
    && (Number(association.history_reversible)!==0 || pendingReceipt.length!==1)) {
    throw new UndoConflictError('The recorded group redo has no pending authoritative receipt.',UNDO_HISTORY_STALE_CODE)
  }
  assertStockRemovalRight(ctx.direction, children.slice(appliedCount).map((child) => child.reversal), ctx.user)
  if(pointer.mergeVersion===3 && ctx.direction==='redo' && pendingReceipt.length) {
    if(pendingReceipt.length!==1 || pendingReceipt[0].id!==children[appliedCount-1]?.id
      || (terminal ? generation!==expectedGeneration+1 : generation!==expectedGeneration)) {
      throw new UndoConflictError('The pending group redo receipt has a stale generation or prefix.',UNDO_HISTORY_STALE_CODE)
    }
    await finalizeProductMergeGroupRedoReceipt(loaded,pendingReceipt[0],generation)
    return {complete:terminal,continuation_required:!terminal,processed_children:0,pending_children:children.length-appliedCount,generation}
  }
  if (generation === expectedGeneration + 1 && terminal) {
    return { complete: true, continuation_required: false, processed_children: 0, pending_children: 0, generation }
  }
  if (generation !== expectedGeneration) throw new UndoConflictError('This group reversal generation is stale.', UNDO_HISTORY_STALE_CODE)
  const targetIndex = ctx.direction === 'undo' ? appliedCount - 1 : appliedCount
  if (targetIndex < 0 || targetIndex >= children.length) {
    throw new UndoConflictError(`This group merge is already ${ctx.direction === 'undo' ? 'reversed' : 'applied'}.`, UNDO_ALREADY_DONE_CODE)
  }
  const preparedGroupGraph = pointer.mergeVersion===3 ? await prepareAtomicMergeGraphReceipt(db, children.map(row=>row.reversal)) : undefined
  // The graph guard compares the saved receipt exactly. Only when a step has failed on a guard is the live graph read, to see whether 0313's cost
  // rounding alone moved it (costRoundedGroupGraphState); the normal path makes no extra statement.
  let acceptedGroupGraph: string | undefined
  const newGroupGraphGuard = () => preparedGroupGraph
    ? productMergeGroupGraphGuard(preparedGroupGraph.graph, pointer.snapshotId, groupPayload, generation, acceptedGroupGraph) : undefined
  let groupGraphGuard = newGroupGraphGuard()
  const acceptGroupRounding = async (error: unknown): Promise<boolean> => {
    if (!preparedGroupGraph || acceptedGroupGraph !== undefined || !/merge_state_conflict|malformed JSON|product_merge_group_.*guard|constraint/i.test(String(error))) return false
    acceptedGroupGraph = await costRoundedGroupGraphState(db, preparedGroupGraph.graph, groupPayload).catch(() => undefined)
    if (acceptedGroupGraph === undefined) return false
    groupGraphGuard = newGroupGraphGuard()
    return true
  }
  const child = children[targetIndex]
  const final = ctx.direction === 'undo' ? targetIndex === 0 : targetIndex === children.length - 1
  const nextPrefixFingerprint = final
    ? await productMergeGroupPrefixFingerprint(groupSnapshot.review_id, groupSnapshot.group_key, groupSnapshot.child_snapshot_ids, generation + 1)
    : groupSnapshot.prefix_fingerprint
  if (ctx.direction === 'undo') {
    const currentGraphGuards: AtomicMergeStatement[] = []
    await assertMergeStateUnchanged(db, [child.reversal], child.reversal.mergedStateFingerprint, currentGraphGuards)
    const statements = await buildMergeReversalStatements(ctx.env, child.reversal, getActionTier(ctx.user, 'products', 'image') === 'full')
    const timestamps = productMergeGroupPredecessorTimestamps(child, children[targetIndex - 1])
    const completion = productMergeGroupCompletionStatements({
      direction: ctx.direction, user: ctx.user, historyId: Number(ctx.historyId), groupSnapshotId: pointer.snapshotId,
      groupSnapshot, association, child, generation, final, nextPrefixFingerprint, graph:preparedGroupGraph,
    })
    statements.unshift(completion[0], ...(groupGraphGuard?[groupGraphGuard]:[]), ...currentGraphGuards, ...timestamps.before)
    if (pointer.mergeVersion === 3) {
      const outcome = parseMergeCostOutcome(child.reversal.costReviewOutcome)
      if (!outcome || !pointer.operationId) throw new UndoConflictError('The grouped merge cost receipt is invalid.')
      statements.push(...mergeCostUndoStatements(outcome, { historyId: Number(ctx.historyId), snapshotId: pointer.snapshotId,
        operationId: pointer.operationId, generation }, { id: ctx.user.id, name: actorSnapshot(ctx.user) }))
    }
    statements.push(...timestamps.after, ...completion.slice(1))
    for (;;) try { await executeStockTransaction(db, statements, 'retry'); break } catch (error) {
      if (await acceptGroupRounding(error)) { statements[1] = groupGraphGuard!; continue }
      if (/malformed JSON|product_merge_group_guard|constraint/i.test(String(error))) {
        throw new UndoConflictError('This group merge changed concurrently. Nothing was reversed.', UNDO_RECORD_CHANGED_CODE)
      }
      throw error
    }
  } else {
    if (!productMergeGroupRedoFn) await import('../routes/products')
    for (;;) try { await productMergeGroupRedoFn!({
      env: ctx.env, db, user: ctx.user, reversal: child.reversal,
      reviewId: association.review_id, groupOrdinal: Number(association.group_ordinal), groupKey: association.group_key,
      childSnapshotId: child.id, childOrdinal: targetIndex, historyId: Number(ctx.historyId), generation,
      operationId: String(child.reversal.operationId || ''),
      graphReversals:preparedGroupGraph ? children.map(row=>row.reversal) : undefined, graphGuards:groupGraphGuard?[groupGraphGuard]:undefined,
      redoDupIds: children.slice(targetIndex).map(row => Number(row.reversal.dupId)),
      completionStatements: (freshReversal, graph) => productMergeGroupCompletionStatements({
        direction: ctx.direction, user: ctx.user!, historyId: Number(ctx.historyId), groupSnapshotId: pointer.snapshotId,
        groupSnapshot, association, child, generation, final, nextPrefixFingerprint, freshReversal, graph,
      }),
    }); break } catch (error) {
      if (await acceptGroupRounding(error)) continue
      throw error
    }
    try { await finalizeProductMergeGroupRedoReceipt(loaded,child,final?generation+1:generation,preparedGroupGraph?.schema) }
    catch(error) {
      if(pointer.mergeVersion===3) throw productMergeGroupRedoCommitted(association,generation)
      throw error
    }
  }
  const pending = ctx.direction === 'undo' ? targetIndex : children.length - targetIndex - 1
  await announceChange(ctx, 'products', { action: 'update' })
  await announceChange(ctx, 'inventory', { action: 'update' })
  return {
    complete: final,
    continuation_required: !final,
    processed_children: 1,
    pending_children: pending,
    generation: final ? generation + 1 : generation,
  }
}

async function replayProductRemove(payload: Record<string, unknown>, ctx: UndoApplierContext): Promise<UndoApplierOutcome> {
  if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative product removal history is required.')
  const operationId = typeof payload.operation_id === 'string' ? payload.operation_id : ''
  const pointerGeneration = Number(payload.generation)
  const expectedGeneration = Number(ctx.generation)
  if (!operationId || !Number.isSafeInteger(pointerGeneration) || pointerGeneration < 0
    || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0 || pointerGeneration !== expectedGeneration) {
    throw new UndoConflictError('An exact product removal generation is required.', UNDO_HISTORY_STALE_CODE)
  }
  const db = getDb(ctx.env)
  const operation = await db.prepare(`SELECT * FROM product_remove_operations
    WHERE operation_id=@operation AND action_history_id=@history`).get<ProductRemoveOperationRow>({ operation: operationId, history: ctx.historyId })
  if (!operation?.undo_snapshot_id) throw new UndoConflictError('The saved product removal is unavailable.')
  const targetStatus = ctx.direction === 'undo' ? 'reversed' : 'undo_ready'
  if (Number(operation.generation) === expectedGeneration + 1 && operation.status === targetStatus) {
    return { complete: true, continuation_required: false, processed_children: 0, pending_children: 0, generation: Number(operation.generation) }
  }
  if (Number(operation.generation) !== expectedGeneration
    || operation.status !== (ctx.direction === 'undo' ? 'undo_ready' : 'reversed')) {
    throw new UndoConflictError('This product removal generation is stale.', UNDO_HISTORY_STALE_CODE)
  }
  const snapshotRow = await db.prepare('SELECT payload_json FROM undo_snapshots WHERE id=@snapshot AND kind=@kind')
    .get<{ payload_json: string }>({ snapshot: operation.undo_snapshot_id, kind: PRODUCT_REMOVE_ACTION_KIND })
  let snapshot
  try { snapshot = parseProductRemoveSnapshot(JSON.parse(snapshotRow?.payload_json || 'null')) }
  catch { throw new UndoConflictError('The saved product removal details are invalid.') }
  if (snapshot.operation_id !== operation.operation_id || snapshot.plan.product_id !== Number(operation.product_id)
    || await productRemovePlanDigest(snapshot.plan) !== operation.plan_digest) {
    throw new UndoConflictError('The saved product removal details do not match their receipt.')
  }
  const transitionStamp = new Date().toISOString()
  const transitionRequestId = `${ctx.historyId}:${ctx.direction}:${expectedGeneration}`
  try {
    await executeStockTransaction(db, productRemoveReplayStatements({ snapshot, operation, direction: ctx.direction,
      historyId: Number(ctx.historyId), expectedGeneration, user: ctx.user, transitionStamp, transitionRequestId }), 'retry')
  } catch (error) {
    const activeGuard = productStockGuardError(error)
    if (activeGuard) throw activeGuard
    if (/malformed JSON|product_remove_.*guard|constraint/i.test(String(error))) {
      throw new UndoConflictError('This removed product changed concurrently. Nothing was replayed.', UNDO_RECORD_CHANGED_CODE)
    }
    throw error
  }
  // Removing or restoring a product changes the product lists; the generic bump after an applier covers only stock (merge appliers are handled by the caller).
  await bumpChange(ctx, ['products'])
  await announceChange(ctx, 'products', { action: ctx.direction === 'undo' ? 'restore' : 'delete', id: snapshot.plan.product_id })
  await announceChange(ctx, 'inventory', { action: 'update' })
  return { complete: true, continuation_required: false, processed_children: 1, pending_children: 0, generation: expectedGeneration + 1 }
}

// branch.update records the PRE-edit fields as its undo payload and the
// POST-edit fields as its redo payload. The payload a replay is NOT running is
// therefore the state the row must still be in: an undo expects the redo
// payload's fields, a redo the undo payload's. Read from the history row
// itself, never from the request, and refused when it is missing.
async function branchReplayExpectedFields(
  db: ReturnType<typeof getDb>, id: number, ctx: UndoApplierContext,
): Promise<BranchWriteFields> {
  const refuse = () => new UndoConflictError('This branch edit has no recorded result to check against, so it cannot be replayed safely. Edit the branch directly instead.', UNDO_RECORD_CHANGED_CODE)
  if (!ctx.historyId) throw refuse()
  const row = await db.prepare('SELECT undo_payload, redo_payload FROM action_history WHERE id = ?')
    .get<{ undo_payload: string | null; redo_payload: string | null }>([ctx.historyId])
  const raw = row ? (ctx.direction === 'undo' ? row.redo_payload : row.undo_payload) : null
  let other: Record<string, unknown> | null = null
  try { other = raw ? JSON.parse(raw) as Record<string, unknown> : null } catch (_) { other = null }
  if (!other || other.applier !== 'branch.update' || Number(other.id) !== id
    || !other.fields || typeof other.fields !== 'object' || Array.isArray(other.fields)) {
    throw refuse()
  }
  return other.fields as BranchWriteFields
}

function mergeReplayGallerySql(): string {
  return `(SELECT json_group_array(json_array(id,product_id,image_path,sort_order,created_at,revision)) FROM (
    SELECT i.*,COALESCE(r.revision,0) AS revision FROM product_images i
    LEFT JOIN stock_session_revisions r ON r.entity_type='product_image' AND r.entity_key=CAST(i.id AS TEXT)
    WHERE i.product_id IN (@keeper,@discarded) ORDER BY i.id))`
}

export async function mergeReplayColumns(db: ReturnType<typeof getDb>): Promise<Map<string, string[]>> {
  const tables = [...new Set(['products', 'product_images', 'product_batches', 'branch_stock', 'branch_batch_stock', 'inventory_movements',
    'stock_session_members', 'promotion_rules', 'sale_item_batch_allocations', 'return_item_batch_allocations', ...MERGE_REPARENT_TABLES.map(row => row.table)])]
  const rows = await db.prepare(`SELECT t.value table_name,p.name FROM json_each(@tables) t JOIN pragma_table_info(t.value) p ORDER BY t.value,p.cid`)
    .all<{ table_name: string; name: string }>({ tables: JSON.stringify(tables) })
  const columns = new Map<string, string[]>()
  for (const row of rows) {
    const names = columns.get(row.table_name) || []
    names.push(row.name)
    columns.set(row.table_name, names)
  }
  return columns
}

export function mergeReplayGraphSql(reversal: MergeReversal | MergeReversal[], schema: Map<string, string[]>): AtomicMergeStatement {
  const list=Array.isArray(reversal)?reversal:[reversal]
  const reads = mergeFingerprintReads(list, true)
  if(Array.isArray(reversal)) {
    reads.push({key:'currentCostEntries',sql:'SELECT * FROM product_cost_entries WHERE product_id IN (SELECT value FROM json_each(@mergeReceiptProducts))'})
    reads.push({key:'graphRevisions',sql:`SELECT entity_type,entity_key,revision FROM stock_session_revisions WHERE
      (entity_type='product' AND entity_key IN (SELECT CAST(value AS TEXT) FROM json_each(@mergeReceiptProducts))) OR
      (entity_type='product_image' AND entity_key IN (SELECT CAST(id AS TEXT) FROM product_images WHERE product_id IN (SELECT value FROM json_each(@mergeReceiptProducts))))`})
  } else reads.push({ key: 'currentCostEntries', sql: 'SELECT * FROM product_cost_entries WHERE product_id IN (?,?)', params: [reversal.keeperId, reversal.dupId] })
  const params: Record<string, unknown> = Array.isArray(reversal)?{mergeReceiptProducts:JSON.stringify([...new Set(list.flatMap(row=>[row.keeperId,row.dupId]))].sort((a,b)=>a-b))}:{}
  const bindings: unknown[] = []
  let sql = "json('{}')"
  for (const [index, read] of reads.entries()) {
    const wildcard = read.sql.match(/^SELECT \* FROM (\w+)/)
    const projection = read.sql.match(/^SELECT ([\s\S]+?) FROM /)?.[1]
    const columns = wildcard ? schema.get(wildcard[1])?.filter(name => !SORTED_LATER_COLUMNS.includes(name)) : projection?.split(',').map(value => value.trim().match(/(?: AS )?(\w+)$/i)?.[1])
    if (!columns?.length || columns.some(name => !name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
      throw new UndoConflictError('Missing merge graph schema.')
    }
    let binding = 0
    const query = read.sql.replace(/\?/g, () => {
      const slot = bindings.length
      bindings.push((read.params || [])[binding++] ?? null)
      return `json_extract(@mergeGraphBindings,'$[${slot}]')`
    })
    if (binding !== (read.params || []).length) throw new UndoConflictError('Invalid merge graph bindings.')
    const values = columns.map(name => `live."${name}"`)
    const encoded = values.map(value => `json_array(typeof(${value}),CASE WHEN typeof(${value})='real' THEN printf('%!.17g',${value}) ELSE ${value} END)`)
    const groups = chunk(encoded, 15).map(group => `json_array(${group.join(',')})`)
    const row = `json_array(${groups.join(',')})`
    const rows = `(SELECT json_group_array(json(row)) FROM (SELECT ${row} row FROM (${query}) live ORDER BY ${values.join(',')}))`
    const key = read.key.replaceAll('"', '')
    params[`mergeColumns${index}`] = JSON.stringify(columns)
    sql = `json_set(${sql},'$."${key}"',json_array(json(@mergeColumns${index}),json(${rows})))`
  }
  params.mergeGraphBindings = JSON.stringify(bindings)
  if (sql.length > 65536 || Object.keys(params).length > 85) throw new UndoConflictError('This merge graph is too large to replay safely.')
  return { sql, params }
}

export async function prepareAtomicMergeGraphReceipt(db: ReturnType<typeof getDb>, reversal: MergeReversal | MergeReversal[]): Promise<AtomicMergeGraphReceipt> {
  const schema = await mergeReplayColumns(db)
  return { schema, graph: mergeReplayGraphSql(reversal, schema) }
}

export function captureProductMergeGroupGraph(graph:AtomicMergeStatement,review:string,ordinal:number,generation:number):AtomicMergeStatement[] {
  const where=`id=(SELECT CAST(json_extract(h.undo_payload,'$.snapshot_id') AS INTEGER) FROM product_conflict_action_groups g JOIN action_history h ON h.id=g.action_history_id WHERE g.review_id=@receiptReview AND g.ordinal=@receiptOrdinal) AND kind='product.merge.group'`
  return [{sql:`UPDATE undo_snapshots SET payload_json=json_set(payload_json,'$.graph_receipt',json_object('version',1,'generation',@receiptGeneration,
      'operation_id',(SELECT operation_id FROM product_conflict_action_groups WHERE review_id=@receiptReview AND ordinal=@receiptOrdinal),
      'applied_prefix',(SELECT COUNT(*) FROM product_conflict_action_group_members WHERE review_id=@receiptReview AND group_ordinal=@receiptOrdinal AND role='merged' AND status IN ('history_pending','undo_ready')),
      'graph_state',printf('%s',${graph.sql}))) WHERE ${where}`,
    params:{...graph.params,receiptReview:review,receiptOrdinal:ordinal,receiptGeneration:generation}},
    {sql:`SELECT CASE WHEN EXISTS(SELECT 1 FROM undo_snapshots WHERE ${where} AND length(CAST(json_extract(payload_json,'$.graph_receipt.graph_state') AS BLOB))<=131072)
      THEN 1 ELSE json_extract('', '$') END AS product_merge_group_graph_size_guard`,params:{receiptReview:review,receiptOrdinal:ordinal}}]
}

/** The live graph text when it differs from the saved text only by 0313 cost rounding, else the saved text. The guard then compares the live graph with itself at commit, so a race is still caught. */
export async function costRoundedGraphState(db: ReturnType<typeof getDb>, graph: AtomicMergeStatement, saved: string): Promise<string> {
  const row = await db.prepare(`SELECT ${graph.sql} AS state`).get<{ state: unknown }>(graph.params)
  const live = row?.state
  return typeof live === 'string' && live !== saved && mergeGraphStateDiffersOnlyByCostRounding(saved, live) ? live : saved
}

/** The live group graph text when it differs from the receipt's saved text only by 0313 cost rounding; undefined when it is identical or differs otherwise. */
async function costRoundedGroupGraphState(db: ReturnType<typeof getDb>, graph: AtomicMergeStatement, payload: string): Promise<string | undefined> {
  let saved: unknown
  try { saved = (JSON.parse(payload) as { graph_receipt?: { graph_state?: unknown } }).graph_receipt?.graph_state } catch { return undefined }
  if (typeof saved !== 'string') return undefined
  const live = await costRoundedGraphState(db, graph, saved)
  return live === saved ? undefined : live
}

export function productMergeGroupGraphGuard(graph:AtomicMergeStatement,snapshotId:number,payload:string,generation:number,acceptedState?:string):AtomicMergeStatement {
  let saved:ProductMergeGroupSnapshot|null=null
  try { saved=strictProductMergeGroupSnapshot(JSON.parse(payload)) } catch { saved=null }
  if(!saved?.graph_receipt || saved.generation!==generation || saved.graph_receipt.generation!==generation) throw new UndoConflictError('The committed group graph receipt is missing or stale.')
  return {sql:`SELECT CASE WHEN EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@receiptSnapshot AND kind='product.merge.group' AND payload_json IS @receiptPayload)
    AND EXISTS(SELECT 1 FROM product_conflict_action_groups g JOIN action_history h ON h.id=g.action_history_id
      WHERE CAST(json_extract(h.undo_payload,'$.snapshot_id') AS INTEGER)=@receiptSnapshot AND g.operation_id=@receiptOperation
        AND g.reversal_generation=@receiptGeneration AND (SELECT COUNT(*) FROM product_conflict_action_group_members m WHERE m.review_id=g.review_id AND m.group_ordinal=g.ordinal AND m.role='merged' AND m.status IN ('history_pending','undo_ready'))=@receiptPrefix)
    AND ${graph.sql} IS @receiptState THEN 1 ELSE json_extract('', '$') END AS product_merge_group_graph_guard`,
    params:{...graph.params,receiptSnapshot:snapshotId,receiptPayload:payload,receiptState:acceptedState ?? saved.graph_receipt.graph_state,receiptOperation:saved.graph_receipt.operation_id,receiptGeneration:generation,receiptPrefix:saved.graph_receipt.applied_prefix}}
}

function mergeReplayStateSql(graph: AtomicMergeStatement): string {
  return `json_object('generation',@nextGeneration,'direction',@direction,'from_generation',@generation,
    'keeper_revision',COALESCE((SELECT revision FROM stock_session_revisions WHERE entity_type='product' AND entity_key=CAST(@keeper AS TEXT)),0),
    'duplicate_revision',COALESCE((SELECT revision FROM stock_session_revisions WHERE entity_type='product' AND entity_key=CAST(@discarded AS TEXT)),0),
    'gallery_state',printf('%s',${mergeReplayGallerySql()}),'graph_version',2,'graph_state',printf('%s',${graph.sql}))`
}

/**
 * The saved single-merge receipt, or the live receipt when the two differ only by 0313 cost rounding (and the rounded products' revisions it bumped).
 * The predicate then compares the live graph and revisions with themselves at commit, so a race is still caught.
 */
export async function costRoundedReplayState(db: ReturnType<typeof getDb>, reversal: MergeReversal, state: MergeCostReplayState, graph: AtomicMergeStatement): Promise<MergeCostReplayState> {
  const live = (await db.prepare(`SELECT ${graph.sql} AS state`).get<{ state: unknown }>(graph.params))?.state
  const rounded = typeof live === 'string' && live !== state.graph_state ? mergeGraphStateCostRounding(state.graph_state, live) : null
  if (typeof live !== 'string' || !rounded) return state
  // The key is bound as text, as the receipt's own revision read binds it (mergeReplayStateSql).
  const revision = async (id: number): Promise<number> => Number((await db.prepare(
    "SELECT COALESCE((SELECT revision FROM stock_session_revisions WHERE entity_type='product' AND entity_key=?),0) AS revision").get<{ revision: number }>([String(id)]))?.revision)
  const next = { keeper: await revision(Number(reversal.keeperId)), duplicate: await revision(Number(reversal.dupId)) }
  const accepted = (savedRevision: number, liveRevision: number, id: unknown) =>
    liveRevision - savedRevision === (rounded.get(String(id)) ?? 0)
  if (!accepted(state.keeper_revision, next.keeper, reversal.keeperId) || !accepted(state.duplicate_revision, next.duplicate, reversal.dupId)) return state
  return { ...state, graph_state: live, keeper_revision: next.keeper, duplicate_revision: next.duplicate }
}

function mergeReplayStateValid(state: MergeCostReplayState | undefined, generation: number): state is MergeCostReplayState {
  return !!state && state.generation === generation && Number.isSafeInteger(generation) && generation >= 0
    && (generation === 0 ? state.direction === 'apply' && state.from_generation === -1
      : ['undo','redo'].includes(state.direction) && state.from_generation === generation - 1)
    && Number.isSafeInteger(state.keeper_revision) && state.keeper_revision >= 0
    && Number.isSafeInteger(state.duplicate_revision) && state.duplicate_revision >= 0
    && typeof state.gallery_state === 'string' && state.graph_version === 2 && typeof state.graph_state === 'string'
}

function mergeReplayGraphPredicate(reversal: MergeReversal, state: MergeCostReplayState, graph: AtomicMergeStatement): AtomicMergeStatement {
  return { sql: `COALESCE((SELECT revision FROM stock_session_revisions WHERE entity_type='product' AND entity_key=CAST(@keeper AS TEXT)),0)=@keeperRevision
    AND COALESCE((SELECT revision FROM stock_session_revisions WHERE entity_type='product' AND entity_key=CAST(@discarded AS TEXT)),0)=@duplicateRevision
    AND ${mergeReplayGallerySql()} IS @galleryState AND ${graph.sql} IS @graphState`,
  params: { keeper: String(reversal.keeperId), discarded: String(reversal.dupId), keeperRevision: state.keeper_revision,
    duplicateRevision: state.duplicate_revision, galleryState: state.gallery_state, graphState: state.graph_state, ...graph.params } }
}

export async function mergeCostContinuationGuard(db: ReturnType<typeof getDb>, reversal: MergeReversal, snapshotId: number, payload: string): Promise<AtomicMergeStatement> {
  const state = reversal.costReviewState
  if (!state || !mergeReplayStateValid(state, state.generation)) throw new UndoConflictError('The previous merge has no current cost dependency receipt.')
  const { graph } = await prepareAtomicMergeGraphReceipt(db, reversal)
  const build = (graphState: string) => {
    const predicate = mergeReplayGraphPredicate(reversal, { ...state, graph_state: graphState }, graph)
    return {
      condition: `EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@continuationSnapshot AND kind='product.merge' AND status='applied' AND payload_json IS @continuationPayload) AND (${predicate.sql})`,
      params: { ...predicate.params, continuationSnapshot: snapshotId, continuationPayload: payload },
    }
  }
  let guard = build(state.graph_state)
  if (!await db.prepare(`SELECT 1 AS valid WHERE ${guard.condition}`).get(guard.params)) {
    // Only after the exact guard failed is the live receipt read: a receipt saved before a deploy lacks a column its migration added (RECEIPT_STATE_COLUMNS).
    // The guard then compares the live graph with itself at commit, so a race is still caught.
    const live = (await db.prepare(`SELECT ${graph.sql} AS state`).get<{ state: unknown }>(graph.params))?.state
    if (typeof live !== 'string' || !mergeGraphStateAddedColumnsOnly(state.graph_state, live)) throw new UndoConflictError('The previous merge cost dependencies changed.')
    guard = build(live)
    if (!await db.prepare(`SELECT 1 AS valid WHERE ${guard.condition}`).get(guard.params)) throw new UndoConflictError('The previous merge cost dependencies changed.')
  }
  return { sql: `SELECT CASE WHEN ${guard.condition} THEN 1 ELSE json_extract('', '$') END AS merge_cost_continuation_guard`, params: guard.params }
}

async function finalizeMergeCostGraph(
  db: ReturnType<typeof getDb>, snapshotId: number, historyId: number, operationId: string, prepared?: AtomicMergeGraphReceipt,
): Promise<boolean> {
  const row = await db.prepare(`SELECT s.payload_json,h.undo_payload,h.redo_payload,h.status,h.reversible FROM undo_snapshots s
    JOIN action_history h ON h.id=@history WHERE s.id=@snapshot AND s.kind='product.merge' AND s.status='applied'`)
    .get<{ payload_json: string; undo_payload: string; redo_payload: string; status: string; reversible: number }>({ history: historyId, snapshot: snapshotId })
  if (!row || row.undo_payload !== row.redo_payload) return false
  let saved: MergeReversal, pointer: Record<string, unknown>
  try { saved = JSON.parse(row.payload_json); pointer = JSON.parse(row.undo_payload) } catch { return false }
  if (saved.operationId !== operationId || !parseMergeCostOutcome(saved.costReviewOutcome) || !mergeReplayStateValid(saved.costReviewState, 0)
    || pointer.applier !== 'product.merge' || pointer.merge_version !== 3 || pointer.generation !== 0
    || pointer.snapshot_id !== snapshotId || pointer.operation_id !== operationId) return false
  if (!saved.fingerprintPending && row.status === 'undoable' && Number(row.reversible) === 1) return true
  if (!saved.fingerprintPending || row.status !== 'recorded' || Number(row.reversible) !== 0) return false
  const schema = prepared?.schema ?? await mergeReplayColumns(db)
  const predicate = mergeReplayGraphPredicate(saved, saved.costReviewState, mergeReplayGraphSql(saved, schema))
  const guards: AtomicMergeStatement[] = []
  const fingerprint = await mergeStateFingerprint(db, [saved], guards)
  await db.batch([{
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@snapshot AND status='applied' AND payload_json=@before)
      AND EXISTS(SELECT 1 FROM action_history WHERE id=@history AND status='recorded' AND reversible=0 AND undo_payload=@pointer AND redo_payload=@pointer)
      AND ${predicate.sql} THEN 1 ELSE json_extract('', '$') END AS merge_cost_initial_fingerprint_guard`,
    params: { snapshot: snapshotId, history: historyId, before: row.payload_json, pointer: row.undo_payload, ...predicate.params },
  }, ...guards, {
    sql: `UPDATE undo_snapshots SET payload_json=@payload,updated_at=CURRENT_TIMESTAMP WHERE id=@snapshot`,
    params: { snapshot: snapshotId, payload: JSON.stringify({ ...saved, fingerprintPending: false, mergedStateFingerprint: fingerprint }) },
  }, { sql: "UPDATE action_history SET reversible=1,status='undoable',updated_at=CURRENT_TIMESTAMP WHERE id=@history", params: { history: historyId } }])
  return true
}

async function replayMergeCostReview(payload: Record<string, unknown>, ctx: UndoApplierContext, snapshot: { id: number; status: string; payload_json: string }, reversal: MergeReversal): Promise<UndoApplierOutcome> {
  const refuse = () => new UndoConflictError('This merge review receipt is missing, stale, or changed.', UNDO_HISTORY_STALE_CODE)
  if (!ctx.user || !Number.isSafeInteger(ctx.historyId) || Number(ctx.historyId) <= 0
    || !Number.isSafeInteger(ctx.generation) || Number(ctx.generation) < 0 || Number(ctx.generation) >= Number.MAX_SAFE_INTEGER) throw refuse()
  if (getActionTier(ctx.user, 'products', 'merge_duplicates') !== 'full') throw new UndoConflictError('Current merge permission is required.')
  const outcome = parseMergeCostOutcome(reversal.costReviewOutcome)
  if (!outcome || outcome.keeperId !== Number(reversal.keeperId) || !String(reversal.operationId || '')) throw refuse()
  const db = getDb(ctx.env), historyId = Number(ctx.historyId), generation = Number(ctx.generation)
  const history = await db.prepare('SELECT id,status,reversible,undo_payload,redo_payload FROM action_history WHERE id=@id')
    .get<{ id: number; status: string; reversible: number; undo_payload: string; redo_payload: string }>({ id: historyId })
  let pointer: Record<string, unknown>
  try { pointer = JSON.parse(history?.undo_payload || '') } catch { throw refuse() }
  if (!history || history.undo_payload !== history.redo_payload || pointer.applier !== 'product.merge' || pointer.merge_version !== 3
    || pointer.snapshot_id !== snapshot.id || pointer.operation_id !== reversal.operationId || !Number.isSafeInteger(pointer.generation)
    || payload.snapshot_id !== snapshot.id || payload.operation_id !== reversal.operationId || payload.merge_version !== 3) throw refuse()
  const state = reversal.costReviewState
  if (!mergeReplayStateValid(state, Number(pointer.generation))) throw refuse()
  const eventJson = (alias: string) => `CASE WHEN json_valid(${alias}.details) THEN ${alias}.details ELSE '{}' END`
  const root = await db.prepare(`SELECT a.id,a.details FROM audit_logs a WHERE a.action='cost_override' AND a.entity='product' AND a.entity_id=@keeper
    AND json_extract(${eventJson('a')},'$.cost_review.version')=1 AND json_extract(${eventJson('a')},'$.cost_review.kind')='merge'
    AND json_extract(${eventJson('a')},'$.cost_review.operation_key')=@rootKey AND json_extract(${eventJson('a')},'$.cost_review.root_key')=@rootKey
    AND json_extract(${eventJson('a')},'$.cost_review.merge_operation_id')=@mergeOperation
    AND json_extract(${eventJson('a')},'$.cost_review.generation')=0
    AND json_extract(${eventJson('a')},'$.cost_review.before_key') IS @beforeKey
    AND json_extract(${eventJson('a')},'$.cost_review.fallback_usd') IS @usd AND json_extract(${eventJson('a')},'$.cost_review.fallback_khr') IS @khr
    AND EXISTS(SELECT 1 FROM audit_logs b WHERE b.action='cost_override' AND b.entity='product' AND b.entity_id=@keeper
      AND json_extract(${eventJson('b')},'$.cost_review.version')=1 AND json_extract(${eventJson('b')},'$.cost_review.kind') IN ('merge','merge_redo')
      AND json_extract(${eventJson('b')},'$.cost_review.operation_key')=@currentKey AND json_extract(${eventJson('b')},'$.cost_review.root_key')=@rootKey
      AND json_extract(${eventJson('b')},'$.cost_review.merge_operation_id')=@mergeOperation
      AND json_extract(${eventJson('b')},'$.cost_review.generation')=@eventGeneration
      AND json_extract(${eventJson('b')},'$.cost_review.before_key') IS @beforeKey
      AND json_extract(${eventJson('b')},'$.cost_review.fallback_usd') IS @usd AND json_extract(${eventJson('b')},'$.cost_review.fallback_khr') IS @khr)`)
    .get<{ id: number; details: string }>({ keeper: String(reversal.keeperId), rootKey: outcome.rootKey, currentKey: outcome.reviewKey,
      // The merge receipt records the keeper's fallback cost at 4 places (mergeCostReviewStatements), so it is matched at 4 places.
      beforeKey: outcome.beforeKey, usd: roundStoredCost(outcome.original.usd), khr: roundStoredCost(outcome.original.khr), mergeOperation: reversal.operationId,
      eventGeneration: state?.direction === 'undo' ? Number(pointer.generation) - 1 : Number(pointer.generation) })
  if (!root) throw refuse()
  const schema=await mergeReplayColumns(db)
  const committed = async (): Promise<MergeReversal | null> => {
    const row = await db.prepare(`SELECT s.payload_json,h.undo_payload,h.redo_payload FROM undo_snapshots s JOIN action_history h ON h.id=@history
      WHERE s.id=@snapshot AND json_extract(h.undo_payload,'$.snapshot_id')=s.id AND json_extract(h.undo_payload,'$.operation_id')=@operation
        AND json_extract(h.undo_payload,'$.merge_version')=3 AND json_extract(h.undo_payload,'$.generation')=@nextGeneration`)
      .get<{ payload_json: string; undo_payload: string; redo_payload: string }>({ history: historyId, snapshot: snapshot.id, operation: reversal.operationId, nextGeneration: generation + 1 })
    if (!row || row.undo_payload !== row.redo_payload) return null
    try {
      const saved = JSON.parse(row.payload_json) as MergeReversal, receipt = saved.costReviewState, proof = parseMergeCostOutcome(saved.costReviewOutcome)
      return receipt?.generation === generation + 1 && receipt.from_generation === generation && receipt.direction === ctx.direction
        && saved.operationId === reversal.operationId && proof?.rootKey === outcome.rootKey ? saved : null
    } catch { return null }
  }
  const reconcile = async (): Promise<void> => {
    if (ctx.direction !== 'redo') return
    const saved = await db.prepare('SELECT payload_json FROM undo_snapshots WHERE id=?').get<{ payload_json: string }>([snapshot.id])
    if (!saved) return
    let fresh: MergeReversal
    try { fresh = JSON.parse(saved.payload_json) as MergeReversal } catch { return }
    const receipt = fresh.costReviewState
    if (!fresh.fingerprintPending || receipt?.generation !== generation + 1 || receipt.direction !== 'redo') return
    const predicate = mergeReplayGraphPredicate(fresh, receipt, mergeReplayGraphSql(fresh, schema))
    const graphGuards: AtomicMergeStatement[] = []
    const fingerprint = await mergeStateFingerprint(db, [fresh], graphGuards)
    try {
      await db.batch([{
        sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@snapshot AND status='applied' AND payload_json=@before)
          AND EXISTS(SELECT 1 FROM action_history WHERE id=@history AND status='recorded' AND reversible=0
            AND json_extract(undo_payload,'$.generation')=@nextGeneration AND json_extract(undo_payload,'$.snapshot_id')=@snapshot)
          AND ${predicate.sql}
          THEN 1 ELSE json_extract('', '$') END AS merge_cost_fingerprint_guard`,
        params: { snapshot: snapshot.id, before: saved.payload_json, history: historyId, nextGeneration: generation + 1,
          ...predicate.params },
      }, ...graphGuards,
      { sql: `UPDATE undo_snapshots SET payload_json=json_set(payload_json,'$.fingerprintPending',json('false'),'$.mergedStateFingerprint',@fingerprint) WHERE id=@snapshot`,
        params: { fingerprint, snapshot: snapshot.id } },
      { sql: "UPDATE action_history SET status='undoable',reversible=1 WHERE id=@history", params: { history: historyId } }])
    } catch { /* The committed receipt remains recorded until its exact graph can be reconciled. */ }
  }
  if (pointer.generation === generation + 1 && state?.generation === generation + 1 && state.from_generation === generation && state.direction === ctx.direction) {
    await reconcile().catch(() => {})
    return { complete: true, continuation_required: false, processed_children: 0, pending_children: 0, generation: generation + 1 }
  }
  const fromStatus = ctx.direction === 'undo' ? 'undoable' : 'redoable'
  if (pointer.generation !== generation || history.status !== fromStatus || !Number(history.reversible)
    || snapshot.status !== (ctx.direction === 'undo' ? 'applied' : 'reversed')) throw refuse()
  const guards: AtomicMergeStatement[] = [{
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM action_history WHERE id=@history AND status=@fromStatus AND reversible=1
      AND undo_payload=@pointer AND redo_payload=@pointer)
      AND EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@snapshot AND status=@snapshotStatus AND payload_json=@snapshotPayload)
      AND EXISTS(SELECT 1 FROM audit_logs WHERE id=@root AND details=@rootDetails)
      THEN 1 ELSE json_extract('', '$') END AS merge_cost_replay_guard`,
    params: { history: historyId, fromStatus, pointer: history.undo_payload, snapshot: snapshot.id, snapshotStatus: snapshot.status, snapshotPayload: snapshot.payload_json,
      root: root.id, rootDetails: root.details },
  }]
  // The receipt guard compares the saved receipt exactly. Only when that has failed is the live receipt read, to see whether 0313's cost rounding alone
  // moved it (costRoundedReplayState); the normal path makes no extra statement.
  const revisionGuard = (receipt: MergeCostReplayState): AtomicMergeStatement => {
    const graphStatement = mergeReplayGraphSql(reversal, schema)
    const predicate = mergeReplayGraphPredicate(reversal, receipt, graphStatement)
    return { sql: `SELECT CASE WHEN ${predicate.sql} THEN 1 ELSE json_extract('', '$') END AS merge_cost_revision_guard`, params: predicate.params }
  }
  if (state) guards.push(revisionGuard(state))
  const guardCount = guards.length
  const complete = (fresh: MergeReversal): AtomicMergeStatement[] => {
    const graph=mergeReplayGraphSql(fresh,schema)
    return [{
    sql: `UPDATE undo_snapshots SET status=@status,payload_json=json_set(@payload,'$.costReviewState',${mergeReplayStateSql(graph)}),updated_at=CURRENT_TIMESTAMP WHERE id=@snapshot`,
    params: { status: ctx.direction === 'undo' ? 'reversed' : 'applied', payload: JSON.stringify(fresh), nextGeneration: generation + 1,
      direction: ctx.direction, generation, keeper: String(reversal.keeperId), discarded: String(reversal.dupId), snapshot: snapshot.id, ...graph.params },
  }, {
    sql: `UPDATE action_history SET status=@status,reversible=@reversible,last_error=NULL,
      undo_payload=json_set(undo_payload,'$.generation',@nextGeneration),redo_payload=json_set(redo_payload,'$.generation',@nextGeneration),
      updated_at=CURRENT_TIMESTAMP WHERE id=@history`,
    params: { status: ctx.direction === 'undo' ? 'redoable' : 'recorded', reversible: ctx.direction === 'undo' ? 1 : 0, nextGeneration: generation + 1, history: historyId },
  }, {sql:`SELECT CASE WHEN length(CAST(json_extract(payload_json,'$.costReviewState.graph_state') AS BLOB))<=131072 THEN 1 ELSE json_extract('', '$') END AS merge_cost_graph_size_guard FROM undo_snapshots WHERE id=@snapshot`,params:{snapshot:snapshot.id}}]
  }
  const user = ctx.user
  const attempt = async (): Promise<void> => {
    guards.length = guardCount
    if (ctx.direction === 'undo') {
      await assertMergeStateUnchanged(db, [reversal], reversal.mergedStateFingerprint, guards)
      const statements = await buildMergeReversalStatements(ctx.env, reversal, getActionTier(ctx.user, 'products', 'image') === 'full')
      await executeStockTransaction(db, [...guards, ...statements,
        ...mergeCostUndoStatements(outcome, { historyId, snapshotId: snapshot.id, operationId: String(reversal.operationId), generation }, { id: user.id, name: actorSnapshot(user) }),
        ...complete(reversal)], 'retry')
    } else {
      if (!state || state.generation !== generation || state.direction !== 'undo'
        || !Number.isSafeInteger(state.keeper_revision) || !Number.isSafeInteger(state.duplicate_revision)) throw refuse()
      if (!mergeFoldFn) await import('../routes/products')
      const keeper = await db.prepare('SELECT id,name,is_active FROM products WHERE id=?').get<{ id: number; name: string | null; is_active: number }>([reversal.keeperId])
      const discarded = await db.prepare('SELECT id,name,image_path,is_active FROM products WHERE id=?').get<{ id: number; name: string | null; image_path: string | null; is_active: number }>([reversal.dupId])
      if (!keeper?.is_active || !discarded?.is_active) throw refuse()
      const branches = await db.prepare('SELECT id,name FROM branches').all<{ id: number; name: string }>()
      await mergeFoldFn!(ctx.env, db, ctx.user, keeper, discarded, new Map(branches.map(row => [row.id, row.name])),
        reversal.mergeContext || 'redo merge', reversal.stockDisposition || 'merge', savedBulkClusterEconomics(reversal), reversal.keeperChoice,
        { outcome, operationId: String(reversal.operationId), generation: generation + 1, guards, complete: fresh => {
          preserveBulkClusterPlan(reversal, fresh)
          return complete({ ...fresh, fingerprintPending: true })
        } }, reversal.removal)
      await reconcile()
    }
  }
  let triedRounding = false
  for (;;) try {
    await attempt()
    break
  } catch (error) {
    if (await committed().catch(() => null)) {
      await reconcile().catch(() => {})
      return { complete: true, continuation_required: false, processed_children: 0, pending_children: 0, generation: generation + 1 }
    }
    const guardFailed = (error instanceof Error && error.message === 'merge_state_conflict') || /malformed JSON|merge_cost_.*guard/i.test(String(error))
    if (state && !triedRounding && guardFailed) {
      triedRounding = true
      const receipt: MergeCostReplayState = await costRoundedReplayState(db, reversal, state, mergeReplayGraphSql(reversal, schema)).catch(() => state)
      if (receipt !== state) { guards[guardCount - 1] = revisionGuard(receipt); continue }
    }
    if (guardFailed) {
      throw new UndoConflictError('This merge changed concurrently. Nothing was replayed.', UNDO_RECORD_CHANGED_CODE)
    }
    throw error
  }
  await announceChange(ctx, 'products', { action: 'update' })
  await announceChange(ctx, 'inventory', { action: 'update' })
  return { complete: true, continuation_required: false, processed_children: 1, pending_children: 0, generation: generation + 1 }
}

const APPLIERS: Record<string, UndoApplierDef> = {
  [CUSTOMER_GENDER_RESTORATION_KIND]: { permission: 'contacts', action: 'edit', run: replayCustomerGenderRestoration },
  // 6.0.992 update of a locked return's money details: full Returns access with Edit, checked again inside the replay.
  [RETURN_LEGACY_CONVERT_KIND]: { permission: 'returns', action: 'edit', run: replayLegacyReturnConversion },
  // Set Out of Stock (lib/stockClear.ts): every unit goes back to its own date, or all are taken again.
  'stock.clear': {
    permission: 'inventory', action: 'adjust',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Stock correction history context is required.')
      const { replayStockClear } = await import('./stockClear')
      await replayStockClear(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  // Sorting of old losses (lib/lossSorting.ts): 'all' is the administrator's right, checked again inside the replay.
  'loss.sort': {
    permission: 'all',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Loss sorting history context is required.')
      const { replayLossSorting } = await import('./lossSorting')
      await replayLossSorting(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  // Scoped Set (lib/stockLotAdjustment.ts): the server moves exactly the
  // recorded lot and branch delta of one generation and refuses 409 when the
  // lot or branch can no longer cover it.
  'stock.quantity_set': {
    permission: 'inventory', action: 'adjust',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Stock correction history context is required.')
      const { replayStockLotSet } = await import('./stockLotAdjustment')
      // The task board of the Set's branch moves with its Undo or Redo (the Set's count was taken back or restored): the replay names the namespaces, the route's ONE bump carries them.
      const moved = await replayStockLotSet(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
      if (Array.isArray(moved) && moved.length) await bumpChange(ctx, moved)
    },
  },
  // N6 stock-in line edit (lib/stockInLineEdit.ts): same delta replay
  // contract as the scoped Set above (the recorded change, refused only when
  // the units it needs are gone); a cost edit also needs the cost-entry
  // permission, checked inside the replay.
  'stock.session_line_edit': {
    permission: 'inventory', action: 'adjust',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Stock-in line edit history context is required.')
      const { replayStockInLineEdit } = await import('./stockInLineEdit')
      await replayStockInLineEdit(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  'stock.transfer': {
    permission: 'branches', action: 'transfer',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Transfer history context is required.')
      const { replayTransferOperation } = await import('./transferOperation')
      await replayTransferOperation(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  [STOCK_SESSION_KIND]: {
    permission: 'inventory',
    action: 'adjust',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Stock session history context is required.')
      await replayStockSession(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload, ctx.stockSessionQueryBudget)
    },
  },
  'sale.status.bulk': {
    permission: 'sales', action: 'bulk',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative history identity required.')
      await noteProducts(ctx, await replaySaleBulkStatus(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload))
    },
  },
  [BULK_UPDATE_KIND]: {
    permission: 'sales', action: 'bulk',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative history identity required.')
      await replaySaleBulkUpdate(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  [BULK_CUSTOMER_UPDATE_KIND]: {
    // Legacy rows used this applier for both one- and multi-sale customer
    // updates. Their historical outer gate was sales:customer; the replay
    // helper rechecks the live snapshot size and additionally requires
    // sales:bulk before any legacy multi-sale write.
    permission: 'sales', action: 'customer',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative history identity required.')
      await replaySaleBulkUpdate(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  [MULTI_CUSTOMER_UPDATE_KIND]: {
    permission: 'sales', action: 'bulk',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative history identity required.')
      await replaySaleBulkUpdate(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  [SINGLE_DELIVERY_UPDATE_KIND]: {
    permission: 'sales', action: 'amend',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative history identity required.')
      await replaySaleBulkUpdate(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  [SINGLE_CUSTOMER_UPDATE_KIND]: {
    permission: 'sales', action: 'customer',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative history identity required.')
      await replaySaleBulkUpdate(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  [RETURN_BULK_ACTION_KIND]: {
    permission: 'returns', action: 'bulk',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative history identity required.')
      await noteProducts(ctx, await replayReturnBulkAction(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload, ctx.returnBulkQueryBudget))
    },
  },
  [SALE_SETTLEMENT_ACTION_KIND]: {
    permission: 'sales', action: 'status',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('Authoritative settlement history identity is required.')
      await replaySaleSettlementAction(ctx.env, ctx.user, ctx.direction, ctx.historyId, ctx.generation, payload)
    },
  },
  // Payload shape: { applier: 'sale.add_items', snapshot_id }. Undo and redo
  // payloads are identical; the applier is direction-aware and the reversal
  // (the added lines, their exact lot takes, and both money snapshots) lives
  // in undo_snapshots[snapshot_id]. See recordSaleAddItemsUndoSnapshot above
  // for why this action needed a REAL payload instead of the `{}` the sale
  // status action records.
  //
  // Gated by the SAME granular action as the live route (sales ->
  // add_items), full tier, at record and operate time.
  'sale.add_items': {
    permission: 'sales',
    action: 'add_items',
    run: async (payload, ctx) => {
      const db = getDb(ctx.env)
      const snapshotId = Number(payload.snapshot_id || 0)
      if (!Number.isInteger(snapshotId) || snapshotId <= 0) {
        throw new Error('These added items cannot be replayed: their saved snapshot reference is missing.')
      }
      const snap = await db
        .prepare('SELECT id, status, payload_json, created_by_id FROM undo_snapshots WHERE id = ? AND kind = ?')
        .get<SavedSnapshot>([snapshotId, SALE_ADD_ITEMS_ACTION_KIND])
      if (!snap) throw new Error('The saved details for these added items are no longer available, so they cannot be reversed.')
      assertSnapshotOfRecord(snap, ctx)
      let reversal: SaleAddItemsReversal
      try {
        reversal = unpackAddItemsReversal(JSON.parse(snap.payload_json)) as SaleAddItemsReversal
      } catch (_) {
        throw new Error('The saved details for these added items are unreadable, so they cannot be reversed.')
      }
      const saleId = Number(reversal.saleId || 0)
      const sale = await db.prepare('SELECT id, sale_status, receipt_number, created_at FROM sales WHERE id = ?').get<{ id: number; sale_status: string | null; receipt_number: string | null; created_at: string | null }>([saleId])
      if (!sale) throw new Error('The sale these items were added to no longer exists, so this cannot be reversed.')
      // Taking a line off by hand asks the sale edit window, adding one does not: so only the undo asks it.
      const closed = ctx.direction === 'undo' ? await closedSaleEditWindow(db, ctx.user, [sale]) : null
      if (closed) throw new UndoConflictError(closed.message, UNDO_SALE_WINDOW_CLOSED_CODE)
      // The stock arithmetic recorded in the snapshot is only true for the
      // status the sale was in when the line was added -- a sale that has
      // since been cancelled has already had these units restored by the
      // cancellation, and undoing here would add them a second time.
      if (String(sale.sale_status || 'completed') !== statusBeforeReplay(ctx.direction, reversal)) {
        throw new UndoConflictError("This sale's status changed after the items were added, so this can no longer be undone safely. Adjust the sale directly instead.", UNDO_RECORD_CHANGED_CODE)
      }

      const atomicReversal = reversal as AtomicSaleAddItemsReversal
      const atomicReplay = (typeof payload.operation_id === 'string' && payload.operation_id.length > 0)
        || atomicReversal.operationId !== undefined
        || atomicReversal.saleStateRevision !== undefined
      if (atomicReplay) {
        await replayAtomicSaleAddItems(db, atomicReversal, snapshotId, snap.status, payload, ctx)
      } else if (ctx.direction === 'undo') {
        if (String(snap.status) !== 'applied') throw new UndoConflictError('These added items have already been removed.', UNDO_ALREADY_DONE_CODE)
        const savedFingerprint = (reversal as SaleAddItemsReversal & { saleStateFingerprint?: string }).saleStateFingerprint
        if (savedFingerprint && !sameSaleStateFingerprint(await saleStateFingerprint(db, saleId),savedFingerprint)) {
          throw new UndoConflictError('This sale was edited after the items were added, so this can no longer be undone safely.', UNDO_RECORD_CHANGED_CODE)
        }
        // With or without a fingerprint, the state the undo overwrites is
        // derived from the snapshot and re-checked inside the batch.
        const saleGuard = await assertLegacySaleAddItemsUnchanged(db, reversal, 'undo')
        const removal = planSaleLineRemoval({
          saleId,
          lines: reversal.lines || [],
          reason: `Undo: items added to sale ${reversal.receiptNumber || `#${saleId}`} removed`,
          userId: ctx.user?.id ?? null,
          userName: actorSnapshot(ctx.user),
        })
        // S4-30: the Undo button writes INTO the amendment ledger rather than
        // around it. Without this, a sale's detail view would show "added 2 x
        // Serum" and then silently stop mentioning it once someone undid the
        // addition -- one audit trail with a hole in it, which is worse than
        // none. The original entry is NEVER rewritten (migration 0115's
        // triggers make that impossible); this is a compensating APPEND, and
        // "we added it, then we took it back off" is a true statement about
        // the afternoon.
        const undoGroupId = crypto.randomUUID()
        await executeStockTransaction(db, [
          saleGuard,
          ...removal.statements,
          saleMoneyUpdateStatement(saleId, reversal.moneyBefore),
          ...(reversal.lineMoneyBefore
            ? chunkRowsByJsonBytes(reversal.lineMoneyBefore).map((group) => saleLineKhrSnapshotStatement(saleId, group))
            : []),
          ...(reversal.lines || []).map((line) => amendmentEntryStatement({
            ...(hasRecordedSaleMoneyPrecision(reversal.moneyAfter) ? {moneyPrecisionVersion:1 as const,
              before:salePrecisionLedgerFields(reversal.moneyAfter),after:salePrecisionLedgerFields(reversal.moneyBefore)} : {}),
            saleId,
            kind: 'line_removed',
            groupId: undoGroupId,
            saleItemId: line.saleItemId,
            productId: line.productId,
            productName: line.productName,
            quantityBefore: line.quantity,
            quantityAfter: 0,
            totalBeforeUsd: reversal.moneyAfter.total_usd,
            totalAfterUsd: reversal.moneyBefore.total_usd,
            unitsMoved: line.heldUnits,
            via: 'undo',
            note: `Undo: items added to sale ${reversal.receiptNumber || `#${saleId}`} removed`,
            userId: ctx.user?.id ?? null,
            userName: actorSnapshot(ctx.user),
          })),
        ], 'retry').catch((error: unknown) => { throw legacySaleAddItemsRaceError(error, 'undo') })
        await db.prepare("UPDATE undo_snapshots SET status = 'reversed', updated_at = CURRENT_TIMESTAMP WHERE id = @id").run({ id: snapshotId })
      } else {
        if (String(snap.status) !== 'reversed') throw new UndoConflictError('These items are already on the sale; there is nothing to redo.', UNDO_ALREADY_DONE_CODE)
        // A redo writes moneyAfter over the sale, so it too must find the sale
        // exactly as the undo left it (R-undo C10: it was never checked).
        const saleGuard = await assertLegacySaleAddItemsUnchanged(db, reversal, 'redo')
        // Re-add through the SAME production planner, drawing the exact lots
        // the original addition drew from (plannedLineFromRecord) rather than
        // re-running FIFO -- undo put those units back into those lots, so
        // they are the right ones, and the strict decrement aborts the redo
        // if a concurrent sale has since taken them.
        const lines = (reversal.lines || []).map(plannedLineFromRecord)
        const plan = planSaleLineAddition({
          saleId,
          saleStatus: reversal.saleStatus,
          lines,
          exchangeRate: Number(reversal.moneyAfter.exchange_rate ?? reversal.exchangeRate) || 4100,
          userId: ctx.user?.id ?? null,
          userName: actorSnapshot(ctx.user),
        })
        // The mirror of the undo branch above: a redo appends its own
        // `line_added` entries marked via 'redo', so the trail reads "added,
        // removed, added back" rather than quietly returning to a state it
        // never explains.
        const redoGroupId = crypto.randomUUID()
        const residualGuards = planUnlottedSaleLineGuards(plan.lines)
        const leading = [
          saleGuard,
          { sql: 'DELETE FROM sale_bulk_guards', params: {} },
          ...residualGuards,
        ]
        const results = await executeStockTransaction(db, [
          ...leading,
          ...plan.statements,
          saleMoneyUpdateStatement(saleId, reversal.moneyAfter),
          ...(reversal.lineMoneyAfter
            ? chunkRowsByJsonBytes(reversal.lineMoneyAfter).map((group) => saleLineKhrSnapshotStatement(saleId, group))
            : []),
          ...plan.lines.map((line) => amendmentEntryStatement({
            ...(hasRecordedSaleMoneyPrecision(reversal.moneyAfter) ? {moneyPrecisionVersion:1 as const,
              before:salePrecisionLedgerFields(reversal.moneyBefore),after:salePrecisionLedgerFields(reversal.moneyAfter)} : {}),
            saleId,
            kind: 'line_added',
            groupId: redoGroupId,
            productId: line.productId,
            productName: line.productName,
            quantityBefore: 0,
            quantityAfter: line.quantity,
            totalBeforeUsd: reversal.moneyBefore.total_usd,
            totalAfterUsd: reversal.moneyAfter.total_usd,
            unitsMoved: -line.heldUnits || 0,
            via: 'redo',
            note: `Redo: items re-added to sale ${reversal.receiptNumber || `#${saleId}`}`,
            userId: ctx.user?.id ?? null,
            userName: actorSnapshot(ctx.user),
          })),
          { sql: 'DELETE FROM sale_bulk_guards', params: {} },
        ], 'retry').catch((error: unknown) => { throw legacySaleAddItemsRaceError(error, 'redo') }) as Array<{ meta?: { last_row_id?: number } }>
        const saleItemIdByLine = plan.lines.map((_line, lineIndex) => {
          const statementIndex = leading.length + plan.saleItemStatementIndexByLine[lineIndex]
          return Number(results[statementIndex]?.meta?.last_row_id || 0) || null
        })
        const allocationStatements = buildAllocationStatements(plan.lines, saleItemIdByLine)
        if (allocationStatements.length) {
          try { await db.batch(allocationStatements) } catch (allocationError) {
            console.error('[undo] sale.add_items redo: allocation rows failed (stock already moved correctly)', allocationError)
          }
        }
        // The re-inserted rows have NEW ids -- persist them so a later undo
        // deletes the rows that actually exist, not the ones this redo
        // replaced. A saved fingerprint names those ids and the amendment
        // head, which this redo just moved, so it is re-taken too; kept as it
        // was, it could never match again and the next undo would be refused.
        const savedFingerprint = (reversal as SaleAddItemsReversal & { saleStateFingerprint?: string }).saleStateFingerprint
        const nextReversal: SaleAddItemsReversal & { saleStateFingerprint?: string } = {
          ...reversal,
          lines: (reversal.lines || []).map((line, lineIndex) => ({
            ...line,
            saleItemId: Number(saleItemIdByLine[lineIndex] || 0) || line.saleItemId,
          })),
          ...(savedFingerprint ? { saleStateFingerprint: await saleStateFingerprint(db, saleId) } : {}),
        }
        await db.prepare("UPDATE undo_snapshots SET payload_json = @payload, status = 'applied', updated_at = CURRENT_TIMESTAMP WHERE id = @id")
          .run({ payload: JSON.stringify(nextReversal), id: snapshotId })
      }

      if (!atomicReplay) {
        await audit(
          ctx.env, ctx.user?.id ?? null, actorSnapshot(ctx.user),
          ctx.direction === 'undo' ? 'action_undo' : 'action_redo',
          'sale', saleId,
          { via: 'undo_applier', applier: SALE_ADD_ITEMS_ACTION_KIND, lines: (reversal.lines || []).length },
        )
      }
      await announceChange(ctx, 'sales', { action: 'update', id: saleId })
      await announceChange(ctx, 'products', { action: 'update' })
      await announceChange(ctx, 'inventory', { action: 'update' })
    },
  },
  // Payload shape: { applier: 'branch.update', id, fields: { name, location,
  // phone, manager, notes, is_default, is_active } }. The undo_payload carries
  // the PRE-edit field values and the redo_payload the POST-edit values, so the
  // one applier serves both directions -- the direction only decides which
  // stored payload the route hands in.
  'branch.update': {
    permission: 'branches',
    action: 'edit',
    run: async (payload, ctx) => {
      const db = getDb(ctx.env)
      const id = Number(payload.id || 0)
      if (!Number.isInteger(id) || id <= 0) {
        throw new Error('This action cannot be replayed: its saved details are missing a branch id.')
      }
      const existing = await db.prepare(BRANCH_REPLAY_ROW_SQL).get<BranchReplayRow>([id])
      if (!existing) {
        throw new Error('The branch this action changed no longer exists, so it cannot be reversed.')
      }
      const fields = payload.fields && typeof payload.fields === 'object'
        ? (payload.fields as Record<string, unknown>)
        : {}
      // Staleness: the row must still hold what the recorded action left
      // behind -- the OTHER payload of this history row -- for every field
      // this replay restores, or a later edit would be silently overwritten.
      const expected = await branchReplayExpectedFields(db, id, ctx)
      const verb = ctx.direction === 'undo' ? 'undone' : 'redone'
      const stale = staleBranchReplayFields(existing, expected)
      if (stale.length) {
        throw new UndoConflictError(`This branch was edited after this change (${stale.join(', ')}), so it can no longer be ${verb} without overwriting that edit. Nothing was changed.`, UNDO_RECORD_CHANGED_CODE)
      }
      const replayFields = completeBranchReplayFields(fields, existing)
      const directory = Number(existing.is_active) === 0
        ? await db.prepare('SELECT * FROM branches ORDER BY id').all<BranchReplayRow>()
        : []
      if (branchReplayDropsDefault(replayFields, existing)
        && !(await db.prepare(otherCanonicalBranchSql(existing)).get<{ id: number }>([id]))) {
        throw new UndoConflictError(`This change cannot be ${verb}: it would leave no default branch. Nothing was changed.`, UNDO_NO_DEFAULT_BRANCH_CODE)
      }
      try {
        await db.batch([
          branchReplayStateGuardStatement(id, expected),
          ...branchUpdateStatements(id, replayFields, existing, directory),
        ])
      } catch (error) {
        // Every guard in this batch (identity, staleness, one default) aborts
        // through the same NOT NULL on branches.name.
        if (/NOT NULL constraint failed: branches\.name/i.test(String((error as Error)?.message ?? error))) {
          throw new UndoConflictError(`This branch changed while the change was being ${verb}. Nothing was changed.`, UNDO_RECORD_CHANGED_CODE)
        }
        throw error
      }
      await audit(
        ctx.env,
        ctx.user?.id ?? null,
        actorSnapshot(ctx.user),
        ctx.direction === 'undo' ? 'action_undo' : 'action_redo',
        'branch',
        id,
        { via: 'undo_applier', applier: 'branch.update' },
      )
      await announceChange(ctx, 'branches', { action: 'update', id })
    },
  },
  // Payload shape: { applier: 'product.merge', snapshot_id }. Both the undo_
  // and redo_payload are identical -- the applier is direction-aware and the
  // heavy reversal data lives in undo_snapshots[snapshot_id], not the payload.
  // Gated by the SAME granular action as the live merge (products ->
  // merge_duplicates), full tier, at record and operate time.
  'product.merge': {
    permission: 'products',
    action: 'merge_duplicates',
    run: async (payload, ctx) => {
      const db = getDb(ctx.env)
      const snapshotId = Number(payload.snapshot_id || 0)
      if (!Number.isInteger(snapshotId) || snapshotId <= 0) {
        throw new Error('This merge cannot be replayed: its saved snapshot reference is missing.')
      }
      const snap = await db
        .prepare('SELECT id, status, payload_json, created_by_id FROM undo_snapshots WHERE id = ? AND kind = ?')
        .get<SavedSnapshot>([snapshotId, 'product.merge'])
      if (!snap) throw new Error('The saved details for this merge are no longer available, so it cannot be reversed.')
      assertSnapshotOfRecord(snap, ctx)
      let reversal: MergeReversal
      try {
        reversal = JSON.parse(snap.payload_json) as MergeReversal
      } catch (_) {
        throw new Error('The saved details for this merge are unreadable, so it cannot be reversed.')
      }

      await assertMergeChoicePermissions([reversal], ctx.user)
      assertStockRemovalRight(ctx.direction, [reversal], ctx.user)

      if (Object.hasOwn(reversal, 'costReviewOutcome') || payload.merge_version === 3 || (reversal.bulkClusterPlan as { version?: unknown } | undefined)?.version === 3) {
        return replayMergeCostReview(payload, ctx, snap, reversal)
      }

      if (ctx.direction === 'undo') {
        if (String(snap.status) !== 'applied') throw new UndoConflictError('This merge has already been undone.', UNDO_ALREADY_DONE_CODE)
        const canChangeImages = !!ctx.user && getActionTier(ctx.user, 'products', 'image') === 'full'
        await undoSavedMerge(ctx.env, snapshotId, [reversal], reversal.mergedStateFingerprint, canChangeImages)
      } else {
        if (String(snap.status) !== 'reversed') throw new UndoConflictError('This merge is already in place; there is nothing to redo.', UNDO_ALREADY_DONE_CODE)
        if (!mergeFoldFn) await import('../routes/products')
        const keeperId = Number(reversal.keeperId)
        const dupId = Number(reversal.dupId)
        const [keeper, dupRow] = await Promise.all([
          db.prepare('SELECT id, name, is_active FROM products WHERE id = ?').get<{ id: number; name: string | null; is_active: number }>([keeperId]),
          db.prepare('SELECT id, name, image_path, is_active FROM products WHERE id = ?').get<{ id: number; name: string | null; image_path: string | null; is_active: number }>([dupId]),
        ])
        if (!keeper || !dupRow) throw new Error('One of the two products no longer exists, so the merge cannot be redone.')
        if (!keeper.is_active || !dupRow.is_active) throw new Error('One of the two products is no longer active, so the merge cannot be redone.')
        const economicsOverride = savedBulkClusterEconomics(reversal)
        const branchRows = await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string }>({})
        const { reversal: fresh } = await mergeFoldFn!(
          ctx.env, db, ctx.user,
          { id: keeperId, name: keeper.name },
          { id: dupId, name: dupRow.name, image_path: dupRow.image_path },
          new Map<number, string>(branchRows.map((b) => [b.id, b.name])),
          reversal.mergeContext || 'redo merge',
          // Repeat the operator's ORIGINAL stock decision on redo; a merge the
          // reviewer settled as a write-off must not come back as a stock fold.
          reversal.stockDisposition === 'write_off' ? 'write_off' : 'merge',
          economicsOverride,
          reversal.keeperChoice,
          undefined,
          reversal.removal,
        )
        preserveBulkClusterPlan(reversal, fresh)
        await executeStockTransaction(db, [{ sql: 'UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @id), updated_at = CURRENT_TIMESTAMP WHERE id = @id', params: { id: keeperId } }], 'retry')
        fresh.mergedStateFingerprint = await mergeStateFingerprint(db, [fresh])
        await db.prepare("UPDATE undo_snapshots SET status = 'applied', payload_json = @payload, updated_at = CURRENT_TIMESTAMP WHERE id = @id").run({ payload: JSON.stringify(fresh), id: snapshotId })
      }

      await audit(
        ctx.env, ctx.user?.id ?? null, actorSnapshot(ctx.user),
        ctx.direction === 'undo' ? 'action_undo' : 'action_redo',
        'product', reversal.dupId,
        { via: 'undo_applier', applier: 'product.merge', keeperId: reversal.keeperId },
      )
      await announceChange(ctx, 'products', { action: 'update' })
      await announceChange(ctx, 'inventory', { action: 'update' })
    },
  },
  // Payload shape: { applier: 'product.merge.bulk', snapshot_id }. The snapshot
  // holds { reversals: MergeReversal[] } -- every fold from one whole-catalog
  // POST /merge-duplicates run, in application order. UNDO replays them in
  // reverse (undoSavedMerge); REDO re-runs the folds forward
  // (redoBulkMergeFolds) and overwrites the snapshot with the fresh reversals.
  // Same granular gate as the single merge (products -> merge_duplicates, full).
  'product.merge.bulk': {
    permission: 'products',
    action: 'merge_duplicates',
    run: async (payload, ctx) => {
      const db = getDb(ctx.env)
      const snapshotId = Number(payload.snapshot_id || 0)
      if (!Number.isInteger(snapshotId) || snapshotId <= 0) {
        throw new Error('This merge cannot be replayed: its saved snapshot reference is missing.')
      }
      const snap = await db
        .prepare('SELECT id, status, payload_json, created_by_id FROM undo_snapshots WHERE id = ? AND kind = ?')
        .get<SavedSnapshot>([snapshotId, 'product.merge.bulk'])
      if (!snap) throw new Error('The saved details for this merge are no longer available, so it cannot be reversed.')
      assertSnapshotOfRecord(snap, ctx)
      let reversals: MergeReversal[]
      let mergedStateFingerprint: string | undefined
      try {
        const parsed = JSON.parse(snap.payload_json) as { reversals?: MergeReversal[]; mergedStateFingerprint?: string }
        reversals = Array.isArray(parsed?.reversals) ? parsed.reversals : []
        mergedStateFingerprint = parsed.mergedStateFingerprint
      } catch (_) {
        throw new Error('The saved details for this merge are unreadable, so it cannot be reversed.')
      }
      if (!reversals.length) throw new Error('This merge has no saved folds to replay.')
      await assertMergeChoicePermissions(reversals, ctx.user)
      assertStockRemovalRight(ctx.direction, reversals, ctx.user)

      if (ctx.direction === 'undo') {
        if (String(snap.status) !== 'applied') throw new UndoConflictError('This merge has already been undone.', UNDO_ALREADY_DONE_CODE)
        const canChangeImages = !!ctx.user && getActionTier(ctx.user, 'products', 'image') === 'full'
        await undoSavedMerge(ctx.env, snapshotId, reversals, mergedStateFingerprint, canChangeImages)
      } else {
        if (String(snap.status) !== 'reversed') throw new UndoConflictError('This merge is already in place; there is nothing to redo.', UNDO_ALREADY_DONE_CODE)
        const fresh = await redoBulkMergeFolds(ctx.env, ctx.user, reversals)
        const freshFingerprint = await mergeStateFingerprint(db, fresh)
        await db.prepare("UPDATE undo_snapshots SET status = 'applied', payload_json = @payload, updated_at = CURRENT_TIMESTAMP WHERE id = @id").run({ payload: JSON.stringify({ reversals: fresh, mergedStateFingerprint: freshFingerprint }), id: snapshotId })
      }

      await audit(
        ctx.env, ctx.user?.id ?? null, actorSnapshot(ctx.user),
        ctx.direction === 'undo' ? 'action_undo' : 'action_redo',
        'product', reversals[0]?.keeperId ?? null,
        { via: 'undo_applier', applier: 'product.merge.bulk', count: reversals.length },
      )
      await announceChange(ctx, 'products', { action: 'update' })
      await announceChange(ctx, 'inventory', { action: 'update' })
    },
  },
  [PRODUCT_MERGE_GROUP_ACTION_KIND]: {
    permission: 'products',
    action: 'merge_duplicates',
    run: replayProductMergeGroup,
  },
  [PRODUCT_REMOVE_ACTION_KIND]: {
    permission: 'products',
    action: 'delete',
    run: replayProductRemove,
  },
  // Conflicts decisions (lib/productDataGaps.ts): "Confirm $0" and "no barcode" are rows in product_conflict_marks. The payload is the
  // mark itself ({ product_id, mark, set }); undo/redo is the compensating write. Gated like the forward route: products edit at the
  // full tier plus Conflicts access (alsoAction), and a $0 confirmation also needs an administrator (checked in the replay).
  'product.conflict_mark': {
    permission: 'products',
    action: 'edit',
    // Conflicts access (merge_duplicates) must not be switched off, as for the forward route. The three History gates refuse a role with it
    // off; the full tier of products edit is the applier's own tier.
    alsoAction: 'merge_duplicates',
    run: async (payload, ctx) => {
      if (!ctx.user) throw new UndoConflictError('The signed-in user is required to replay this action.')
      const { replayProductConflictMark } = await import('./productDataGaps')
      const { canEditAcquisitionCosts, canViewAcquisitionCosts } = await import('./acquisitionCostAccess')
      const { actorId } = await import('./actorSnapshot')
      const mayConfirmCost = canViewAcquisitionCosts(ctx.user) && canEditAcquisitionCosts(ctx.user)
      const productId = await replayProductConflictMark(getDb(ctx.env), { id: actorId(ctx.user), name: actorSnapshot(ctx.user) }, mayConfirmCost, ctx.direction, payload)
      await bumpChange(ctx, ['products'])
      await announceChange(ctx, 'products', { action: 'update', id: productId })
    },
  },
  // Filled brands or categories (lib/productFillDetails.ts). The payload holds each product's fields before and after; a later change to
  // any of them refuses the whole replay. Same right as the fill itself.
  // A clean-up's or a replace-all import's removals (lib/productBulkRemoval.ts): each under the right of the act itself.
  'product.cleanup_removal': {
    permission: 'products', action: 'zero_qty_cleanup',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('The signed-in user is required to replay this action.')
      const { replayBulkRemoval } = await import('./productBulkRemoval')
      const { actorId } = await import('./actorSnapshot')
      const { ids, kept } = await replayBulkRemoval(getDb(ctx.env), { id: actorId(ctx.user), name: actorSnapshot(ctx.user) }, ctx.direction, payload, ctx.historyId)
      if (ctx.effects) ctx.effects.kept = kept
      await bumpChange(ctx, ['products'])
      await announceChange(ctx, 'products', { action: ctx.direction === 'undo' ? 'update' : 'delete', id: ids[0] })
    },
  },
  'product.replace_removal': {
    permission: 'products', action: 'import_replace_all',
    run: async (payload, ctx) => {
      if (!ctx.user || !ctx.historyId) throw new UndoConflictError('The signed-in user is required to replay this action.')
      const { replayBulkRemoval } = await import('./productBulkRemoval')
      const { actorId } = await import('./actorSnapshot')
      const { ids, kept } = await replayBulkRemoval(getDb(ctx.env), { id: actorId(ctx.user), name: actorSnapshot(ctx.user) }, ctx.direction, payload, ctx.historyId)
      if (ctx.effects) ctx.effects.kept = kept
      await bumpChange(ctx, ['products'])
      await announceChange(ctx, 'products', { action: ctx.direction === 'undo' ? 'update' : 'delete', id: ids[0] })
    },
  },
  'product.fill_details': {
    permission: 'products',
    action: 'manage_lookups',
    run: async (payload, ctx) => {
      if (!ctx.user) throw new UndoConflictError('The signed-in user is required to replay this action.')
      const { BRAND_LIBRARY_CHANGED, replayProductFill } = await import('./productFillDetails')
      const { actorId } = await import('./actorSnapshot')
      const { ids, kept } = await replayProductFill(getDb(ctx.env), { id: actorId(ctx.user), name: actorSnapshot(ctx.user) }, ctx.direction, payload, ctx.historyId)
      if (ctx.effects) ctx.effects.kept = kept
      await bumpChange(ctx, payload.library ? ['products', 'settings'] : ['products'])
      await announceChange(ctx, 'products', { action: 'update', id: ids[0] })
      if (payload.library) await announceChange(ctx, 'settings', BRAND_LIBRARY_CHANGED)
      if (payload.listed) await announceChange(ctx, 'categories', { action: 'update' })
    },
  },
  // Payload shape: { applier: 'supplier.backfill', snapshot_id }. The snapshot
  // holds a SupplierBackfillReversal (the lots + each lot's prior attribution).
  // Gated by the products edit action (attributing a lot's supplier IS a product
  // edit), full tier, at record and operate time -- same authority model as the
  // merge appliers above, plus products:supplier (alsoAction).
  'supplier.backfill': {
    permission: 'products',
    action: 'edit',
    // Attributing lots to a supplier is a supplier change: the forward route demands products:supplier, so a replay does too.
    alsoAction: 'supplier',
    run: async (payload, ctx) => {
      const db = getDb(ctx.env)
      const snapshotId = Number(payload.snapshot_id || 0)
      if (!Number.isInteger(snapshotId) || snapshotId <= 0) {
        throw new Error('This attribution cannot be replayed: its saved snapshot reference is missing.')
      }
      const snap = await db
        .prepare('SELECT id, status, payload_json, created_by_id FROM undo_snapshots WHERE id = ? AND kind = ?')
        .get<SavedSnapshot>([snapshotId, 'supplier.backfill'])
      if (!snap) throw new Error('The saved details for this attribution are no longer available, so it cannot be reversed.')
      assertSnapshotOfRecord(snap, ctx)
      let reversal: SupplierBackfillReversal
      try {
        reversal = JSON.parse(snap.payload_json) as SupplierBackfillReversal
      } catch (_) {
        throw new Error('The saved details for this attribution are unreadable, so it cannot be reversed.')
      }

      if (ctx.direction === 'undo') {
        if (String(snap.status) !== 'applied') throw new UndoConflictError('This attribution has already been undone.', UNDO_ALREADY_DONE_CODE)
        await applySupplierBackfillUndo(ctx.env, reversal)
        await db.prepare("UPDATE undo_snapshots SET status = 'reversed', updated_at = CURRENT_TIMESTAMP WHERE id = @id").run({ id: snapshotId })
      } else {
        if (String(snap.status) !== 'reversed') throw new UndoConflictError('This attribution is already in place; there is nothing to redo.', UNDO_ALREADY_DONE_CODE)
        const name = await applySupplierBackfillRedo(ctx.env, reversal)
        // Keep the snapshot's cached name current for a future undo's label.
        if (name != null && name !== reversal.supplierName) {
          await db.prepare("UPDATE undo_snapshots SET payload_json = @payload, updated_at = CURRENT_TIMESTAMP WHERE id = @id")
            .run({ payload: JSON.stringify({ ...reversal, supplierName: name }), id: snapshotId })
        }
        await db.prepare("UPDATE undo_snapshots SET status = 'applied', updated_at = CURRENT_TIMESTAMP WHERE id = @id").run({ id: snapshotId })
      }

      await audit(
        ctx.env, ctx.user?.id ?? null, actorSnapshot(ctx.user),
        ctx.direction === 'undo' ? 'action_undo' : 'action_redo',
        'product', reversal.productId ?? null,
        { via: 'undo_applier', applier: 'supplier.backfill', supplierId: reversal.supplierId, lots: (reversal.lots || []).length },
      )
      await announceChange(ctx, 'products', { action: 'update' })
      await announceChange(ctx, 'inventory', { action: 'update' })
    },
  },
}

// Returns the applier a payload opts into, or null when the payload names no
// registered applier (the fall-through-to-client-replay case).
export function resolveUndoApplier(payload: Record<string, unknown> | null | undefined): { name: string; permission: string; action?: string; alsoAction?: string; run: UndoApplier } | null {
  if (!payload || typeof payload !== 'object') return null
  const name = typeof payload.applier === 'string' ? payload.applier : ''
  const def = name ? APPLIERS[name] : undefined
  return def ? { name, permission: def.permission, action: def.action, alsoAction: def.alsoAction, run: def.run } : null
}

// Whether a stored action_history row's NEXT transition can be replayed by the
// Worker itself: an 'undoable' row's next transition is an undo (replaying its
// undo_payload), a 'redoable' row's is a redo (redo_payload) -- any other
// status has no next transition. This is what lets a RELOADED page (no live
// closure) still offer a real Undo/Redo button for the row: actionability is a
// property of the stored payload, not of the tab that recorded it.
export function isServerReplayable(
  row: { reversible?: unknown; status?: unknown },
  undoPayload: Record<string, unknown> | null | undefined,
  redoPayload: Record<string, unknown> | null | undefined,
): boolean {
  if (!Number(row?.reversible || 0)) return false
  const status = String(row?.status || '').toLowerCase()
  if (status === 'undoable') return !!resolveUndoApplier(undoPayload)
  if (status === 'redoable') return !!resolveUndoApplier(redoPayload)
  return false
}

// Exposed for tests: the set of applier names the Worker can execute today.
export function registeredUndoAppliers(): string[] {
  return Object.keys(APPLIERS)
}
