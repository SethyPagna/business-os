import type { D1Compat } from './db'
import type { StockWriteStatement } from './productBatches'
import { forgetSchemaNames, schemaObjectPresent, type SchemaObject } from './schemaObjectProbe'
import { executeStockTransaction, stockTransactionStatementCount, StockTransactionUnavailableError, stockTransactionRefusal } from './stockTransaction'

// Per-line idempotency for the two single-line stock write kernels --
// routes/inventory.ts's runAdjustAction and routes/batches.ts's
// runReceiveBatchAction. Everything that moves stock one line at a time goes
// through exactly one of those two:
//
//   - the fast stock-in batched commit (routes/stockInCommit.ts) calls both,
//   - its 404 fallback posts the same two routes one line at a time,
//   - ReceiveBatchModal posts POST /api/batches,
//   - StockAdjustModal and BulkAddStockModal post POST /api/inventory/adjust.
//
// None of them had a dedup identity. A line whose "saved" outcome never
// reached the client -- a crashed render, a killed tab, a dropped response --
// is re-sent by the retry, and the kernel happily applies the delta a second
// time: branch_stock is an accumulating upsert, a lot top-up is
// `received_qty + N`, and inventory_movements has no uniqueness at all. The
// transfer route has been protected since migration 0151
// (transfer_operation_receipts); this is the same contract for the per-line
// kernels.
//
// Reserve the request id FIRST on UNIQUE(actor_id, request_id), then save
// the response afterwards. Intake now places its physical, condition,
// movement and written marker in one single-attempt batch. Legacy callers
// that still span separate writes retain markWritten and partial recovery.
//
// THE WRITTEN FLAG is what makes that honest. A kernel can write stock and
// then still fail afterwards -- "Received stock batch was not found after
// commit" answers 400 with the lot already topped up. Response completion
// can fail even when all physical effects committed together. Releasing the
// claim there would let the retry
// apply the delta a second time, which is the whole defect this file exists
// to stop. So the wrapper hands the kernel a markWritten() that it calls
// immediately before its first stock-mutating statement:
//
//   written = 0 + refusal/throw -> claim DELETED; the same id retries cleanly
//                                  (the ordinary fix-the-reason loop)
//   written = 1 + refusal/throw -> the failure is stored as a COMPLETED
//                                  receipt; the retry answers 409
//                                  stock_request_partially_applied and points
//                                  at the ledger, because some stock moved and
//                                  only a human can say how much
//
//   claim -> 'claimed'   : nobody holds this id (or a stale claim was taken
//                          over); run the kernel
//         -> 'replay'    : completed before; return the original response
//         -> 'conflict'  : same id, different request body -> 409
//         -> 'in_flight' : claimed under 120s ago and still running -> 409
//         -> 'partial'   : wrote stock and did not finish -> 409
//         -> 'invalid'   : an id was sent but is not a usable one -> 400
//         -> 'disabled'  : missing receipt schema; required intake refuses,
//                          other legacy callers retain their compatibility path
//
// STALE CLAIMS. A crash between the claim and the completion used to strand
// the id in 'in_flight' FOREVER, and the operator had no way back: the line
// could never be re-sent under that id and nothing pruned it. A claimed row
// with written = 0 may be reclaimed after 120 seconds. The original invocation
// may still be alive: age is only a retry delay. The written statement asserts
// that the matching receipt is still unwritten inside the physical transaction,
// so only one overlapping attempt can commit. written = 1 is never reclaimed.
//
// THE ATOMIC MARK. A kernel whose whole stock write IS one db.batch -- the
// auto-routed removal in routes/inventory.ts (captured lot drain + strict
// aggregate decrement + movement or held row) and the tagged-stock Restore /
// Dispose -- does not call markWritten() ahead of that batch. It puts the
// written=1 UPDATE INSIDE the batch (atomicMark.statement()) and reports the
// commit (atomicMark.committed()). The mark then commits exactly when the
// stock does: an in-batch guard that refuses the write (409, nothing moved)
// rolls the mark back with it and the claim is released, so the retry runs
// the kernel again instead of being told "partially applied" for a request
// that wrote nothing. A batch that committed but whose reply was lost still
// left written=1 behind, which the release's written=0 condition respects.
// A kernel whose answer is already known before its batch (every /adjust
// removal) passes that answer to executeStockMutationBatch: the mark then also
// completes the receipt in the same transaction (completedStatement), so the
// retry of a request whose acknowledgement was lost replays the original 200
// instead of answering stock_request_partially_applied (AL-STOCK A4).
//
// Free/paid: no KV, no Queues, no Durable Object, no cron, no custom CPU
// limit. It does spend D1 queries on the binding the kernel already holds:
// Required fresh lines use three statements (claim RETURNING, written mark,
// completion); existing ids use an ignored insert plus the durable read.
// Legacy optional lines retain the read/insert and memoised schema probe. Until 0192 is
// applied the probe runs again for EVERY identified line (only a positive
// answer is memoised, see receiptsAvailable), so the pre-0192 cost is one
// query per line. That count is plan-sensitive where many lines share one
// invocation: the batched fast stock-in commit (routes/stockInCommit.ts) runs
// every line in one request, against a budget of 1000 queries per invocation
// on Paid and 50 on Free.

/** Long enough that a truncated or hand-typed value cannot collide by accident. */
const STOCK_MUTATION_REQUEST_ID = /^[A-Za-z0-9_-]{8,120}$/

// A stock line written for a counts approval (ic_fix_stock) names the claim it is written under: `approvalClaim: { sessionId, key }`, the key being the stock request key the
// approval is applying under; the claiming approver is the acting user. The stock commits only while that claim is still the writer's own. The check rides INSIDE the batch
// that writes the stock -- in this receipt's written mark, so it costs no statement -- which makes a takeover or a close by another approver and the original write strictly
// ordered: whichever commits first wins and the other writes nothing. A write that has lost its claim is rolled back whole, its receipt is released, and the answer is 409.
// Nothing here grants anything: a request that carries a claim it does not hold simply writes nothing. Kept in this module (no import) because tests load it with stub maps.
type ApprovalClaim = { sessionId: string; key: string }

export const APPROVAL_CLAIM_LOST = 'inventory_check_claim_lost'

const APPROVAL_CLAIM_LOST_BODY = {
  code: APPROVAL_CLAIM_LOST,
  error: 'This count was taken over or closed by another approver, so nothing was written for this line. Reload the count.',
}

const APPROVAL_CLAIM_INVALID = { error: 'approvalClaim is not valid.', code: 'invalid_approval_claim' }

/** True while the approval is pending and still claimed by this request key and this acting user (@actor is the receipt's own parameter). */
export const APPROVAL_CLAIM_HELD_SQL = `EXISTS(SELECT 1 FROM inventory_check_approvals WHERE session_id=@claimSession AND status='pending' AND applying_request_id=@claimKey AND applying_by=@actor)`

const approvalClaimParams = (claim: ApprovalClaim): Record<string, string> => ({ claimSession: claim.sessionId, claimKey: claim.key })

/** undefined: the request carries no claim. null: it carries a malformed one (refused before anything is claimed). Otherwise the claim. */
export function approvalClaimOf(body: Record<string, unknown>): ApprovalClaim | null | undefined {
  const value = body.approvalClaim
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { sessionId, key } = value as Record<string, unknown>
  return typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 120 && typeof key === 'string' && STOCK_MUTATION_REQUEST_ID.test(key) ? { sessionId, key } : null
}

/** A claim younger than this is treated as a request that is still running. */
const STOCK_MUTATION_STALE_SECONDS = 120

type StockMutationKind = 'adjust' | 'receive'

/** The answer a kernel gives once its one stock batch has committed. */
export type StockMutationOutcome = { status: number; body: Record<string, unknown> }

/** Once-only receipt assertion for a kernel whose whole stock write is one batch. */
export type StockMutationAtomicMark = {
  /** The guarded write mark, or null when no claim is held or it is already marked. */
  statement(): StockWriteStatement | null
  /**
   * The same guarded mark that also stores the kernel's final answer, for a kernel whose answer is fully known
   * before its one batch. The receipt then completes in the same transaction as the stock, so a retry after a
   * lost acknowledgement replays that answer instead of being told the request was partially applied.
   */
  completedStatement?(outcome: StockMutationOutcome): StockWriteStatement | null
  /** Call once that batch has committed. */
  committed(): void
  /** Execute a full statement plan once with this marker, then confirm commit. */
  execute?(db: D1Compat, statements: StockWriteStatement[]): Promise<void | unknown[]>
  admit?(statements: number): void
  /**
   * True when the wrapper answers this error itself, so a kernel must rethrow it untouched instead of turning it into its own refusal: the request ran out of its invocation's statements
   * before the batch was sent (503, nothing written, the receipt released; a stock-in commit then answers the line 'deferred'), or the write belonged to a counts approval that was taken
   * over or closed first (409, the batch rolled back whole).
   */
  answered?(error: unknown): boolean
}

const NO_ATOMIC_MARK: StockMutationAtomicMark = { statement: () => null, committed: () => {} }

export async function executeStockMutationBatch(
  db: D1Compat,
  statements: StockWriteStatement[],
  atomicMark?: StockMutationAtomicMark,
  outcome?: StockMutationOutcome,
  trailing: StockWriteStatement[] = [],
): Promise<unknown[]> {
  const mark = (outcome && atomicMark?.completedStatement ? atomicMark.completedStatement(outcome) : atomicMark?.statement()) ?? null
  const batch = [...statements, ...(mark ? [mark] : []), ...trailing]
  atomicMark?.admit?.(stockTransactionStatementCount(batch.length))
  // A durable marker makes a lost acknowledgement recoverable on the next
  // request. Never automatically repeat an accumulating stock transaction.
  const results = await executeStockTransaction(db, batch, mark ? 'once' : 'retry')
  atomicMark?.committed()
  return results.slice(0, statements.length)
}

type StockMutationClaim =
  | { state: 'disabled' }
  | { state: 'claimed' }
  | { state: 'replay'; status: number; body: Record<string, unknown> }
  | { state: 'conflict' }
  | { state: 'in_flight' }
  | { state: 'partial' }

/**
 * A COMPLETED receipt row for a request whose answer is known at the instant its batch commits -- a product create
 * that carries a starting quantity -- as one statement for that batch. A resend of the same request (same actor, same
 * client_request_id, same fingerprint) then finds this row and replays instead of repeating the request; without
 * it, the resend of a create whose acknowledgement was lost would find the product it just made, fold into it, and
 * record the starting quantity a second time. `responseJsonSql` builds the stored answer inside the batch (it can read
 * the row the batch just inserted, using the caller's params). Null when the request carries no usable id.
 */
export function completedStockMutationReceiptStatement(
  actorId: number | null | undefined,
  body: Record<string, unknown>,
  responseJsonSql: string,
  params: Record<string, unknown>,
): StockWriteStatement | null {
  const requestId = normalizeStockMutationRequestId(body.client_request_id ?? body.clientRequestId)
  if (!requestId || actorId == null) return null
  return {
    sql: `INSERT INTO stock_mutation_receipts(actor_id,request_id,kind,request_json,written,response_status,response_json,completed_at)
      VALUES(@receiptActor,@receiptRequest,'receive',@receiptCanonical,1,200,${responseJsonSql},CURRENT_TIMESTAMP)
      ON CONFLICT(actor_id,request_id) DO NOTHING`,
    params: { ...params, receiptActor: actorId, receiptRequest: requestId, receiptCanonical: canonicalStockMutationRequest(body) },
  }
}

/** Accept only a stable, bounded id. */
export function normalizeStockMutationRequestId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return STOCK_MUTATION_REQUEST_ID.test(trimmed) ? trimmed : null
}

/**
 * N13: a stock write that moves quantity must carry a usable id. The wrapper
 * below still accepts a missing one (the receive kernel and pre-0192 callers
 * rely on that), so the adjust-class routes call this after their permission
 * checks and refuse, instead of silently running without a duplicate guard.
 */
export function stockMutationRequestIdMissing(body: Record<string, unknown>): boolean {
  // Supplied-but-malformed is not "missing": the wrapper answers that with its
  // own invalid_client_request_id, which says what is actually wrong.
  return !requestIdWasSupplied(body.client_request_id ?? body.clientRequestId)
}

export const STOCK_MUTATION_REQUEST_ID_REQUIRED = {
  error: 'Not saved. Reload the app and try again.',
  code: 'client_request_id_required',
} as const

/**
 * Did the caller mean to send an id at all? Absent / null / '' means "no id,
 * pre-0192 path". Anything else was an ATTEMPT, and an attempt that does not
 * normalize must be refused rather than silently run unprotected -- a client
 * that truncates its ids would otherwise look protected and not be.
 */
function requestIdWasSupplied(value: unknown): boolean {
  if (value == null) return false
  if (typeof value !== 'string') return true
  return value.trim() !== ''
}

// The request fingerprint stored beside the receipt. Only the fields that
// decide the stock delta and where it lands are canonicalised: device name,
// timezone and client clock ride along on every body and must not make an
// honest retry look like a different request.
const IGNORED_REQUEST_FIELDS = new Set([
  'client_request_id', 'clientRequestId',
  'device_name', 'deviceName', 'device_tz', 'deviceTz', 'client_time', 'clientTime',
])

function canonicalStockMutationRequest(body: Record<string, unknown>): string {
  const entries = Object.keys(body)
    .filter((key) => !IGNORED_REQUEST_FIELDS.has(key) && body[key] !== undefined)
    .sort()
    .map((key) => [key, body[key]] as const)
  return JSON.stringify(entries)
}

// Migration 0192 may not be applied where this Worker is running (the repo
// ships migrations ahead of the applied chain on purpose). Fall back to the
// exact pre-0192 behaviour -- never refuse a stock write because the receipt
// table is missing.
//
// ONLY THE POSITIVE RESULT IS MEMOISED. Latching "absent" for the life of the
// isolate meant that an isolate which happened to probe during the migration
// (or during one transient D1 error) ran UNPROTECTED until it was recycled,
// with no signal anywhere that it was doing so. A miss costs one cheap
// sqlite_master count on the next request and buys a guard that starts working
// the moment the table exists.
const RECEIPTS_TABLE: SchemaObject = { kind: 'table', name: 'stock_mutation_receipts' }
let schemaReady = false

/** Test-only: forget the memoised probe so one process can exercise both paths. */
export function resetStockMutationReceiptSchemaProbe(): void {
  schemaReady = false
  forgetSchemaNames([RECEIPTS_TABLE.name])
}

async function receiptsAvailable(db: D1Compat): Promise<boolean> {
  if (schemaReady) return true
  try {
    if (await schemaObjectPresent(db, RECEIPTS_TABLE)) {
      schemaReady = true
      return true
    }
  } catch {
    // A transient read failure is not evidence the table is missing; re-probe.
  }
  return false
}

type ReceiptRow = {
  request_json: string
  written: number | null
  response_status: number | null
  response_json: string | null
  completed_at: string | null
}

async function readReceipt(db: D1Compat, actorId: number, requestId: string): Promise<ReceiptRow | undefined> {
  return db.prepare(
    `SELECT request_json, written, response_status, response_json, completed_at
       FROM stock_mutation_receipts WHERE actor_id=@actor AND request_id=@request`,
  ).get<ReceiptRow>({ actor: actorId, request: requestId })
}

/** Whether this person's request id has already written stock. Read-only. */
export async function stockMutationWasWritten(db: D1Compat, actorId: number | null | undefined, body: Record<string, unknown>): Promise<boolean> {
  const requestId = normalizeStockMutationRequestId(body.client_request_id ?? body.clientRequestId)
  if (!requestId || actorId == null) return false
  return Number((await readReceipt(db, actorId, requestId))?.written) === 1
}

/**
 * For a write that found its id already on a receipt: what that receipt says about the same request. Read-only, never
 * takes a claim over. 'in_flight' is a claim that has not written yet, or one released since it was found.
 */
export async function storedStockMutationAnswer(db: D1Compat, actorId: number, requestId: string, body: Record<string, unknown>): Promise<
  { state: 'replay'; body: Record<string, unknown> } | { state: 'conflict' | 'in_flight' }> {
  const row = await readReceipt(db, actorId, requestId)
  if (!row) return { state: 'in_flight' }
  if (row.request_json !== canonicalStockMutationRequest(body)) return { state: 'conflict' }
  if (!row.completed_at && Number(row.written ?? 0) !== 1) return { state: 'in_flight' }
  if (!row.completed_at || row.response_status == null || row.response_status >= 400) return { state: 'conflict' }
  return { state: 'replay', body: JSON.parse(row.response_json || '{}') as Record<string, unknown> }
}

/**
 * Take over a claim that crashed before it wrote anything. Conditional on the
 * exact state that makes takeover safe, so two racing retries cannot both win:
 * whoever's UPDATE reports a changed row owns the write.
 */
async function reclaimStaleStockMutation(db: D1Compat, actorId: number, requestId: string): Promise<boolean> {
  const result = await db.prepare(
    `UPDATE stock_mutation_receipts SET created_at=CURRENT_TIMESTAMP
       WHERE actor_id=@actor AND request_id=@request AND completed_at IS NULL AND written=0
         AND created_at < datetime('now', @window)`,
  ).run({ actor: actorId, request: requestId, window: `-${STOCK_MUTATION_STALE_SECONDS} seconds` })
  return Number(result?.changes ?? 0) > 0
}

async function decideFromStoredReceipt(
  db: D1Compat,
  actorId: number,
  requestId: string,
  row: ReceiptRow,
  canonical: string,
): Promise<StockMutationClaim> {
  if (row.request_json !== canonical) return { state: 'conflict' }
  const wrote = Number(row.written ?? 0) === 1
  if (row.completed_at && row.response_status != null) {
    // A stored FAILURE can only exist for a request that had already written
    // stock (see completeStockMutation's caller); it is never replayed as a
    // success, because the operator has to reconcile it by hand.
    if (row.response_status >= 400) return { state: 'partial' }
    let body: Record<string, unknown> = {}
    try { body = JSON.parse(row.response_json || '{}') as Record<string, unknown> } catch { body = {} }
    return { state: 'replay', status: row.response_status, body }
  }
  if (wrote) return { state: 'partial' }
  if (await reclaimStaleStockMutation(db, actorId, requestId)) return { state: 'claimed' }
  return { state: 'in_flight' }
}

async function claimStockMutation(
  db: D1Compat,
  actorId: number,
  requestId: string,
  kind: StockMutationKind,
  canonical: string,
  requireReceipt = false,
): Promise<StockMutationClaim> {
  if (requireReceipt) {
    try {
      const statement = db.prepare(`INSERT INTO stock_mutation_receipts(actor_id,request_id,kind,request_json)
        VALUES(@actor,@request,@kind,@canonical) ON CONFLICT(actor_id,request_id) DO NOTHING
        RETURNING request_id, request_json, written, response_status, response_json, completed_at`)
      const params = { actor: actorId, request: requestId, kind, canonical }
      const claimed = statement.getOnce ? await statement.getOnce<{ request_id: string }>(params) : await statement.get<{ request_id: string }>(params)
      if (claimed) return { state: 'claimed' }
    } catch (error) {
      const raced = await readReceipt(db, actorId, requestId)
      if (!raced) throw error
      return decideFromStoredReceipt(db, actorId, requestId, raced, canonical)
    }
    const existing = await readReceipt(db, actorId, requestId)
    if (!existing) return { state: 'in_flight' }
    return decideFromStoredReceipt(db, actorId, requestId, existing, canonical)
  }
  if (!requireReceipt && !await receiptsAvailable(db)) return { state: 'disabled' }
  const existing = await readReceipt(db, actorId, requestId)
  if (existing) return decideFromStoredReceipt(db, actorId, requestId, existing, canonical)
  try {
    await db.prepare(
      'INSERT INTO stock_mutation_receipts(actor_id,request_id,kind,request_json) VALUES(@actor,@request,@kind,@canonical)',
    ).run({ actor: actorId, request: requestId, kind, canonical })
  } catch (error) {
    // Lost the race to a concurrent double-submit of the same id: whoever won
    // owns the write, so read their row and answer from it.
    const raced = await readReceipt(db, actorId, requestId)
    // The winner finished and released its claim between our INSERT and this
    // read -- so it refused, and nothing was written. Answering 409 is the
    // honest, non-guessing reply; a 500 here used to turn a benign race into
    // an alarming server error.
    if (!raced) {
      if (requireReceipt) throw error
      return { state: 'in_flight' }
    }
    return decideFromStoredReceipt(db, actorId, requestId, raced, canonical)
  }
  return { state: 'claimed' }
}

/**
 * What the written mark asserts, evaluated inside the physical transaction: the receipt is still this attempt's own and unwritten, and, for a line written under a counts
 * approval, the approval is still claimed by this approver (see the approvalClaim note above). Anything else is a bad JSON path, which aborts and rolls back the whole batch.
 * The claim rides in the same statement, so a claimed write costs no statement more than an unclaimed one.
 */
const ASSERT_UNWRITTEN_SQL = (claimed: boolean) => `json_extract('1',CASE WHEN EXISTS(
     SELECT 1 FROM stock_mutation_receipts WHERE actor_id=@actor AND request_id=@request
       AND kind=@kind AND request_json=@canonical AND written=0 AND completed_at IS NULL
   ) THEN ${claimed ? `CASE WHEN ${APPROVAL_CLAIM_HELD_SQL} THEN '$' ELSE '${APPROVAL_CLAIM_LOST}' END` : "'$'"} ELSE 'stock_request_claim_lost' END)`

/** Abort the whole transaction if another attempt already used or replaced its receipt. */
const markWrittenSql = (claimed: boolean) =>
  `INSERT INTO stock_mutation_receipts(actor_id,request_id,kind,request_json,written)
   VALUES(@actor,@request,@kind,@canonical,${ASSERT_UNWRITTEN_SQL(claimed)})
   ON CONFLICT(actor_id,request_id) DO UPDATE SET written=excluded.written`
const MARK_STOCK_MUTATION_WRITTEN_SQL = markWrittenSql(false)

/** The written mark plus the final answer, in one statement: the receipt completes with the stock it describes. */
const markCompletedSql = (claimed: boolean) =>
  `INSERT INTO stock_mutation_receipts(actor_id,request_id,kind,request_json,written,response_status,response_json,completed_at)
   VALUES(@actor,@request,@kind,@canonical,${ASSERT_UNWRITTEN_SQL(claimed)},@status,@response,CURRENT_TIMESTAMP)
   ON CONFLICT(actor_id,request_id) DO UPDATE SET written=excluded.written,response_status=excluded.response_status,
     response_json=excluded.response_json,completed_at=excluded.completed_at`
const MARK_STOCK_MUTATION_COMPLETED_SQL = markCompletedSql(false)

async function markStockMutationWritten(db: D1Compat, actorId: number, requestId: string, kind: StockMutationKind, canonical: string, claim?: ApprovalClaim): Promise<void> {
  await db.prepare(markWrittenSql(Boolean(claim))).run({ actor: actorId, request: requestId, kind, canonical, ...(claim ? approvalClaimParams(claim) : {}) })
}

async function completeStockMutation(
  db: D1Compat,
  actorId: number,
  requestId: string,
  status: number,
  body: unknown,
): Promise<void> {
  await db.prepare(
    `UPDATE stock_mutation_receipts SET response_status=@status, response_json=@body, completed_at=CURRENT_TIMESTAMP
       WHERE actor_id=@actor AND request_id=@request AND completed_at IS NULL`,
  ).run({ actor: actorId, request: requestId, status, body: JSON.stringify(body ?? {}) })
}

/** A refused or thrown attempt that moved NO stock; drop the claim so the same id can be retried. */
async function releaseStockMutation(db: D1Compat, actorId: number, requestId: string): Promise<void> {
  await db.prepare(
    'DELETE FROM stock_mutation_receipts WHERE actor_id=@actor AND request_id=@request AND completed_at IS NULL AND written=0',
  ).run({ actor: actorId, request: requestId })
}

// Machine-readable codes. The frontend maps all four to a translated sentence
// (utils/stockAdjustOutcome.ts's stockRequestFailureEntry + the en/km packs);
// the English text here is the fallback for a direct API caller.
export const STOCK_MUTATION_INVALID_ID = {
  error: 'Not saved. Reload the app and try again.',
  code: 'invalid_client_request_id',
}

/**
 * A new product sent again under one request id with other details. The stock lines' sentence below says to add the
 * line again, which here would add the starting stock a second time.
 */
export const PRODUCT_ALREADY_SAVED = {
  error: 'This product was already saved with other details. Open it in Products to correct it. To add another product, discard this form first.',
  code: 'product_already_saved',
}

/** The product create's other two refusals, in the words of a product form (the language packs carry the same English). */
export const PRODUCT_SAVE_IN_FLIGHT = {
  error: 'Still saving. Wait a moment and try again.',
  code: 'stock_request_in_flight',
}
export const PRODUCT_SAVE_UNKNOWN = {
  error: 'The product may already be saved. Check Products before saving again.',
  code: 'product_create_outcome_unknown',
}

const STOCK_MUTATION_CONFLICT = {
  error: 'This line was already recorded with different details. Remove this line and add it again if needed.',
  code: 'idempotency_conflict',
}

const STOCK_MUTATION_IN_FLIGHT = {
  error: 'This line is still being recorded on the server. Wait a moment and try again.',
  code: 'stock_request_in_flight',
}

const STOCK_MUTATION_PARTIAL = {
  error: 'Stock was recorded but the request did not finish. Check the Stock Change ledger, then remove this line.',
  code: 'stock_request_partially_applied',
}

const STOCK_RECEIPT_UNAVAILABLE = {
  error: 'Stock recording is temporarily unavailable. Keep this form open and try again.',
  code: 'stock_receipt_unavailable',
}

// The one wrapper both kernels use. `run` is the kernel body, unchanged apart
// from the markWritten() call it now makes before its first stock write.
//
// `openDb` is a THUNK, not a database. A request that carries no
// client_request_id must not touch D1 at all before the kernel does its own
// permission checks -- scripts/test-acquisition-cost-access.cjs asserts
// exactly that with a getDb() tripwire, and it is right to: a refusal that
// opens a connection is a refusal that costs a round trip.
export async function withStockMutationReceipt(
  openDb: () => D1Compat,
  actorId: number | null | undefined,
  kind: StockMutationKind,
  body: Record<string, unknown>,
  json: (value: unknown, status?: number) => Response,
  run: (markWritten: () => Promise<void>, atomicMark: StockMutationAtomicMark) => Promise<Response>,
  options: { requireReceipt?: boolean; budget?: { used: () => number; limit: number; reserve: number; callCounting?: boolean } } = {},
): Promise<Response> {
  const supplied = body.client_request_id ?? body.clientRequestId
  const requestId = normalizeStockMutationRequestId(supplied)
  if (!requestId) {
    // An id that was SENT but cannot be used is refused. Running it
    // unprotected would be the worst of the three answers: the client believes
    // the line is deduped, and it is not.
    if (requestIdWasSupplied(supplied)) return json(STOCK_MUTATION_INVALID_ID, 400)
    if (options.requireReceipt) return json(STOCK_MUTATION_REQUEST_ID_REQUIRED, 400)
    return run(async () => {}, NO_ATOMIC_MARK)
  }
  const approvalClaim = approvalClaimOf(body)
  if (approvalClaim === null) return json(APPROVAL_CLAIM_INVALID, 400)
  if (actorId == null) return options.requireReceipt ? json(STOCK_RECEIPT_UNAVAILABLE, 503) : run(async () => {}, NO_ATOMIC_MARK)
  const db = openDb()
  const canonical = canonicalStockMutationRequest(body)
  let claim: StockMutationClaim
  try { claim = await claimStockMutation(db, actorId, requestId, kind, canonical, options.requireReceipt) }
  catch (error) {
    if (options.requireReceipt) return json(STOCK_RECEIPT_UNAVAILABLE, 503)
    throw error
  }
  if (claim.state === 'disabled') return options.requireReceipt ? json(STOCK_RECEIPT_UNAVAILABLE, 503) : run(async () => {}, NO_ATOMIC_MARK)
  if (claim.state === 'conflict') return json(STOCK_MUTATION_CONFLICT, 409)
  if (claim.state === 'in_flight') return json(STOCK_MUTATION_IN_FLIGHT, 409)
  if (claim.state === 'partial') return json(STOCK_MUTATION_PARTIAL, 409)
  if (claim.state === 'replay') return json({ ...claim.body, replayed: true }, claim.status)

  let wrote = false
  let dispatched = false
  let completing = false
  let completedInBatch = false
  // callCounting: the budget counts D1 calls, and the batch about to be sent is one call whatever its statement count.
  const admit = (statements: number) => {
    const charge = options.budget?.callCounting ? 1 : statements
    if (options.budget && options.budget.used() + charge + options.budget.reserve > options.budget.limit) {
      throw new StockMutationBudgetError()
    }
    dispatched = true
  }
  const markWritten = async () => {
    if (wrote) return
    await markStockMutationWritten(db, actorId, requestId, kind, canonical, approvalClaim)
    wrote = true
  }
  const claimed = approvalClaim ? approvalClaimParams(approvalClaim) : {}
  const atomicMark: StockMutationAtomicMark = {
    statement: () => { completing = false; return wrote ? null : { sql: approvalClaim ? markWrittenSql(true) : MARK_STOCK_MUTATION_WRITTEN_SQL, params: { actor: actorId, request: requestId, kind, canonical, ...claimed } } },
    completedStatement: (outcome) => { if (wrote) return null; completing = true; return { sql: approvalClaim ? markCompletedSql(true) : MARK_STOCK_MUTATION_COMPLETED_SQL,
      params: { actor: actorId, request: requestId, kind, canonical, status: outcome.status, response: JSON.stringify(outcome.body), ...claimed } } },
    committed: () => { wrote = true; if (completing) completedInBatch = true },
    execute: (db, statements) => executeStockMutationBatch(db, statements, atomicMark),
    admit,
    answered: (error) => error instanceof StockMutationBudgetError || String(error).includes(APPROVAL_CLAIM_LOST),
  }
  let response: Response
  try {
    response = await run(markWritten, atomicMark)
  } catch (error) {
    // The approval was taken over or closed first: the batch rolled back whole, nothing was written, and the receipt this attempt made is released.
    if (String(error).includes(APPROVAL_CLAIM_LOST)) { await releaseStockMutation(db, actorId, requestId).catch(() => {}); return json(APPROVAL_CLAIM_LOST_BODY, 409) }
    if (String(error).includes('stock_request_claim_lost')) return json(STOCK_MUTATION_IN_FLIGHT, 409)
    if (!wrote && error instanceof StockTransactionUnavailableError) {
      await releaseStockMutation(db, actorId, requestId)
      return json(stockTransactionRefusal(error)!, 503)
    }
    if (error instanceof StockMutationBudgetError) {
      if (wrote || dispatched) return json(STOCK_MUTATION_UNKNOWN, 503)
      await releaseStockMutation(db, actorId, requestId)
      return json(STOCK_MUTATION_BUDGET, 503)
    }
    if (wrote || dispatched) {
      if (wrote) await completeStockMutation(db, actorId, requestId, 503, STOCK_MUTATION_UNKNOWN).catch(() => {})
      else await releaseStockMutation(db, actorId, requestId).catch(() => {})
      return json(STOCK_MUTATION_UNKNOWN, 503)
    }
    await releaseStockMutation(db, actorId, requestId)
    throw error
  }
  if (response.status < 200 || response.status >= 300) {
    const failure = await response.clone().json().catch(() => ({})) as Record<string, unknown>
    if (String(failure.error || '').includes(APPROVAL_CLAIM_LOST)) { await releaseStockMutation(db, actorId, requestId).catch(() => {}); return json(APPROVAL_CLAIM_LOST_BODY, 409) }
    if (String(failure.error || '').includes('stock_request_claim_lost')) return json(STOCK_MUTATION_IN_FLIGHT, 409)
    const rolledBack = failure.code === 'stock_schema_unavailable'
      || /constraint failed|malformed JSON|bad JSON path|no such (table|column|function)|syntax error|datatype mismatch|too many SQL variables/i.test(String(failure.error || ''))
    if (dispatched && response.status !== 409 && (wrote || !rolledBack)) {
      if (wrote) await completeStockMutation(db, actorId, requestId, 503, STOCK_MUTATION_UNKNOWN).catch(() => {})
      else await releaseStockMutation(db, actorId, requestId).catch(() => {})
      return json(STOCK_MUTATION_UNKNOWN, 503)
    }
    if (!wrote) {
      await releaseStockMutation(db, actorId, requestId)
      return response
    }
    // Stock moved and the kernel still refused. Store the refusal so the retry
    // is told exactly that, rather than being invited to apply the delta again.
    const failed = await response.clone().json().catch(() => ({})) as Record<string, unknown>
    try { await completeStockMutation(db, actorId, requestId, response.status, failed) }
    catch { return json(STOCK_MUTATION_UNKNOWN, 503) }
    return response
  }
  if (completedInBatch) return response
  const stored = await response.clone().json().catch(() => ({})) as Record<string, unknown>
  try { await completeStockMutation(db, actorId, requestId, response.status, stored) }
  catch { return json(STOCK_MUTATION_UNKNOWN, 503) }
  return response
}

export class StockMutationBudgetError extends Error {}

const STOCK_MUTATION_BUDGET = {
  code: 'stock_request_query_budget_exceeded',
  error: 'This request needs more recording capacity. No stock was changed. Keep this form open and retry the same line.',
}
const STOCK_MUTATION_UNKNOWN = {
  code: 'stock_request_outcome_unknown',
  error: 'The stock request may have been recorded. Keep its original details and request id. Retry the same line to check its receipt, or check Stock Changes.',
}
