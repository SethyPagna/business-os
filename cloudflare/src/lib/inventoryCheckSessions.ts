import { checkStockCorrection } from './stockKindRule'
import { readReasons, splitCountReason, unlabelledCountText, type InventoryReason } from './stockReason'
import type { D1Compat } from './db'
import type { SessionUser } from './auth'
import { resolveLowStockConfig, type LowStockConfig } from './lowStockSettings'
import { canApproveInventoryCounts, canApproveInventoryCountTasks, ownCountBars, canIssueInventoryCountTasks, canWorkInventoryCountTasks, getInventoryCheckAccess, INVENTORY_CHECK_MAX_BOARD_BRANCHES, pickedBranchIds, projectInventoryCheckProduct, validateInventoryCheckQuery } from './inventoryCheckAccess'
import { unitsForViewer } from './countSpread'
import { autoCloseParams, autoCloseTaskStatements, CHECKABLE_SQL, newerCountSql, readSessionCountedUnits, type StockUnit, closedTaskIds, finalCountSql, closePickupsStatements, kindOf, OPEN_PICKUP_SQL, OPEN_TASK_COUNT_SQL, PICKUP_MEMBERSHIP, reopenParams, reopenTaskStatements, readTaskLeftToCount, reopenedTaskIds, TASK_COUNTABLE_SQL, taskItemCountableSql, taskItemDoneSql, taskLeftSql, TASK_MEMBERSHIP, taskCloseEventSql, taskOf, tasksCountedBy, taskCountedByActorSql, type TaskBoardFilter } from './inventoryCheckTasks'
import { buildInventoryCheckStockQuery, readInventoryCheckStock, resetInventoryCheckStockSchemaMemo, type InventoryCheckStockRow } from './inventoryCheckStock'
import { buildInventoryCheckProductMembershipQuery } from './inventoryCheckProducts'
import { hasPermission, isAdminControlUser } from './permissions'
import { stockVisibleProductSql } from './productStockGuard'
import { datesCannotTellSql, INVENTORY_CHECK_LOTS_OF_PRODUCTS_SQL, lotOfRow, type LotRow } from './inventoryCheckLots'
import { actorSnapshot } from './actorSnapshot'
import { productsInFlight } from './inventoryCheckPlan'
import { localDateExpr } from './businessDateWindow'
import { schemaObjectsPresent, type SchemaObject } from './schemaObjectProbe'

export type InventoryCheckPrincipal = { id: number; tokenHash: string }
export type InventoryCheckReceipt = { requestId: string; eventId: number; action: string; sessionId: string; sessionRevision: number; itemRevision?: number; replayed: boolean }
export type InventoryCheckSession = { id: string; branch_id: number; created_by: number; title: string; status: 'open' | 'closed'; revision: number; started_at: string; updated_at: string; closed_at: string | null; task_no?: number; scope: Record<string, unknown>; can_edit: boolean; progress: { total: number; unstarted: number; done: number; issue: number } }
/** The task a pickup session stands for (count tasks): its title, how many products it holds and how many are done by the done rule. Sent only on a pickup row of the Count sessions list. */
export type InventoryCheckPickupTask = { id: string; title: string; status: 'open' | 'closed'; total: number; done: number; at_close?: true }
/** The task a row names (a pickup or a submission of it): always its id, number and title; a pickup also carries the board's figures when the task is on the board. */
export type InventoryCheckSessionTask = { id: string; task_no: number | null; title: string } & Partial<Omit<InventoryCheckPickupTask, 'id' | 'title'>>
export type InventoryCheckSessionListItem = InventoryCheckSession & { branch_name: string | null; creator_name?: string | null; approval?: InventoryCheckApproval; task?: InventoryCheckSessionTask; review?: InventoryCheckCountReview }
export type InventoryCheckObservation = { superseded?: boolean; product_id: number; branch_id: number; product_snapshot: Record<string, unknown>; current_product_available: boolean; current_product_name: string | null; state: 'unstarted' | 'done' | 'issue'; reason: string | null; /** `reason` is the whole stored text; beside it its saved reason and the note alone. */ stock_reason: string | null; note: string | null; /** The received date named for units counted above stock. */ found_batch_id?: number; revision: number; counted_quantity?: number | null; baseline_quantity?: number | null; current_quantity?: number | null; stock_changed?: boolean | null; baseline?: Record<string, unknown>; current_stock?: Record<string, unknown> }
export type Actor = SessionUser & { tokenHash: string; product_cost_review_key_available?: number }
export type SessionRow = Omit<InventoryCheckSession, 'scope' | 'can_edit' | 'progress' | 'task_no'> & { organization_id: number | null; scope_json: string; task_no?: number | null; approval_state?: 'waiting' | 'approved' | null
  waiting_at?: string | null; approved_by?: number | null; approved_by_name?: string | null; approved_at?: string | null }
/** The approval of a submitted count (owner, 10 Dec 2026), on the count's own row: absent for a count stored before the rule. `task_open`: the count belongs to an open task, whose approval is the one to give. */
export type InventoryCheckCountReview = { state: 'waiting' | 'approved'; waiting_at: string | null; approved_at: string | null; approved_by_name?: string | null; can_approve: boolean; can_recount?: true; task_open?: true }
type ItemRow = { newer_count?: number | null; session_id: string; product_id: number; branch_id: number; product_snapshot_json: string; current_product_available?: number; current_product_name?: string | null; baseline_quantity: number | null; baseline_json: string; state: InventoryCheckObservation['state']; counted_quantity: number | null; reason: string | null; found_batch_id?: number | null; revision: number; updated_by: number | null; updated_at: string | null }
type EventRow = { id: number; session_id: string; product_id: number | null; actor_id: number; actor_name: string | null; action: string; request_id: string; request_hash: string; before_json: string; after_json: string; result_json: string; created_at: string }
export type Statement = { sql: string; params?: Record<string, unknown> }

export class InventoryCheckSessionError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 503, readonly code: string, readonly details?: Record<string, unknown>) { super(code); this.name = 'InventoryCheckSessionError' }
}
const fail = (status: InventoryCheckSessionError['status'], code: string, details?: Record<string, unknown>): never => { throw new InventoryCheckSessionError(status, code, details) }
export const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : fail(400, 'inventory_check_invalid_request')
const revision = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fail(400, 'inventory_check_revision_required')
const positive = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fail(400, 'inventory_check_invalid_id')
export const requestId = (value: unknown): string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,120}$/.test(value) ? value : fail(400, 'inventory_check_request_id_required')
export const parse = (value: string): Record<string, unknown> => object(JSON.parse(value))
export async function inventoryCheckDigest(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
const CURRENT_ACTOR_SQL = `SELECT u.id,u.username,u.name,u.organization_id,u.role_id,u.permissions,u.is_active,
  r.code AS role_code,r.permissions AS role_permissions,
  EXISTS(SELECT 1 FROM pragma_table_info('products') WHERE name='cost_review_key') AS product_cost_review_key_available
  FROM users u LEFT JOIN roles r ON r.id=u.role_id
  WHERE u.id=@actorId AND u.is_active=1 AND u.deleted_at IS NULL AND COALESCE(u.must_change_password,0)=0
    AND EXISTS(SELECT 1 FROM user_sessions s WHERE s.user_id=u.id AND s.token_hash=@tokenHash
      AND s.revoked_at IS NULL AND julianday(s.expires_at)>julianday('now'))`
export async function currentInventoryCheckActor(db: D1Compat, principal: InventoryCheckPrincipal, write = false): Promise<Actor> {
  const actor = await db.prepare(CURRENT_ACTOR_SQL).get<Actor>({ actorId: principal.id, tokenHash: principal.tokenHash })
  if (!actor) return fail(403, 'inventory_check_authority_changed')
  const access = getInventoryCheckAccess(actor)
  if (!access.canView || write && !access.canCheck) fail(403, 'inventory_check_permission_required')
  return { ...actor, tokenHash: principal.tokenHash }
}
// Positive-only per-isolate memos: a miss re-probes, so a migration that lands later is seen on the next request.
let checkSchemaReady = false
let physicalSignature: string | undefined
const anyObjects = (names: readonly string[]): SchemaObject[] => names.map((name) => ({ kind: 'any', name }))
const CHECK_SCHEMA = anyObjects(['inventory_check_sessions', 'inventory_check_items', 'inventory_check_events', 'inventory_check_events_no_update',
  'inventory_check_events_no_delete', 'inventory_check_sessions_identity', 'inventory_check_sessions_no_delete',
  'inventory_check_items_baseline', 'inventory_check_items_no_delete',
  // the count writers name these indexes in INDEXED BY (lib/inventoryCheckTasks.ts): a Worker that runs before migrations 0318 and 0319 answers the clean schema refusal, not an unmapped D1 error
  'inventory_check_sessions_kind_task', 'inventory_check_sessions_open_task', 'inventory_check_sessions_task_board', 'inventory_check_sessions_task_no'])
const APPROVALS_SCHEMA = anyObjects(['inventory_check_approvals', 'inventory_check_approvals_identity',
  'inventory_check_approvals_decided', 'inventory_check_approvals_claim', 'inventory_check_approvals_no_delete'])
export async function schemaReady(db: D1Compat): Promise<void> {
  if (checkSchemaReady) return
  if (!await schemaObjectsPresent(db, CHECK_SCHEMA)) fail(503, 'inventory_check_schema_unavailable')
  checkSchemaReady = true
}
export const guard = (expression: string, code: string, params: Record<string, unknown>): Statement => ({ sql: `SELECT CASE WHEN ${expression} THEN 1 ELSE json_extract('[]','$[${code}]') END`, params })
export function authorityGuard(actor: Actor): Statement {
  return guard(`EXISTS(SELECT 1 FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.id=@actorId
    AND u.is_active=1 AND u.deleted_at IS NULL AND COALESCE(u.must_change_password,0)=0
    AND u.username IS @actorName AND u.organization_id IS @organization AND u.role_id IS @roleId
    AND u.permissions IS @permissions AND r.code IS @roleCode AND r.permissions IS @rolePermissions
    AND EXISTS(SELECT 1 FROM user_sessions s WHERE s.user_id=u.id AND s.token_hash=@tokenHash
      AND s.revoked_at IS NULL AND julianday(s.expires_at)>julianday('now')))
    AND NOT EXISTS(SELECT 1 FROM system_flags WHERE key='maintenance')`, 'inventory_check_authority_changed', {
    actorId: actor.id, actorName: actor.username, organization: actor.organization_id, roleId: actor.role_id,
    permissions: actor.permissions, roleCode: actor.role_code ?? null, rolePermissions: actor.role_permissions ?? null, tokenHash: actor.tokenHash,
  })
}
export async function sessionRow(db: D1Compat, actor: Actor, id: string): Promise<SessionRow> {
  const row = await db.prepare('SELECT * FROM inventory_check_sessions WHERE id=@id AND organization_id IS @organization').get<SessionRow>({ id, organization: actor.organization_id })
  return row || fail(404, 'inventory_check_session_not_found')
}
/** The kind of a session row: 'task', 'pickup' (count tasks), 'submission', 'visible_page', ... or '' when its scope names none. */
function membershipOf(session: Pick<SessionRow, 'scope_json'>): string {
  try { const membership = parse(session.scope_json).membership; return typeof membership === 'string' ? membership : '' } catch { return '' }
}
// A task is edited (closed) by whoever may issue tasks, whoever made it; a pickup by the picker, or by whoever may issue tasks (that is a hand-back). Any other session: its creator or an administrator.
const canEdit = (actor: Actor, session: SessionRow): boolean => {
  const kind = membershipOf(session)
  if (kind === TASK_MEMBERSHIP) return canIssueInventoryCountTasks(actor)
  if (kind === PICKUP_MEMBERSHIP) return getInventoryCheckAccess(actor).canView && (isAdminControlUser(actor) || session.created_by === actor.id) || canIssueInventoryCountTasks(actor)
  return getInventoryCheckAccess(actor).canCheck && (isAdminControlUser(actor) || session.created_by === actor.id)
}
/** Whoever may edit a task or a pickup they did not create is treated as the administrator by the write's guard. */
const elevated = (actor: Actor, session: SessionRow): boolean => isAdminControlUser(actor) || [TASK_MEMBERSHIP, PICKUP_MEMBERSHIP].includes(membershipOf(session)) && canIssueInventoryCountTasks(actor)
function sessionGuard(actor: Actor, session: SessionRow, expected: number, status: string): Statement {
  return guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @organization
    AND branch_id=@branchId AND created_by=@creator AND revision=@expected AND status=@status
    AND (@admin=1 OR created_by=@actorId))`, 'inventory_check_conflict', {
    id: session.id, organization: actor.organization_id, branchId: session.branch_id, creator: session.created_by,
    expected, status, admin: Number(elevated(actor, session)), actorId: actor.id,
  })
}
async function progress(db: D1Compat, id: string) {
  const row = await db.prepare(`SELECT COUNT(*) AS total,SUM(state='unstarted') AS unstarted,SUM(state='done') AS done,SUM(state='issue') AS issue FROM inventory_check_items WHERE session_id=@id`).get<Record<string, number>>({ id })
  return { total: Number(row?.total || 0), unstarted: Number(row?.unstarted || 0), done: Number(row?.done || 0), issue: Number(row?.issue || 0) }
}
// One rule for who may see a staff member's name on any Inventory check surface (history actor_name, session creator_name).
export const canSeeStaffIdentity = (actor: SessionUser, accountId: number): boolean => isAdminControlUser(actor) || hasPermission(actor,'audit_log') || accountId === actor.id
/** The branch of one session, for a session view of the products list: same actor and organization fence as reading the session, without its items or stock. */
export async function getInventoryCheckSessionBranch(db: D1Compat, principal: InventoryCheckPrincipal, id: string): Promise<{ branch_id: number }> {
  const actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  return { branch_id: (await sessionRow(db, actor, id)).branch_id }
}
async function projectSession(db: D1Compat, actor: Actor, row: SessionRow, counts?: InventoryCheckSession['progress']): Promise<InventoryCheckSession> {
  const scope = parse(row.scope_json), access = getInventoryCheckAccess(actor)
  if (!access.fields.brand) delete scope.brand
  if (!access.fields.category) delete scope.category
  if (!access.fields.stock) delete scope.stockState
  if (!access.fields.barcode) delete scope.barcode
  if (!access.fields.received) for(const key of ['startDate','endDate','createdFrom','createdTo']) delete scope[key]
  const selection = scope.selection as { filters?: Record<string, unknown> } | undefined
  if (selection?.filters) {
    const filters = { ...selection.filters }
    if (!access.fields.brand) delete filters.brand
    if (!access.fields.category) delete filters.category
    if (!access.fields.stock) delete filters.stockState
    scope.selection = { ...selection, filters }
  }
  const sortField = {stock:'stock',qty_sold:'sales',customer_count:'customers',received_date:'received',price:'price',cost:'cost'}[String(scope.sortBy)] as keyof typeof access.fields | undefined
  if (sortField && !access.fields[sortField]) delete scope.sortBy
  return { id: row.id, branch_id: row.branch_id, created_by: row.created_by, title: row.title, status: row.status, revision: row.revision,
    started_at: row.started_at, updated_at: row.updated_at, closed_at: row.closed_at, ...(row.task_no != null ? { task_no: Number(row.task_no) } : {}), scope, can_edit: canEdit(actor, row), progress: counts ?? await progress(db, row.id) }
}
const STOCK_COLUMNS = ['quantity','recorded_ordinary_quantity','recorded_lot_quantity','recorded_damaged_quantity','recorded_cache_quantity','global_ordinary_quantity','global_lot_quantity','global_damaged_quantity','unallocated_damaged_quantity'] as const
function stockProjection(stock: InventoryCheckStockRow | Record<string, unknown>): Record<string, unknown> {
  const value = stock as Record<string, unknown>
  return { ...Object.fromEntries(STOCK_COLUMNS.map(key => [key, typeof value[key] === 'number' && Number.isFinite(value[key]) ? value[key] : null])),
    consistent: value.consistent === true, flags: Array.isArray(value.flags) ? value.flags.filter(flag => typeof flag === 'string') : [] }
}
/** The counted figure is the counter's own, a stock holder's, and an approver's: whoever may approve a count sees what was counted, never the stock. */
export const mayReadCountedFigure = (actor: Actor, stockField: boolean, ownSession: boolean): boolean => stockField || ownSession || canApproveInventoryCountTasks(actor)
/** The reason in its two parts, beside the whole text. The sentence a count without words gets is nobody's note. */
const saidOf = (reasons: readonly InventoryReason[], reason: string | null) => splitCountReason(reasons, reason === DEFAULT_COUNT_NOTE ? null : reason)
function projectObservation(actor: Actor, row: ItemRow, ownSession: boolean, reasons: readonly InventoryReason[], current?: InventoryCheckStockRow): InventoryCheckObservation {
  const access = getInventoryCheckAccess(actor)
  const reason = access.fields.stock ? row.reason : unlabelledCountText(reasons, row.reason)
  return { product_id: row.product_id, branch_id: row.branch_id, product_snapshot: projectInventoryCheckProduct(parse(row.product_snapshot_json), access),
    current_product_available: row.current_product_available === 1, current_product_name: row.current_product_name ?? null,
    state: row.state, reason, ...(access.fields.stock ? saidOf(reasons, reason) : { stock_reason: null, note: reason === DEFAULT_COUNT_NOTE ? null : reason }), revision: row.revision,
    ...(access.fields.stock && row.found_batch_id ? { found_batch_id: Number(row.found_batch_id) } : {}),
    ...(row.newer_count != null ? { superseded: row.newer_count === 1 } : {}),
    ...(mayReadCountedFigure(actor, access.fields.stock, ownSession) ? { counted_quantity:row.counted_quantity } : {}),
    ...(access.fields.stock ? { baseline_quantity: row.baseline_quantity,
      current_quantity: current?.quantity ?? null, stock_changed: row.baseline_quantity == null || current?.quantity == null ? null : Math.abs(row.baseline_quantity-current.quantity)>1e-9,
      baseline: stockProjection(parse(row.baseline_json)), ...(current ? { current_stock: stockProjection(current) } : {}) } : {}) }
}
/** What a submitted count's approval looks like to a viewer who may see stock (the approval row exists only for counts that differ, so it is withheld from everyone else). */
export type ApprovalAppliedLine = { before: number; target: number; after: number; at: string; settled?: true; clamped?: true; wanted?: number }
export type InventoryCheckApproval = { status: 'pending' | 'approved' | 'rejected'; lines: number; applied: number; submitted_at: string; can_approve: boolean;
  /** Decided by the system, not by a person: every line was replaced by a newer count (queue-first). It has no decider; its decision_note says why. */
  replaced?: true;
  decided_at?: string; decision_note?: string | null; decided_by_name?: string | null; applied_lines?: Record<string, ApprovalAppliedLine>;
  /** Stock may already have moved for this approval: it can no longer be rejected; it ends by being finished or closed, and another approver takes it over only when its claimer is gone. */
  applying?: boolean; applying_request_id?: string;
  /** Sent with `applying` (detail): the products the claim has planned or part-written, ascending. Only these lines are being applied; a decision on any other line is still accepted. */
  planned_lines?: number[];
  /** The approval was ended by a close: the lines applied stay applied (status approved), and these were NOT applied, each with the reason (a refusal code or inventory_check_not_applied). */
  closed?: { lines: Record<string, string> };
  /** Per product, the stock the counter saw when counting: the figure the count is measured against. */
  baselines?: Record<string, number>;
  /** Lines replaced by a newer count of the same product (queue-first: one waiting item per product): product id -> the session of the newer count. They are never applied. */
  superseded?: Record<string, string>;
  /** What the approver decided per product (migration 0316): a rejected line is never applied; a modified line is applied from the modified figure. Absent key: the line is open. */
  line_decisions?: Record<string, ApprovalLineDecision>;
  /** The product ids of the approval's lines, fixed when it was created (migration 0316), ascending. Absent: not recorded (created before the column existed); `lines` is then only a count. */
  line_ids?: number[] }
/** One approver decision on one line, as stored (by is the account id, never shown) and as projected (by_name only to a viewer who may see staff names). */
export type ApprovalLineDecision = { decision: 'reject' | 'modify'; counted?: number; lots?: Array<{ batchId: number; counted: number }>; note?: string | null; by?: number; by_name?: string | null; at: string }
export type ApprovalRow = { session_id: string; status: 'pending' | 'approved' | 'rejected'; lines: number; submitted_by: number; submitted_at: string;
  decided_by: number | null; decided_by_name: string | null; decided_at: string | null; decision_note: string | null; decision_request_id: string | null; applied_json: string;
  applying_request_id: string | null; applying_by: number | null; applying_at: string | null; takeovers: number; closed_json: string | null; baselines_json?: string; superseded_json?: string; line_decisions_json?: string; line_set_json?: string | null; plan_json?: string }
export const APPROVAL_COLUMNS = 'session_id,status,lines,submitted_by,submitted_at,decided_by,decided_by_name,decided_at,decision_note,decision_request_id,applied_json,applying_request_id,applying_by,applying_at,takeovers,closed_json'
export const APPROVAL_DETAIL_COLUMNS = `${APPROVAL_COLUMNS},baselines_json,superseded_json,line_decisions_json,line_set_json,plan_json`
let approvalsSchemaReady = false
/** True once migration 0286 (the table and its four triggers) is applied; a positive answer is remembered for the isolate, a miss re-probes. */
export async function approvalsAvailable(db: D1Compat): Promise<boolean> {
  if (approvalsSchemaReady) return true
  try {
    approvalsSchemaReady = await schemaObjectsPresent(db, APPROVALS_SCHEMA)
  } catch { approvalsSchemaReady = false }
  return approvalsSchemaReady
}
let lotLinesSchemaReady = false
let lotLinesMissingAt = 0
/**
 * True once migration 0294 (inventory_check_lot_lines) is applied; a positive answer is remembered for the isolate. A MISSING table is remembered for retryAfterMs (the routes pass the plan's
 * read-switch window, readSwitchMemoMs): without 0294 every list, overlay and lots read would otherwise spend a D1 call on a probe that cannot succeed. It is a window, not for ever, so a migration
 * applied while the isolate lives is seen within it. Any other failure (a transient D1 error) is never remembered. 0 (the default) probes every time.
 */
export async function lotLinesAvailable(db: D1Compat, retryAfterMs = 0, now: number = Date.now()): Promise<boolean> {
  if (lotLinesSchemaReady) return true
  if (retryAfterMs > 0 && lotLinesMissingAt > 0 && now - lotLinesMissingAt < retryAfterMs) return false
  try {
    // A zero-row probe of the table itself (the migration creates the table, its index and its two triggers together): it reads no schema rows, which a cold isolate pays for with a sqlite_master scan.
    await db.prepare('SELECT 1 FROM inventory_check_lot_lines LIMIT 0').all()
    lotLinesSchemaReady = true; lotLinesMissingAt = 0
  } catch (error) {
    lotLinesSchemaReady = false
    lotLinesMissingAt = /no such table/i.test(error instanceof Error ? error.message : String(error)) ? now : 0
  }
  return lotLinesSchemaReady
}
/** Test hook: forget what this isolate learned about the table. */
export function resetLotLinesProbeForTests(): void { lotLinesSchemaReady = false; lotLinesMissingAt = 0 }
export async function approvalsReady(db: D1Compat): Promise<void> {
  if (!await approvalsAvailable(db)) fail(503, 'inventory_check_schema_unavailable')
}
export function appliedLines(json: string): Record<string, ApprovalAppliedLine> {
  try {
    const lines = (JSON.parse(json) as { lines?: unknown }).lines
    return lines && typeof lines === 'object' && !Array.isArray(lines) ? lines as Record<string, ApprovalAppliedLine> : {}
  } catch { return {} }
}
export function approvalBaselines(json: string | undefined): Record<string, number> {
  try {
    const parsed = JSON.parse(json ?? '{}') as unknown
    const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : []
    return Object.fromEntries(entries.filter(([, value]) => typeof value === 'number' && Number.isFinite(value))) as Record<string, number>
  } catch { return {} }
}
/** The lines a newer count replaced: product id -> the session of that count. */
export function supersededLines(json: string | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(json ?? '{}') as unknown
    const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : []
    return Object.fromEntries(entries.filter(([, value]) => typeof value === 'string')) as Record<string, string>
  } catch { return {} }
}
/** The approver's decisions per product (migration 0316); an unreadable or missing column is no decision at all. */
export function lineDecisions(json: string | undefined | null): Record<string, ApprovalLineDecision> {
  try {
    const parsed = JSON.parse(json ?? '{}') as unknown
    const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.entries(parsed) : []
    return Object.fromEntries(entries.filter(([, value]) => !!value && typeof value === 'object' && ((value as { decision?: unknown }).decision === 'reject' || (value as { decision?: unknown }).decision === 'modify'))) as Record<string, ApprovalLineDecision>
  } catch { return {} }
}
/** The product ids of an approval's recorded line set, ascending; null when none is recorded (a NULL column: created before migration 0316, or by a Worker that does not know it). */
export function lineSetIds(json: string | null | undefined): number[] | null {
  if (json == null) return null
  try {
    const parsed = JSON.parse(json) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const ids = Object.keys(parsed).map(key => Number(key))
    return ids.every(id => Number.isSafeInteger(id) && id > 0) ? ids.sort((a, b) => a - b) : null
  } catch { return null }
}
/** The lines a close left unapplied, each with its reason. */
export function closedLines(json: string | null): { lines: Record<string, string> } | undefined {
  if (!json) return undefined
  try {
    const lines = (JSON.parse(json) as { lines?: unknown }).lines
    return { lines: lines && typeof lines === 'object' && !Array.isArray(lines) ? lines as Record<string, string> : {} }
  } catch { return { lines: {} } }
}
/** The decisions as a viewer sees them: the figures and the note, who decided only for a viewer who may see staff names. */
function projectLineDecisions(actor: Actor, json: string): Record<string, ApprovalLineDecision> {
  return Object.fromEntries(Object.entries(lineDecisions(json)).map(([productId, entry]) => {
    const { by, by_name, ...rest } = entry
    return [productId, { ...rest, ...(typeof by === 'number' && canSeeStaffIdentity(actor, by) && by_name ? { by_name } : {}) }]
  }))
}
export function projectApproval(actor: Actor, row: ApprovalRow, detail = false): InventoryCheckApproval {
  const applied = appliedLines(row.applied_json), closed = closedLines(row.closed_json)
  return { status: row.status, lines: row.lines, applied: Object.keys(applied).length, submitted_at: row.submitted_at, can_approve: canApproveInventoryCounts(actor),
    ...(row.decided_at ? { decided_at: row.decided_at, decision_note: row.decision_note } : {}),
    ...(row.status === 'rejected' && row.decided_by == null && row.decided_at ? { replaced: true as const } : {}),
    ...(closed ? { closed } : {}),
    ...(row.decided_by != null && canSeeStaffIdentity(actor, row.decided_by) ? { decided_by_name: row.decided_by_name } : {}),
    ...(row.status === 'pending' && row.applying_request_id ? { applying: true, ...(row.applying_by === actor.id ? { applying_request_id: row.applying_request_id } : {}), ...(detail && row.plan_json !== undefined ? { planned_lines: productsInFlight(row.plan_json, row.applied_json) } : {}) } : {}),
    ...(detail ? { applied_lines: applied, ...(row.baselines_json ? { baselines: approvalBaselines(row.baselines_json) } : {}),
      ...(Object.keys(supersededLines(row.superseded_json)).length ? { superseded: supersededLines(row.superseded_json) } : {}),
      ...(row.line_decisions_json !== undefined ? { line_decisions: projectLineDecisions(actor, row.line_decisions_json) } : {}),
      ...(lineSetIds(row.line_set_json) ? { line_ids: lineSetIds(row.line_set_json) as number[] } : {}) } : {}) }
}
/** One query for the approvals of the given sessions, inside the viewer's organization. Callers ask only for viewers who may see stock. */
export async function approvalRows(db: D1Compat, actor: Actor, ids: string[], detail = false): Promise<ApprovalRow[]> {
  if (!ids.length) return []
  await approvalsReady(db)
  return db.prepare(`SELECT ${detail ? APPROVAL_DETAIL_COLUMNS : APPROVAL_COLUMNS} FROM inventory_check_approvals WHERE organization_id IS @organization
    AND session_id IN (SELECT value FROM json_each(@ids))`).all<ApprovalRow>({ organization: actor.organization_id, ids: JSON.stringify(ids) })
}
/**
 * THE rule for "this count line differs from stock", used by the statement that creates an approval (its `lines`) and by the engine that decides it (which lines it plans, rejects or closes), so the
 * two can never disagree. A line differs when its total differs, or when any received date it was typed for differs: a shortage on one date and a surplus on another (sums equal) is still two
 * wrong figures. `dated` is false only for a database without migration 0294 (no lines table, so no dates). `eps`: the SQL text of the tolerance (a bound parameter or a literal).
 */
export const countDiffersSql = (i: string, eps: string, dated = true): string => `(${i}.baseline_quantity IS NOT NULL AND (abs(${i}.baseline_quantity-${i}.counted_quantity)>${eps}${dated
  ? ` OR EXISTS(SELECT 1 FROM inventory_check_lot_lines l WHERE l.session_id=${i}.session_id AND l.product_id=${i}.product_id AND abs(l.seen_quantity-l.counted_quantity)>${eps})` : ''}))`
/**
 * A line waits when its approval is pending, the product is one of the approval's LINES, no stock write for it has been recorded, no newer count of the product has replaced it and the approver has not
 * rejected it (a rejected line is never applied). The lines are the set the approval was created with (line_set_json, migration 0316): one stored answer for every reader, whatever the rule that built it
 * (a product whose received dates differ with equal totals is a line). Only an approval with no recorded set (NULL: made by a Worker that does not know the column, in a deploy window or after a rollback) falls back to the engine's own rule, countDiffersSql (the item total or any received date), so every reader and the engine agree for it too.
 */
export const waitingLineSql = (a: string, i: string): string => `${a}.status='pending' AND CASE WHEN ${a}.line_set_json IS NULL THEN ${countDiffersSql(i, '0.000000001')}
    ELSE json_extract(${a}.line_set_json,'$."'||${i}.product_id||'"') IS NOT NULL END
  AND json_extract(${a}.applied_json,'$.lines."'||${i}.product_id||'"') IS NULL AND json_extract(${a}.superseded_json,'$."'||${i}.product_id||'"') IS NULL
  AND json_extract(${a}.line_decisions_json,'$."'||${i}.product_id||'".decision') IS NOT 'reject'`
const WAITING_LINE_SQL = waitingLineSql('a', 'i')
/** Does this one count line still wait for approval? (Fix stock is held while it does.) */
export async function lineWaitsForApproval(db: D1Compat, sessionId: string, productId: number): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS waiting FROM inventory_check_approvals a JOIN inventory_check_items i ON i.session_id=a.session_id
    WHERE a.session_id=@sessionId AND i.product_id=@productId AND ${WAITING_LINE_SQL} LIMIT 1`).get<{ waiting: number }>({ sessionId, productId })
  return row?.waiting === 1
}
/** Does ANY count of this product at this branch still wait for approval? (ic_lot_counts: a direct Set is held while one does.) Index 0285 finds the product's lines at the branch, the approval is a primary-key step each. */
export async function productWaitsForApproval(db: D1Compat, productId: number, branchId: number): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS waiting FROM inventory_check_items i JOIN inventory_check_approvals a ON a.session_id=i.session_id
    WHERE i.product_id=@productId AND i.branch_id=@branchId AND ${WAITING_LINE_SQL} LIMIT 1`).get<{ waiting: number }>({ productId, branchId })
  return row?.waiting === 1
}
/** The page's counts that still wait for approval, as `${session id}:${product id}`: one query for a page of list rows, inside the viewer's organization. Only a count that differs from stock waits; a matching line of the same submission does not. */
export async function pendingApprovalLines(db: D1Compat, actor: Actor, productIds: number[]): Promise<Set<string>> {
  if (!productIds.length) return new Set()
  await approvalsReady(db)
  const rows = await db.prepare(`SELECT i.session_id,i.product_id FROM inventory_check_approvals a JOIN inventory_check_items i ON i.session_id=a.session_id
    WHERE a.organization_id IS @organization AND i.product_id IN (SELECT value FROM json_each(@ids)) AND ${WAITING_LINE_SQL}`)
    .all<{ session_id: string; product_id: number }>({ organization: actor.organization_id, ids: JSON.stringify(productIds) })
  return new Set(rows.map(row => `${row.session_id}:${row.product_id}`))
}
async function sessionApproval(db: D1Compat, actor: Actor, id: string, options: { approvals?: boolean }): Promise<{ approval?: InventoryCheckApproval }> {
  if (!options.approvals || !getInventoryCheckAccess(actor).fields.stock) return {}
  const row = (await approvalRows(db, actor, [id], true))[0]
  return row ? { approval: projectApproval(actor, row, true) } : {}
}
/** Which of these counts have a stock approval, in any state. Only the fact leaves the database, so it may be asked for a viewer who is shown no approvals. */
async function withStockApproval(db: D1Compat, organization: number | null, ids: string[]): Promise<Set<string>> {
  if (!await approvalsAvailable(db)) return new Set()
  const rows = await db.prepare('SELECT session_id FROM inventory_check_approvals WHERE organization_id IS @organization AND session_id IN (SELECT value FROM json_each(@ids))').all<{ session_id: string }>({ organization, ids: JSON.stringify(ids) })
  return new Set(rows.map((row) => row.session_id))
}
/** The never-counted items of the tasks that hold the product of count item `i` at its branch (the 0285 prefix (product, branch, NULL)), their task as `t`. */
const taskOfItemSql = (i: string): string => `inventory_check_items n INDEXED BY inventory_check_items_product_latest CROSS JOIN inventory_check_sessions t ON t.id=n.session_id
      WHERE n.product_id=${i}.product_id AND n.branch_id=${i}.branch_id AND n.updated_at IS NULL AND t.organization_id IS @org AND ${kindOf('t')}='${TASK_MEMBERSHIP}'`
/** Was count item `i` one of the figures an approved task was approved with? Parameter: @org. */
const approvedRestSql = (i: string): string => `${i}.state IN ('done','issue') AND EXISTS(SELECT 1 FROM ${taskOfItemSql(i)} AND t.status='closed' AND t.approval_state='approved' AND t.started_at<=${i}.updated_at AND t.closed_at>=${i}.updated_at)`
/** Which of these counts an approved task rests on: such a count cannot be handed back. */
async function countsUnderApprovedTask(db: D1Compat, organization: number | null, ids: string[]): Promise<Set<string>> {
  const rows = await db.prepare(`SELECT DISTINCT i.session_id AS id FROM inventory_check_items i WHERE i.session_id IN (SELECT value FROM json_each(@ids)) AND ${approvedRestSql('i')}`).all<{ id: string }>({ org: organization, ids: JSON.stringify(ids) })
  return new Set(rows.map((row) => row.id))
}
/** The review of a submitted count as a viewer sees it (never for a task or a pickup, nor a count stored before the rule). `another`: whether another approver exists, read only for a holder who made this count. */
async function countReview(actor: Actor, row: SessionRow, taskOpen: boolean, another: () => Promise<boolean>, approvedRest: () => Promise<boolean>): Promise<InventoryCheckCountReview | undefined> {
  const state = row.approval_state
  if ((state !== 'waiting' && state !== 'approved') || [TASK_MEMBERSHIP, PICKUP_MEMBERSHIP].includes(membershipOf(row))) return undefined
  const canApprove = state === 'waiting' && !taskOpen && canApproveInventoryCountTasks(actor) && !(row.created_by === actor.id && ownCountBars(actor) && await another())
  const canRecount = state === 'waiting' && !taskOpen && (canApprove || canIssueInventoryCountTasks(actor)) && !await approvedRest()
  return { state, waiting_at: row.waiting_at ?? null, approved_at: state === 'approved' ? row.approved_at ?? null : null,
    ...(state === 'approved' && row.approved_by != null && row.approved_by_name && canSeeStaffIdentity(actor, row.approved_by) ? { approved_by_name: row.approved_by_name } : {}),
    can_approve: canApprove, ...(canRecount ? { can_recount: true as const } : {}), ...(taskOpen ? { task_open: true as const } : {}) }
}
export async function getInventoryCheckSession(db: D1Compat, principal: InventoryCheckPrincipal, id: string, options: { approvals?: boolean; lotLines?: boolean } = {}) {
  let actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  const session = await sessionRow(db, actor, id)
  // A count that has an approval says per line whether a newer count of the product replaced it (the approver is not offered a Set over a newer count).
  const reviewing = session.approval_state != null
  const items = await db.prepare(`SELECT i.*,CASE WHEN ${CURRENT_PRODUCT_CHECKABLE_SQL} THEN 1 ELSE 0 END AS current_product_available,
    CASE WHEN ${CURRENT_PRODUCT_CHECKABLE_SQL} THEN p.name END AS current_product_name${reviewing ? `,CASE WHEN i.state IN ('done','issue') THEN ${newerCountSql('i', '@organization')} END AS newer_count` : ''}
    FROM inventory_check_items i LEFT JOIN products p ON p.id=i.product_id WHERE i.session_id=@id ORDER BY i.product_id`).all<ItemRow>(reviewing ? { id, organization: session.organization_id } : { id })
  if (items.length > 500) fail(503, 'inventory_check_membership_unavailable')
  const current = await readInventoryCheckStock(db, { branchId: session.branch_id, productIds: items.map(item => item.product_id) })
  actor = await currentInventoryCheckActor(db, principal)
  if (actor.organization_id !== session.organization_id) fail(404, 'inventory_check_session_not_found')
  const byId = new Map(current.map(row => [row.product_id, row]))
  const approval = await sessionApproval(db, actor, session.id, options)
  // ic_lot_counts: what was typed per received date (by the table's key, one read), shown under the counts of this session; the figures follow the counted/seen rules of the item itself.
  const linesOf = new Map<number, Array<Record<string, unknown>>>()
  const access = getInventoryCheckAccess(actor), ownSession = session.created_by === actor.id
  if (options.lotLines && mayReadCountedFigure(actor, access.fields.stock, ownSession) && await lotLinesAvailable(db)) {
    const rows = await db.prepare(`SELECT l.product_id,l.batch_id,l.scope,l.counted_quantity,l.seen_quantity,pb.received_at FROM inventory_check_lot_lines l LEFT JOIN product_batches pb ON pb.id=l.batch_id
      WHERE l.session_id=@id ORDER BY l.product_id,l.batch_id`).all<{ product_id: number; batch_id: number; scope: string; counted_quantity: number; seen_quantity: number | null; received_at: string | null }>({ id })
    for (const row of rows) {
      const list = linesOf.get(Number(row.product_id)) ?? []
      list.push({ batch_id: Number(row.batch_id), scope: row.scope === 'branch' ? 'branch' : 'lot', counted: Number(row.counted_quantity),
        ...(access.fields.stock && row.seen_quantity != null ? { seen: Number(row.seen_quantity) } : {}), ...(access.fields.received && row.received_at ? { received_at: row.received_at } : {}) })
      linesOf.set(Number(row.product_id), list)
    }
  }
  const owner = reviewing ? parse(session.scope_json).task : null
  const taskOpen = session.approval_state === 'waiting' && typeof owner === 'string'
    && (await db.prepare(`SELECT 1 AS open FROM inventory_check_sessions WHERE id=@task AND organization_id IS @organization AND status='open'`).get<{ open: number }>({ task: owner, organization: session.organization_id })) != null
  const found = await countReview(actor, session, taskOpen, () => anotherTaskApproverExists(db, actor),
    async () => (await countsUnderApprovedTask(db, actor.organization_id, [session.id])).size > 0)
  const review = found?.can_approve && ('approval' in approval || (await withStockApproval(db, session.organization_id, [session.id])).size) ? { ...found, can_approve: false } : found
  const reasons = items.some(item => item.reason) ? await readReasons(db) : []
  return { item: await projectSession(db, actor, session), items: items.map(item => ({ ...projectObservation(actor, item, ownSession, reasons, byId.get(item.product_id)), ...(item.state !== 'unstarted' && linesOf.has(item.product_id) ? { lot_lines: linesOf.get(item.product_id) } : {}) })), ...approval, ...(review ? { review } : {}) }
}
/** The units of one submitted count for the Set that follows its approval: the products still at this count's figure (no newer count) whose figure differs from stock now. Null for a viewer who does not see stock. */
export async function readInventoryCheckSessionUnits(db: D1Compat, principal: InventoryCheckPrincipal, id: string, limit: number, all = false): Promise<StockUnit[] | null> {
  const actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  const session = await sessionRow(db, actor, id)
  const { fields } = getInventoryCheckAccess(actor)
  if (!fields.stock) return null
  const units = unitsForViewer(await readSessionCountedUnits(db, { organization: session.organization_id, id, limit }), fields.received)
  return all ? units : units.filter((unit) => unit.differs)
}
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
function businessDay(value: unknown): string | null {
  if (value == null || value === '') return null
  if (typeof value !== 'string' || !ISO_DAY.test(value)) return fail(400, 'inventory_check_invalid_filter')
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0,10) !== value ? fail(400, 'inventory_check_invalid_filter') : value
}
function sessionListFilters(query: Record<string, string>) {
  const status = query.status == null || query.status === '' ? null : query.status === 'open' || query.status === 'closed' ? query.status : fail(400, 'inventory_check_invalid_filter')
  const mine = query.mine == null || query.mine === '' || query.mine === '0' ? 0 : query.mine === '1' ? 1 : fail(400, 'inventory_check_invalid_filter')
  const startDate = businessDay(query.startDate), endDate = businessDay(query.endDate)
  if (startDate && endDate && startDate > endDate) fail(400, 'inventory_check_invalid_filter')
  return { status, mine, startDate, endDate }
}
/** The filters of the task board: the list's own three, refused the same way; null when none narrows it (the board is then read and cached as it always was). */
export function taskBoardFilter(query: { mine?: string; startDate?: string; endDate?: string }): TaskBoardFilter | null {
  const { mine, startDate, endDate } = sessionListFilters({ mine: query.mine ?? '', startDate: query.startDate ?? '', endDate: query.endDate ?? '' })
  return mine || startDate || endDate ? { mine: mine === 1, startDate, endDate } : null
}
const SESSION_LIST_MAX_PAGE_SIZE = 100
type SessionListRow = SessionRow & { branch_name: string | null; creator_username: string | null; item_total: number; item_unstarted: number; item_done: number; item_issue: number }
/** The rows of the sessions `pageSql` picks, each with its branch, its creator and its progress. */
const sessionRowsSql = (pageSql: string, order = 'page.updated_at DESC,page.id DESC') => `WITH page AS (${pageSql})
      SELECT page.*,b.name AS branch_name,u.username AS creator_username,COUNT(i.product_id) AS item_total,SUM(i.state='unstarted') AS item_unstarted,SUM(i.state='done') AS item_done,SUM(i.state='issue') AS item_issue
      FROM page LEFT JOIN inventory_check_items i ON i.session_id=page.id LEFT JOIN branches b ON b.id=page.branch_id LEFT JOIN users u ON u.id=page.created_by
      GROUP BY page.id ORDER BY ${order}`
/** `tasks`: the open and recent tasks of a branch (the cached Tasks board), so a pickup row can carry the progress of its task without a read of its own. */
export async function listInventoryCheckSessions(db: D1Compat, principal: InventoryCheckPrincipal, query: Record<string, string>, options: { approvals?: boolean; tasks?: (branchId: number) => Promise<Map<string, InventoryCheckPickupTask>> } = {}) {
  let actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  const page = pageNumber(query.page, 1, 100000), pageSize = pageNumber(query.pageSize, 20, SESSION_LIST_MAX_PAGE_SIZE)
  // The view of the counts outside a task may name several branches (looking only); the list without a view takes one.
  const branches = query.view === 'outside' && query.branchId?.includes(',') ? pickedBranchIds(query.branchId, INVENTORY_CHECK_MAX_BOARD_BRANCHES) : null
  const branchId = branches ? branches.length === 1 ? branches[0] : null : query.branchId ? positive(Number(query.branchId)) : null
  const filters = sessionListFilters(query)
  const outsideView = query.view == null || query.view === '' ? false : query.view === 'outside' ? true : fail(400, 'inventory_check_invalid_filter')
  if (outsideView && (filters.status !== null || query.approval)) fail(400, 'inventory_check_invalid_filter')
  // "Waiting for approval" (ic_fix_stock): only for a viewer who is shown approvals, and only that value.
  const showsApprovals = options.approvals === true && getInventoryCheckAccess(actor).fields.stock
  // The same filter, with ic_fix_stock off, is the counts that wait for a person's approval (owner, 10 Dec 2026), shown to anyone who may approve.
  const mayReview = !showsApprovals && canApproveInventoryCountTasks(actor)
  const waiting = query.approval == null || query.approval === '' ? false : query.approval === 'pending' && (showsApprovals || mayReview) ? true : fail(400, 'inventory_check_invalid_filter')
  const organization = actor.organization_id
  // Filters run before LIMIT so the page total counts every matching session. started_at is a UTC instant; the day filter is the Cambodia business day.
  const params = { organization, branchId, ...filters, actorId: actor.id, limit: pageSize, offset: (page-1)*pageSize }
  const flags = showsApprovals ? { approvals: true } : mayReview ? { count_approval: true } : {}
  if (outsideView) {
    const several = branches !== null && branches.length > 1
    const [count, activeRows, doneRows] = await db.batch(outsideCountStatements(showsApprovals, several).map((sql) => ({ sql, params: { ...params, ...(several ? { branchIds: JSON.stringify(branches) } : {}), activeLimit: SESSION_LIST_MAX_PAGE_SIZE + 1 } })))
    actor = await currentInventoryCheckActor(db, principal)
    if (actor.organization_id !== organization) fail(403, 'inventory_check_authority_changed')
    const found = (activeRows.results || []) as SessionListRow[], shown = found.slice(0, SESSION_LIST_MAX_PAGE_SIZE)
    const listed = await sessionListItems(db, actor, organization, [...shown, ...(doneRows.results || []) as SessionListRow[]], showsApprovals, options.tasks)
    return { items: listed.slice(shown.length), page, pageSize, total: Number((count.results?.[0] as { total: number })?.total || 0), ...flags,
      view: 'outside' as const, active: listed.slice(0, shown.length), activeMore: found.length > SESSION_LIST_MAX_PAGE_SIZE, ...(several ? { branchIds: branches } : {}) }
  }
  const where = `organization_id IS @organization AND (@branchId IS NULL OR branch_id=@branchId) AND (@status IS NULL OR status=@status)
    AND json_extract(scope_json, '$.membership') IS NOT 'task' AND (@mine=0 OR created_by=@actorId) AND (@startDate IS NULL OR ${localDateExpr('started_at')}>=@startDate) AND (@endDate IS NULL OR ${localDateExpr('started_at')}<=@endDate)${waiting
      ? showsApprovals ? " AND EXISTS(SELECT 1 FROM inventory_check_approvals a WHERE a.session_id=inventory_check_sessions.id AND a.status='pending' AND a.organization_id IS @organization)"
        : " AND approval_state='waiting' AND NOT EXISTS(SELECT 1 FROM inventory_check_sessions o WHERE o.id=json_extract(inventory_check_sessions.scope_json,'$.task') AND o.organization_id IS @organization AND o.status='open')" : ''}`
  const [count, rows] = await db.batch([{ sql: `SELECT COUNT(*) AS total FROM inventory_check_sessions WHERE ${where}`, params },
    { sql: sessionRowsSql(`SELECT * FROM inventory_check_sessions WHERE ${where} ORDER BY updated_at DESC,id DESC LIMIT @limit OFFSET @offset`), params }])
  actor = await currentInventoryCheckActor(db, principal)
  if (actor.organization_id !== organization) fail(403, 'inventory_check_authority_changed')
  const items = await sessionListItems(db, actor, organization, (rows.results || []) as SessionListRow[], showsApprovals, options.tasks)
  // `approvals` tells the page this viewer is shown approvals, so it may offer the "Waiting for approval" filter.
  return { items, page, pageSize, total: Number((count.results?.[0] as { total: number })?.total || 0), ...flags }
}
/**
 * `view=outside`: the counts no task row stands for, for the Tasks page. Task and pickup rows are left out, and so is every count of an open task. Three statements, one batch:
 *   the number of finished ones; the ACTIVE ones (open, or waiting by the rule of ?approval=pending; waiting first); a page of the finished ones, those made for a closed task included (no task row leads to them).
 */
function outsideCountStatements(showsApprovals: boolean, severalBranches: boolean): string[] {
  const waiting = showsApprovals
    ? "EXISTS(SELECT 1 FROM inventory_check_approvals a WHERE a.session_id=s.id AND a.status='pending' AND a.organization_id IS @organization)"
    : "s.approval_state IS 'waiting'"
  const atBranch = severalBranches ? 's.branch_id IN (SELECT value FROM json_each(@branchIds))' : '(@branchId IS NULL OR s.branch_id=@branchId)'
  const outside = `s.organization_id IS @organization AND ${atBranch} AND COALESCE(json_extract(s.scope_json,'$.membership'),'') NOT IN ('${TASK_MEMBERSHIP}','${PICKUP_MEMBERSHIP}')
    AND (@mine=0 OR s.created_by=@actorId) AND (@startDate IS NULL OR ${localDateExpr('s.started_at')}>=@startDate) AND (@endDate IS NULL OR ${localDateExpr('s.started_at')}<=@endDate)
    AND NOT EXISTS(SELECT 1 FROM inventory_check_sessions o WHERE o.id=json_extract(s.scope_json,'$.task') AND o.organization_id IS @organization AND o.status='open')`
  // A handed back count (recountInventoryCheckCount) is closed with no closed_at: its task stands for it.
  const done = `${outside} AND s.closed_at IS NOT NULL AND s.status='closed' AND NOT (${waiting})`
  // With pending approvals as the waiting rule, both kinds of active row are found by an index, so this statement does not grow with the history.
  const active = showsApprovals
    ? `s.id IN (SELECT o.id FROM inventory_check_sessions o INDEXED BY inventory_check_sessions_open_task WHERE o.organization_id IS @organization AND o.status='open'
      UNION SELECT a.session_id FROM inventory_check_approvals a WHERE a.organization_id IS @organization AND a.status='pending') AND ${outside}`
    : `${outside} AND (s.status='open' OR ${waiting})`
  // The history is read in steps, newest first: as far as the page shown and one row more, which is all the pager asks (is there another page?). `total` stops there.
  const history = 'inventory_check_sessions s INDEXED BY inventory_check_sessions_recent'
  return [
    `SELECT COUNT(*) AS total FROM (SELECT 1 FROM ${history} WHERE ${done} LIMIT @offset+@limit+1)`,
    sessionRowsSql(`SELECT s.*,CASE WHEN ${waiting} THEN 0 ELSE 1 END AS outside_rank FROM inventory_check_sessions s WHERE ${active} ORDER BY outside_rank,s.updated_at DESC,s.id DESC LIMIT @activeLimit`,
      'page.outside_rank,page.updated_at DESC,page.id DESC'),
    sessionRowsSql(`SELECT s.* FROM ${history} WHERE ${done} ORDER BY s.updated_at DESC,s.id DESC LIMIT @limit OFFSET @offset`),
  ]
}
/** What a list row says, the same in every view: the session as this viewer may see it, its task, its count check and its approval. Reads are by the whole set of rows, never one per row. */
async function sessionListItems(db: D1Compat, actor: Actor, organization: number | null, rows: SessionListRow[], showsApprovals: boolean, tasks?: (branchId: number) => Promise<Map<string, InventoryCheckPickupTask>>): Promise<InventoryCheckSessionListItem[]> {
  const items: InventoryCheckSessionListItem[] = []
  for (const row of rows) {
    const session = await projectSession(db, actor, row, { total: Number(row.item_total), unstarted: Number(row.item_unstarted), done: Number(row.item_done), issue: Number(row.item_issue) })
    items.push({ ...session, branch_name: row.branch_name ?? null, ...(canSeeStaffIdentity(actor, row.created_by) ? { creator_name: row.creator_username ?? null } : {}) })
  }
  // A pickup stands for its task: it carries the task's title and progress (the done rule), read once per branch from the cached board.
  if (tasks) {
    const boards = new Map<number, Map<string, InventoryCheckPickupTask>>()
    for (const item of items) {
      const taskId = item.scope.membership === PICKUP_MEMBERSHIP && typeof item.scope.task === 'string' ? item.scope.task : null
      if (!taskId) continue
      if (!boards.has(item.branch_id)) boards.set(item.branch_id, await tasks(item.branch_id))
      const task = boards.get(item.branch_id)?.get(taskId)
      if (task) item.task = { ...task, task_no: null }
    }
  }
  // D3: every row that names a task carries { id, task_no, title } (a task that left the board too): one bounded read of the page's task ids (at most pageSize, passed as one JSON value).
  const named = new Set<string>()
  for (const item of items) if ([PICKUP_MEMBERSHIP, 'submission'].includes(String(item.scope.membership)) && typeof item.scope.task === 'string') named.add(item.scope.task)
  const openTasks = new Set<string>()
  if (named.size) {
    const found = new Map((await db.prepare(`SELECT id,task_no,title,status FROM inventory_check_sessions WHERE organization_id IS @organization AND id IN (SELECT value FROM json_each(@ids)) AND ${kindOf('inventory_check_sessions')}='${TASK_MEMBERSHIP}'`)
      .all<{ id: string; task_no: number | null; title: string; status: string }>({ organization, ids: JSON.stringify([...named]) })).map((row) => [row.id, row]))
    for (const item of items) {
      const named = typeof item.scope.task === 'string' ? found.get(item.scope.task) : undefined
      if (named) item.task = { ...item.task, id: named.id, task_no: named.task_no === null ? null : Number(named.task_no), title: named.title }
      if (named?.status === 'open') openTasks.add(named.id)
    }
  }
  // A submitted count's approval (owner, 10 Dec 2026): a count that belongs to an open task shows the task's state instead (task_open), so there is never a second waiting chip.
  let another: Promise<boolean> | undefined, approved: Promise<Set<string>> | undefined
  const waitingIds = rows.filter((row) => row.approval_state === 'waiting').map((row) => row.id)
  for (const [index, row] of rows.entries()) {
    const task = parse(row.scope_json).task
    const review = await countReview(actor, row, typeof task === 'string' && openTasks.has(task), () => another ??= anotherTaskApproverExists(db, actor),
      async () => (await (approved ??= countsUnderApprovedTask(db, actor.organization_id, waitingIds))).has(row.id))
    if (review) items[index].review = review
  }
  if (showsApprovals) {
    const byId = new Map((await approvalRows(db, actor, items.map(item => item.id))).map(row => [row.session_id, row]))
    for (const item of items) { const row = byId.get(item.id); if (row) item.approval = projectApproval(actor, row) }
  }
  // A count with a stock approval is approved there, so the count check is not offered on it. An approver who is shown no approvals learns only that.
  const offered = items.filter((item) => item.review?.can_approve)
  if (offered.length) {
    const held = showsApprovals ? new Set(offered.filter((item) => item.approval).map((item) => item.id)) : await withStockApproval(db, organization, offered.map((item) => item.id))
    for (const item of offered) if (held.has(item.id)) item.review = { ...item.review as InventoryCheckCountReview, can_approve: false }
  }
  return items
}
function pageNumber(value: unknown, fallback: number, max: number): number {
  if (value == null || value === '') return fallback
  const result = Number(value)
  return Number.isSafeInteger(result) && result >= 1 && result <= max ? result : fail(400, 'inventory_check_invalid_page')
}
async function receipt(db: D1Compat, actor: Actor, key: string, hash: string): Promise<EventRow | undefined> {
  const event = await db.prepare('SELECT * FROM inventory_check_events WHERE actor_id=@actor AND request_id=@key').get<EventRow>({ actor: actor.id, key })
  if (event && event.request_hash !== hash) fail(409, 'inventory_check_request_reused')
  return event
}
function receiptResponse(event: EventRow, replayed: boolean): InventoryCheckReceipt {
  const result = parse(event.result_json)
  return { requestId: event.request_id, eventId: event.id, action: event.action, sessionId: event.session_id,
    sessionRevision: Number(result.sessionRevision), ...(typeof result.itemRevision === 'number' ? { itemRevision: result.itemRevision } : {}), replayed }
}
export function eventStatement(actor: Actor, args: { sessionId: string; productId?: number; action: string; key: string; hash: string; before: unknown; after: unknown; result: Record<string, unknown>; now: string }): Statement {
  return { sql: `INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)
    VALUES(@sessionId,@productId,@actorId,@actorName,@action,@key,@hash,@before,@after,@result,@now)`, params: {
    sessionId: args.sessionId, productId: args.productId ?? null, actorId: actor.id, actorName: actorSnapshot(actor), action: args.action,
    key: args.key, hash: args.hash, before: JSON.stringify(args.before), after: JSON.stringify(args.after), result: JSON.stringify(args.result), now: args.now,
  } }
}
async function commit(db: D1Compat, principal: InventoryCheckPrincipal, actor: Actor, statements: Statement[], key: string, hash: string): Promise<{ event: EventRow; replayed: boolean; results?: D1Result[] }> {
  let results: D1Result[] | undefined
  try { results = await db.batchOnce([authorityGuard(actor), ...statements]) }
  catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    if (text.includes('inventory_check_authority_changed')) fail(403, 'inventory_check_authority_changed')
    if (text.includes('inventory_check_count_in_progress')) fail(409, 'inventory_check_count_in_progress')
    if (text.includes('inventory_check_stock_changed')) fail(409, 'inventory_check_stock_changed')
    if (text.includes('inventory_check_no_lot')) fail(409, 'inventory_check_no_lot')
    if (text.includes('inventory_check_task_limit')) {
      // A twin of this very request may have taken the last place a moment ago: that is a replay, not a refusal.
      let twin: EventRow | undefined
      try { twin = await receipt(db, actor, key, hash) } catch (inner) { if (inner instanceof InventoryCheckSessionError) throw inner }
      if (twin) return { event: twin, replayed: true }
      fail(409, 'inventory_check_task_limit')
    }
    if (text.includes('inventory_check_recount_nothing')) fail(409, 'inventory_check_recount_nothing')
    if (text.includes('inventory_check_recount_set')) fail(409, 'inventory_check_recount_set')
    if (text.includes('inventory_check_count_recount_set')) fail(409, 'inventory_check_count_recount_set')
    if (text.includes('inventory_check_recount_closed')) fail(409, 'inventory_check_recount_closed')
    if (text.includes('inventory_check_task_not_waiting')) {
      // Another approver, or a twin of this very request, got there first: a twin is a replay, anything else is a refusal.
      let twin: EventRow | undefined
      try { twin = await receipt(db, actor, key, hash) } catch (inner) { if (inner instanceof InventoryCheckSessionError) throw inner }
      if (twin) return { event: twin, replayed: true }
      fail(409, 'inventory_check_task_not_waiting')
    }
    if (text.includes('inventory_check_count_not_waiting')) {
      let twin: EventRow | undefined
      try { twin = await receipt(db, actor, key, hash) } catch (inner) { if (inner instanceof InventoryCheckSessionError) throw inner }
      if (twin) return { event: twin, replayed: true }
      fail(409, 'inventory_check_count_not_waiting')
    }
    if (text.includes('inventory_check_task_open')) fail(409, 'inventory_check_task_open')
    if (text.includes('inventory_check_task_products_only')) fail(400, 'inventory_check_task_products_only')
    if (text.includes('inventory_check_task_incomplete')) fail(409, 'inventory_check_task_incomplete')
    if (text.includes('inventory_check_task_counts_changed')) fail(409, 'inventory_check_task_counts_changed')
    if (text.includes('inventory_check_count_changed')) fail(409, 'inventory_check_count_changed')
    if (text.includes('inventory_check_task_waiting')) fail(409, 'inventory_check_task_waiting')
    if (text.includes('inventory_check_task_not_found')) fail(404, 'inventory_check_task_not_found')
    if (text.includes('inventory_check_task_closed')) fail(409, 'inventory_check_task_closed')
    if (text.includes('inventory_check_task_picked_up')) fail(409, 'inventory_check_task_picked_up')
    if (text.includes('inventory_check_total_only')) fail(409, 'inventory_check_total_only')
    if (text.includes('inventory_check_lots_incomplete')) fail(409, 'inventory_check_lots_incomplete')
    if (text.includes('inventory_check_conflict') || text.includes('inventory_check_baseline_changed')) {
      physicalSignature = undefined // a refused guard may mean the remembered signature is stale; the next attempt reads it again
      fail(409, text.includes('baseline_changed') ? 'inventory_check_baseline_changed' : 'inventory_check_conflict')
    }
    try {
      const fresh = await currentInventoryCheckActor(db, principal, true)
      const recovered = await receipt(db, fresh, key, hash)
      if (recovered) return { event: recovered, replayed: true }
    } catch { return fail(503, 'inventory_check_outcome_unknown') }
    fail(503, 'inventory_check_outcome_unknown')
  }
  const event = await receipt(db, actor, key, hash)
  return event ? { event, replayed: false, results } : fail(503, 'inventory_check_outcome_unknown')
}
async function committedSessionProjection(db: D1Compat, principal: InventoryCheckPrincipal, id: string, observation?: {productId:number;branchId:number}) {
  try {
    const sql = `WITH current_actor AS (${CURRENT_ACTOR_SQL}), post_write_snapshot AS (
      SELECT s.* FROM inventory_check_sessions s JOIN current_actor a ON s.organization_id IS a.organization_id
      WHERE s.id=@id AND (@branchId IS NULL OR s.branch_id=@branchId))
      SELECT json_object('id',a.id,'username',a.username,'name',a.name,'organization_id',a.organization_id,
        'role_id',a.role_id,'permissions',a.permissions,'is_active',a.is_active,'role_code',a.role_code,'role_permissions',a.role_permissions) AS actor_json,
        json_object('id',s.id,'organization_id',s.organization_id,'branch_id',s.branch_id,'created_by',s.created_by,
          'title',s.title,'status',s.status,'revision',s.revision,'scope_json',s.scope_json,'started_at',s.started_at,'updated_at',s.updated_at,'closed_at',s.closed_at) AS session_json,
        (SELECT json_object('total',COUNT(*),'unstarted',COALESCE(SUM(state='unstarted'),0),'done',COALESCE(SUM(state='done'),0),'issue',COALESCE(SUM(state='issue'),0))
          FROM inventory_check_items WHERE session_id=s.id) AS progress_json,
        CASE WHEN @productId IS NOT NULL THEN (SELECT json_object('session_id',i.session_id,'product_id',i.product_id,'branch_id',i.branch_id,
          'product_snapshot_json',i.product_snapshot_json,'baseline_quantity',i.baseline_quantity,'baseline_json',i.baseline_json,
          'state',i.state,'counted_quantity',i.counted_quantity,'reason',i.reason,'revision',i.revision,'updated_by',i.updated_by,'updated_at',i.updated_at,
          'current_product_available',CASE WHEN ${CURRENT_PRODUCT_CHECKABLE_SQL} THEN 1 ELSE 0 END,
          'current_product_name',CASE WHEN ${CURRENT_PRODUCT_CHECKABLE_SQL} THEN p.name END)
          FROM inventory_check_items i LEFT JOIN products p ON p.id=i.product_id WHERE i.session_id=s.id AND i.product_id=@productId AND i.branch_id=s.branch_id) END AS item_json
      FROM post_write_snapshot s JOIN current_actor a ON s.organization_id IS a.organization_id`
    const statement = {sql,params:{actorId:principal.id,tokenHash:principal.tokenHash,id,productId:observation?.productId ?? null,branchId:observation?.branchId ?? null}}
    let result: D1Result[] = [], current: InventoryCheckStockRow | undefined
    if (observation) {
      const stock = await readInventoryCheckStock({batch:async statements=>{
        const combined=await db.batch([...statements,statement])
        result=combined.slice(statements.length)
        return combined.slice(0,statements.length)
      }},{branchId:observation.branchId,productIds:[observation.productId]})
      current=stock.find(row=>row.product_id===observation.productId)
    } else result=await db.batch([statement])
    if (result.length!==1 || result[0].success!==true || result[0].results?.length!==1) return fail(503,'inventory_check_outcome_unknown')
    const row=result[0].results[0] as {actor_json:string;session_json:string;progress_json:string;item_json:string|null}
    const actor={...parse(row.actor_json),tokenHash:principal.tokenHash} as Actor
    if (!getInventoryCheckAccess(actor).canView) return fail(503,'inventory_check_outcome_unknown')
    const session=parse(row.session_json) as unknown as SessionRow
    const counts=parse(row.progress_json) as InventoryCheckSession['progress']
    const summary=await projectSession(db,actor,session,counts)
    if (!observation) return {item:summary}
    if (!row.item_json) return fail(503,'inventory_check_outcome_unknown')
    const item=parse(row.item_json) as unknown as ItemRow
    return {item:summary,observation:projectObservation(actor,item,session.created_by===actor.id,item.reason ? await readReasons(db) : [],current)}
  } catch { return fail(503,'inventory_check_outcome_unknown') }
}
// One sqlite_master pass for the stock tables and the epoch guards; the write guards compare it inside the transaction.
const PHYSICAL_SCHEMA_SQL = `SELECT json_object('epoch',(SELECT value FROM system_flags WHERE key='stock_schema_epoch'),
  'epoch_present',(SELECT COUNT(*) FROM system_flags WHERE key='stock_schema_epoch'),
  'objects',(SELECT json_group_array(json_array(type,name,sql)) FROM (SELECT type,name,sql FROM sqlite_master
    WHERE type='table' AND name IN ('branch_stock','branch_batch_stock','damaged_stock_lots') OR type='trigger' AND name LIKE 'stock_epoch_%_0243'
    ORDER BY type,name))) AS signature`
// The remembered signature was read with a full structure validation; a fresh one is read with a fresh validation too.
async function validatedStockSnapshot(db: D1Compat, branchId: number, productIds: number[]) {
  const known = physicalSignature
  if (!known) resetInventoryCheckStockSchemaMemo()
  let signature = known
  const rows = await readInventoryCheckStock({batch:async statements=>{
    const results=await db.batch(known ? statements : [...statements,{sql:PHYSICAL_SCHEMA_SQL}])
    if (!known) signature=(results[statements.length]?.results?.[0] as {signature?:string})?.signature
    return results.slice(0,statements.length)
  }},{branchId,productIds})
  if (!signature) return fail(503,'inventory_check_stock_schema_unavailable')
  physicalSignature = signature
  return {rows,signature}
}
const LOW_STOCK_ROWS_SQL = `SELECT key,value FROM settings WHERE key IN ('low_stock_alert_enabled','low_stock_threshold_mode','low_stock_threshold_default') ORDER BY key`
const LOW_STOCK_SIGNATURE_SQL = `SELECT json_group_array(json_object('key',key,'value',value)) FROM (${LOW_STOCK_ROWS_SQL})`
const CURRENT_PRODUCT_CHECKABLE_SQL = `p.id IS NOT NULL AND ${stockVisibleProductSql()} AND ${CHECKABLE_SQL}`
/** `simple` (ic_simple): the scope is the owner's closed query and its membership is the simplified cohort. Absent, the old validation and cohort apply unchanged. */
export async function createInventoryCheckSession(db: D1Compat, principal: InventoryCheckPrincipal, input: unknown, lowStock: LowStockConfig, options: { simple?: boolean; task?: TaskIssue } = {}) {
  if (options.task) return createTaskSession(db, principal, input, options.task)
  const body = object(input), actor = await currentInventoryCheckActor(db, principal, true); await schemaReady(db)
  const branchId = positive(body.branchId), key = requestId(body.requestId)
  const productValues = body.productIds
  if (!Array.isArray(productValues) || productValues.length < 1 || productValues.length > 500) return fail(400, 'inventory_check_product_ids_required')
  const productIds = productValues.map(positive).sort((a,b)=>a-b)
  if (new Set(productIds).size !== productIds.length) fail(400, 'inventory_check_invalid_id')
  const title = body.title === undefined ? '' : typeof body.title === 'string' ? body.title.trim() : fail(400, 'inventory_check_invalid_title')
  if (title.length > 120) fail(400, 'inventory_check_invalid_title')
  const rawScope = { ...object(body.scope || {}) }, marker = rawScope.membership
  delete rawScope.membership
  if (marker !== undefined && marker !== 'visible_page') fail(400,'inventory_check_invalid_scope')
  for (const key of options.simple ? ['state','reason','sessionId','summary'] : ['state','reason','sessionId']) {
    if (rawScope[key] !== undefined && rawScope[key] !== '') fail(400,'inventory_check_invalid_scope')
    delete rawScope[key]
  }
  const query = validateInventoryCheckQuery({...rawScope,branchId:String(branchId)},getInventoryCheckAccess(actor),options.simple === true)
  const normalizedScope:Record<string,unknown> = {...query,...(marker ? {membership:marker} : {})}
  const scope = Object.fromEntries(Object.keys(normalizedScope).sort().map(key=>[key,normalizedScope[key]]))
  const hash = await inventoryCheckDigest(JSON.stringify({ action: 'create', branchId, productIds, title, scope }))
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { ...(await committedSessionProjection(db, principal, existing.session_id)), receipt: receiptResponse(existing, true), created: false }
  const settings = await db.prepare(LOW_STOCK_ROWS_SQL).all<{key:string;value:string}>()
  const settingsSignature = JSON.stringify(settings.map(row=>({key:row.key,value:row.value})))
  lowStock = resolveLowStockConfig(Object.fromEntries(settings.map(row=>[row.key,row.value])))
  const membership = buildInventoryCheckProductMembershipQuery(query, productIds, getInventoryCheckAccess(actor), lowStock, options.simple ? { organizationId: actor.organization_id ?? null } : undefined)
  const eligible = await db.prepare(membership.rowsSql).all<{ id: number }>(membership.params)
  if (eligible.length !== productIds.length) fail(400, 'inventory_check_product_not_eligible')
  const snapshot = await validatedStockSnapshot(db, branchId, productIds)
  const baselines = snapshot.rows
  if (baselines.length !== productIds.length) fail(409, 'inventory_check_baseline_changed')
  const products = await db.prepare('SELECT id,name,image_path,unit,parent_id,is_group FROM products WHERE id IN (SELECT value FROM json_each(@ids)) ORDER BY id').all<Record<string, unknown>>({ ids: JSON.stringify(productIds) })
  const byId = new Map(baselines.map(row => [row.product_id, row]))
  const members = products.map(product => ({ product_id: product.id, product, baseline: byId.get(Number(product.id)) }))
  const now = new Date().toISOString(), id = crypto.randomUUID()
  const params = { id, organization: actor.organization_id, branchId, actorId: actor.id, title, scopeJson: JSON.stringify(scope), now,
    ids: JSON.stringify(productIds), members: JSON.stringify(members), baseline: JSON.stringify(baselines), count: productIds.length, signature: snapshot.signature }
  const stock = buildInventoryCheckStockQuery({ branchId, productIds })
  const comparisons = [...STOCK_COLUMNS, 'consistent'].map(column => `a.${column} IS json_extract(e.value,'$.${column}')`).join(' AND ')
  const statements: Statement[] = [
    guard(`EXISTS(SELECT 1 FROM branches WHERE id=@branchId AND is_active=1)
      AND (${PHYSICAL_SCHEMA_SQL}) IS @signature AND (${LOW_STOCK_SIGNATURE_SQL}) IS @settingsSignature`, 'inventory_check_baseline_changed', { ...params, settingsSignature }),
    guard(`(SELECT COUNT(*) FROM (${membership.rowsSql}))=@count`, 'inventory_check_baseline_changed', { ...membership.params, count: productIds.length }),
    { sql: `WITH actual AS (${stock.rowsSql}) SELECT CASE WHEN (SELECT COUNT(*) FROM actual)=@count AND NOT EXISTS(
      SELECT 1 FROM json_each(@baseline) e LEFT JOIN actual a ON a.product_id=json_extract(e.value,'$.product_id')
      WHERE a.product_id IS NULL OR NOT(${comparisons})) THEN 1 ELSE json_extract('[]','$[inventory_check_baseline_changed]') END`,
      params: { ...stock.params, baseline: params.baseline, count: productIds.length } },
    guard(`NOT EXISTS(SELECT 1 FROM json_each(@members) e LEFT JOIN products p ON p.id=json_extract(e.value,'$.product_id')
      WHERE p.id IS NULL OR p.name IS NOT json_extract(e.value,'$.product.name') OR p.image_path IS NOT json_extract(e.value,'$.product.image_path')
      OR p.unit IS NOT json_extract(e.value,'$.product.unit') OR p.parent_id IS NOT json_extract(e.value,'$.product.parent_id')
      OR p.is_group IS NOT json_extract(e.value,'$.product.is_group') OR NOT ${CHECKABLE_SQL})`, 'inventory_check_baseline_changed', params),
    { sql: `INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at)
      VALUES(@id,@organization,@branchId,@actorId,@title,'open',0,@scopeJson,@now,@now)`, params },
    { sql: `INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json)
      SELECT @id,json_extract(value,'$.product_id'),@branchId,json_extract(value,'$.product'),json_extract(value,'$.baseline.quantity'),json_extract(value,'$.baseline') FROM json_each(@members)`, params },
    eventStatement(actor, { sessionId: id, action: 'create', key, hash, before: null, after: { status: 'open', revision: 0, members: productIds.length }, result: { sessionRevision: 0 }, now }),
  ]
  const saved = await commit(db, principal, actor, statements, key, hash)
  return { ...(await committedSessionProjection(db, principal, saved.event.session_id)), receipt: receiptResponse(saved.event, saved.replayed), created: !saved.replayed }
}
/**
 * Is this key of an approval's plan, or of the dates it has already landed, one of the product's? The engine keys a product's line "<product id>", and a product with several differing received dates
 * "<product id>:<batch id>" for each date, so the key is the id itself or the id and a colon.
 */
export const keyOfProductSql = (key: string, productId: string): string => `(${key}=CAST(${productId} AS TEXT) OR substr(${key},1,length(CAST(${productId} AS TEXT))+1)=CAST(${productId} AS TEXT)||':')`
/**
 * The waiting lines of the submitted products at one branch that are being applied now and cannot be replaced: one of their stock figures is planned (plan_json, under any key form of the product), or one of
 * their received dates has already landed and is not yet folded into the product's line (applied_json.units: the product is half applied). A product with a landed date is held even when the plan is empty (a
 * takeover clears the plan before the new claimer plans again), so no recount can replace a line the approval has written part of.
 */
const BEING_APPLIED_SQL = `FROM inventory_check_approvals a JOIN inventory_check_items i ON i.session_id=a.session_id
  WHERE a.organization_id IS @organization AND a.branch_id=@branchId AND i.product_id IN (SELECT value FROM json_each(@submitted)) AND ${WAITING_LINE_SQL}
    AND (EXISTS(SELECT 1 FROM json_each(a.plan_json) k WHERE ${keyOfProductSql('k.key', 'i.product_id')})
      OR EXISTS(SELECT 1 FROM json_each(a.applied_json,'$.units') k WHERE ${keyOfProductSql('k.key', 'i.product_id')}))`
/**
 * Queue-first: one waiting item per product, holding the newest count. A count of a product whose earlier count still waits at this branch closes that older line as
 * superseded in the same atomic commit that records the new one; the new count then queues itself if it differs from stock, or is Done if it equals it. An approval left
 * with nothing to apply and nothing applied is rejected there too. A line that is being applied right now (its stock figures are planned) is never replaced: the whole
 * submission is refused, whatever the figures say, so a refusal tells nobody what the stock holds; the guard sits ahead of the replacement in the same batch, so the two never race.
 * Five statements however many approvals are touched, and the same five for every submission (a commit that raced another still replaces what that one queued).
 */
/**
 * The audit events of the older lines a submission replaced. Only approvals this very commit touched can hold the new session, and they are few: the ones still waiting (the queue) and the ones this
 * commit just rejected (their decision time is this commit's). Neither reads the organization's history, however long: the first by the pending index, the second by the progress index.
 */
export const SUPERSEDE_EVENTS_SQL = `INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)
  SELECT a.session_id,CAST(j.key AS INTEGER),@actorId,@actorName,'observe',@key||'-superseded-'||a.session_id||'-'||j.key,@hash,
    json_object('approval','pending'),json_object('approval',a.status,'superseded_by',@id),json_object('sessionRevision',s.revision),@now
  FROM (SELECT session_id,status,superseded_json FROM inventory_check_approvals INDEXED BY inventory_check_approvals_pending WHERE organization_id IS @organization AND status='pending' AND branch_id=@branchId
    UNION ALL
    SELECT session_id,status,superseded_json FROM inventory_check_approvals WHERE branch_id=@branchId AND COALESCE(decided_at,applying_at)=@now AND status='rejected' AND organization_id IS @organization) a
    JOIN inventory_check_sessions s ON s.id=a.session_id, json_each(a.superseded_json) j
  WHERE j.value=@id`
function supersedeStatements(params: Record<string, unknown>): Statement[] {
  const A = 'inventory_check_approvals'
  /** A field of the decision of the approver who rejected a line last (NULL when no line was rejected by a person). */
  const REJECTER = (field: string): string => `(SELECT json_extract(d.value,'$.${field}') FROM json_each(${A}.line_decisions_json) d WHERE json_extract(d.value,'$.decision')='reject' ORDER BY json_extract(d.value,'$.at') DESC, d.key DESC LIMIT 1)`
  const waitingOfApproval = `FROM inventory_check_items i WHERE i.session_id=${A}.session_id AND i.product_id IN (SELECT value FROM json_each(@submitted)) AND ${waitingLineSql(A, 'i')}`
  return [
    guard(`NOT EXISTS(SELECT 1 ${BEING_APPLIED_SQL})`, 'inventory_check_count_in_progress', params),
    { sql: `UPDATE ${A} SET superseded_json=json_patch(superseded_json,(SELECT json_group_object(CAST(i.product_id AS TEXT),@id) ${waitingOfApproval}))
      WHERE organization_id IS @organization AND branch_id=@branchId AND status='pending' AND EXISTS(SELECT 1 ${waitingOfApproval})`, params },
    // An approval with no line left open ends here. When a PERSON rejected a line, the end is that person's (the approver who rejected last: the lines they did not reject were replaced, so nothing is
    // left to apply), never "replaced"; with no rejected line it is the system's, with its note.
    { sql: `UPDATE ${A} SET status='rejected',decided_by=${REJECTER('by')},decided_by_name=CASE WHEN ${REJECTER('by')} IS NULL THEN NULL ELSE ${REJECTER('by_name')} END,decided_at=@now,
        decision_note=CASE WHEN ${REJECTER('by')} IS NULL THEN @replacedNote ELSE NULL END,decision_request_id=@key
      WHERE organization_id IS @organization AND branch_id=@branchId AND status='pending' AND applying_request_id IS NULL AND applied_json='{}'
        AND EXISTS(SELECT 1 FROM json_each(superseded_json) WHERE value=@id)
        AND CASE WHEN ${A}.line_set_json IS NULL
          THEN NOT EXISTS(SELECT 1 FROM inventory_check_items i WHERE i.session_id=${A}.session_id AND ${countDiffersSql('i', '0.000000001')}
            AND json_extract(${A}.superseded_json,'$."'||i.product_id||'"') IS NULL
            AND json_extract(${A}.line_decisions_json,'$."'||i.product_id||'".decision') IS NOT 'reject')
          ELSE NOT EXISTS(SELECT 1 FROM json_each(${A}.line_set_json) j WHERE json_extract(${A}.superseded_json,'$."'||j.key||'"') IS NULL
            AND json_extract(${A}.line_decisions_json,'$."'||j.key||'".decision') IS NOT 'reject') END
      RETURNING session_id,decided_by,decided_by_name,line_decisions_json`, params: { ...params, replacedNote: REPLACED_NOTE } },
    { sql: SUPERSEDE_EVENTS_SQL, params },
    // A count whose approval this commit just ended waits no longer: the count check never decides a count that has an approval.
    { sql: `UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL,revision=revision+1,updated_at=@now WHERE approval_state='waiting'
      AND id IN (SELECT session_id FROM ${A} WHERE branch_id=@branchId AND COALESCE(decided_at,applying_at)=@now AND status='rejected' AND organization_id IS @organization)`, params },
  ]
}
/** The sentence recorded by itself before a differing count needed a typed reason (24 Dec 2026): old rows still carry it, it is no reason, and the page shows its own translation in its place. */
export const DEFAULT_COUNT_NOTE = 'Count differs from stock'
/** What a submission told about the approvals it ended: the ones the system ended (every line replaced, no person involved) and the ones a PERSON's rejected lines ended (decided by that approver). */
export type ReplacedApprovals = { sessionIds: string[]; byPerson?: Array<{ sessionId: string; by: string; rejectedLines: number }> }
async function announceReplaced(announce: ((replaced: ReplacedApprovals) => Promise<void>) | undefined, rows: unknown[] | undefined): Promise<void> {
  const ended = (rows ?? []) as Array<{ session_id: string; decided_by: number | null; decided_by_name: string | null; line_decisions_json: string | null }>
  if (!ended.length) return
  const byPerson = ended.filter(row => row.decided_by != null).map(row => ({ sessionId: String(row.session_id), by: row.decided_by_name ?? '', rejectedLines: Object.values(lineDecisions(row.line_decisions_json)).filter(entry => entry.decision === 'reject').length }))
  try { await announce?.({ sessionIds: ended.filter(row => row.decided_by == null).map(row => String(row.session_id)), ...(byPerson.length ? { byPerson } : {}) }) } catch { /* announced best-effort */ }
}
/** The decision note of an approval every line of which a newer count replaced: no person decided it (decided_by is NULL), and this says why. The page and the alert show their own words. */
export const REPLACED_NOTE = 'Replaced by a newer count'
const COUNT_EPSILON = 0.000000001
/** What a counter says of a count that differs: the saved reason of a count below stock, and the received date extra units belong to (absent: not sure). */
type LineCause = { stockReason?: string; foundBatchId?: number }
const CAUSE_KEYS = ['found_batch_id']
/** Only what was sent becomes a key, so a request without them hashes as it did before. */
function lineCause(line: Record<string, unknown>): LineCause {
  const stockReason = line.stock_reason == null ? undefined : typeof line.stock_reason === 'string' && line.stock_reason.length <= 500 ? line.stock_reason.trim() || undefined : fail(400, 'inventory_check_invalid_request')
  const foundBatchId = line.found_batch_id == null ? undefined : positive(line.found_batch_id)
  return { ...(stockReason ? { stockReason } : {}), ...(foundBatchId ? { foundBatchId } : {}) }
}
/** What the item row keeps of it: the date unless it is known not to be one total above stock. The reason goes into the row's reason text. */
const keptCause = (cause: LineCause, mayBeHigherTotal: boolean): { found_batch_id?: number } => mayBeHigherTotal && cause.foundBatchId ? { found_batch_id: cause.foundBatchId } : {}
/**
 * A count below the stock its counter sees asks a saved reason and a Note, by the one rule (lib/stockKindRule.ts); more, or no difference, asks
 * nothing. Answers the text each line stores ("Expired: note"), in the order given. A line the person saw as a match is a stale screen.
 */
async function countReasons(db: D1Compat, actor: Actor, lines: ReadonlyArray<{ productId: number; before: number | null; counted: number; seen: number | null; note: string | null; stockReason?: string }>): Promise<Array<string | null>> {
  const below = (line: typeof lines[number]): boolean => line.before !== null && line.counted < line.before - COUNT_EPSILON
  const reasons = lines.some(below) ? await readReasons(db) : []
  const refused: Array<{ productId: number; code: string; stale: boolean }> = []
  const texts = lines.map(line => {
    if (!below(line)) return line.note
    const rule = checkStockCorrection(actor, { before: line.before as number, after: line.counted, stock_reason: line.stockReason, reason: line.note ?? '' }, reasons)
    if (rule.ok) return rule.text.slice(0, 500)
    refused.push({ productId: line.productId, code: rule.body.code, stale: line.seen !== null && Math.abs(line.seen - line.counted) <= COUNT_EPSILON })
    return line.note
  })
  const stale = refused.filter(item => item.stale).map(item => item.productId)
  if (stale.length) fail(409, 'inventory_check_stock_changed', { productIds: stale })
  const asked = (code: string): number[] => refused.filter(item => item.code === code).map(item => item.productId)
  if (asked('stock_reason_required').length) fail(400, 'stock_reason_required', { productIds: asked('stock_reason_required') })
  // The rule's other refusal of a lowered figure is the note; a note is held under the reason's own limit, so it cannot be too long here.
  if (refused.length) fail(400, 'stock_note_required', { productIds: refused.map(item => item.productId) })
  return texts
}
/** The columns are written only when a line has something to keep in them. */
const causeColumns = (members: ReadonlyArray<{ found_batch_id?: number }>, value: (name: string) => string): { names: string; values: string } =>
  members.some(member => member.found_batch_id) ? { names: `,${CAUSE_KEYS.join(',')}`, values: `,${CAUSE_KEYS.map(value).join(',')}` } : { names: '', values: '' }
/** A named received date is one of that product's, in use. */
const foundDateGuard = (members: ReadonlyArray<{ found_batch_id?: number }>, params: Record<string, unknown>): Statement[] => members.some(member => member.found_batch_id)
  ? [guard(`NOT EXISTS(SELECT 1 FROM json_each(@members) e WHERE json_extract(e.value,'$.found_batch_id') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM product_batches pb
      WHERE pb.id=json_extract(e.value,'$.found_batch_id') AND pb.variant_product_id=json_extract(e.value,'$.product_id') AND pb.is_active=1))`, 'inventory_check_baseline_changed', params)]
  : []
const SUBMISSION_LINE_KEYS = new Set(['productId', 'countedQuantity', 'seenQuantity', 'checked', 'note', 'stock_reason', ...CAUSE_KEYS])
/** The task a submission counts (count tasks): its id, or null. Naming one needs the action inventory_checks:tasks (and the count grant every submission needs). */
function submissionTask(body: Record<string, unknown>, actor: Actor): string | null {
  if (body.taskId === undefined || body.taskId === null) return null
  if (typeof body.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.taskId)) return fail(400, 'inventory_check_invalid_request')
  if (!canWorkInventoryCountTasks(actor)) return fail(403, 'inventory_check_tasks_required')
  return body.taskId
}
/**
 * Appended to the batch of EVERY writer that creates a count (the two submissions, an observation, a Set that closes a difference): the auto-close of lib/inventoryCheckTasks.ts, which closes every open task
 * of this organization and branch whose last product this write counted. A submission that names a task adds a guard first (the task must exist at this branch: a closed one is fine, the counts are real, and a
 * task closed by an admin while someone counts it must not lose them) and closes that task too when it completes it. `src` is the session the counts are in; `closed` is the statement whose answer lists the closed ids.
 */
function autoClosePart(actor: Actor, args: { src: string; task?: string | null; members?: string; branchId: number; key: string; hash: string; now: string }): { statements: Statement[]; closed: Statement } {
  const params = autoCloseParams({ src: args.src, task: args.task ?? null, organization: actor.organization_id, branchId: args.branchId, actorId: actor.id, actorName: actorSnapshot(actor), key: args.key, hash: args.hash, now: args.now })
  const auto = autoCloseTaskStatements(), statements: Statement[] = auto.statements.map(({ sql }) => ({ sql, params }))
  // A submission that names a task counts that task's products only (`members`: the JSON of the submission's products); one guard answers both refusals, so it is no statement more.
  const exists = args.task ? [{ sql: `SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@task AND organization_id IS @org AND branch_id=@branchId AND ${kindOf('inventory_check_sessions')}='${TASK_MEMBERSHIP}')
      THEN json_extract('[]','$[inventory_check_task_not_found]')
      WHEN EXISTS(SELECT 1 FROM json_each(@members) m WHERE NOT EXISTS(SELECT 1 FROM inventory_check_items ti WHERE ti.session_id=@task AND ti.product_id=json_extract(m.value,'$.product_id')))
      THEN json_extract('[]','$[inventory_check_task_products_only]') ELSE (SELECT CASE WHEN status='open' THEN 1 ELSE 2 END FROM inventory_check_sessions WHERE id=@task) END`, params: { ...params, members: args.members ?? '[]' } } as Statement] : []
  return { statements: [...exists, ...statements], closed: statements[auto.closedAt] }
}
/** A submission that names a task which was already closed when the batch ran is an ordinary count (the task's approval does not cover it): read from the guard's own answer, no statement more. */
function namedTaskWasClosed(saved: { replayed: boolean; results?: D1Result[] }, statements: Statement[], part: { statements: Statement[] }, task: string | null | undefined): boolean {
  if (!task || saved.replayed || !part.statements.length) return false
  const row = saved.results?.[statements.indexOf(part.statements[0]) + 1]?.results?.[0]
  return !!row && Object.values(row as Record<string, unknown>)[0] === 2
}
/** The ids of the tasks a committed write closed (none for a replay: the write is not made again). */
function closedBy(saved: { replayed: boolean; results?: D1Result[] }, statements: Statement[], part: { closed: Statement } | null): string[] {
  const at = part ? statements.indexOf(part.closed) : -1
  return at >= 0 && !saved.replayed ? closedTaskIds(saved.results?.[at + 1]) : []
}
/**
 * Appended LAST to the batch of the resume of a count session (owner, 19 Nov: a task's state always follows the counts in effect): the resume takes the session's counts back (its own UPDATE runs first, so the done rule
 * no longer sees them), and every task the auto-close closed that rested on them reopens in this same batch (lib/inventoryCheckTasks.ts reopenTaskStatements). Never refused, no cap.
 */
function reopenPart(actor: Actor, args: { src: string; branchId: number; key: string; hash: string; now: string }): { statements: Statement[]; closed: Statement; waiting: Statement } {
  const params = reopenParams({ src: args.src, undo: false, cause: 'resumed', organization: actor.organization_id, branchId: args.branchId, actorId: actor.id, actorName: actorSnapshot(actor), key: args.key, hash: args.hash, now: args.now })
  const part = reopenTaskStatements(), statements: Statement[] = part.statements.map(({ sql }) => ({ sql, params }))
  return { statements, closed: statements[part.reopenedAt], waiting: statements[part.waitingReopenedAt] }
}
/** The ids of the tasks a committed resume reopened (none for a replay: the write is not made again). */
function reopenedBy(saved: { replayed: boolean; results?: D1Result[] }, statements: Statement[], part: { closed: Statement; waiting: Statement } | null): string[] {
  if (!part || saved.replayed) return []
  return [part.closed, part.waiting].flatMap((statement) => { const at = statements.indexOf(statement); return at >= 0 ? reopenedTaskIds(saved.results?.[at + 1]) : [] })
}

/**
 * A submission's approval also keeps the newest stock movement there was when it was counted (read in the batch that records the count), beside the seen figures and not
 * among them (approvalBaselines keeps numbers only). The approval tells what moved since the count by movement id: a movement's time can be typed, or stamped at midnight.
 */
const withMovementMarkSql = (baselines: string): string => `json_set(${baselines},'$.since',json_object('movement',(SELECT COALESCE(MAX(id),0) FROM inventory_movements)))`
/** The mark above, or null for a count submitted before it was kept. */
export function movementMarkOf(baselinesJson: string | undefined): number | null {
  try {
    const mark = (JSON.parse(baselinesJson ?? '{}') as { since?: { movement?: unknown } } | null)?.since?.movement
    return typeof mark === 'number' && Number.isSafeInteger(mark) && mark >= 0 ? mark : null
  } catch { return null }
}

type SubmissionLine = { productId: number; counted: number; seen: number | null; checked: boolean; note: string | null } & LineCause
export function submissionQuantity(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000_000 ? value : fail(400, 'inventory_check_invalid_quantity')
}
function submissionLine(value: unknown): SubmissionLine {
  const line = object(value)
  if (Object.keys(line).some(key => !SUBMISSION_LINE_KEYS.has(key))) fail(400, 'inventory_check_invalid_request')
  if (line.checked !== undefined && typeof line.checked !== 'boolean') fail(400, 'inventory_check_invalid_request')
  const note = line.note == null ? null : typeof line.note === 'string' ? line.note.trim() || null : fail(400, 'inventory_check_invalid_note')
  if (note !== null && note.length > 500) fail(400, 'inventory_check_invalid_note')
  return { productId: positive(line.productId), counted: submissionQuantity(line.countedQuantity), seen: line.seenQuantity == null ? null : submissionQuantity(line.seenQuantity), checked: line.checked === true, note, ...lineCause(line) }
}
/**
 * The owner's way to count (ic_simple): products picked on the list, a count typed in each row, one Submit. The whole submission is recorded
 * at once as a closed count session: a matching count is Done, a differing one an Issue with its note. Stock is never written here.
 * A viewer without the stock field cannot compare, so every line of theirs is recorded Done (as marking Done has always been for them).
 * `approvals` (ic_fix_stock): a submission with at least one count that differs from stock also creates ONE pending approval in the same atomic commit.
 */
export async function createInventoryCheckSubmission(db: D1Compat, principal: InventoryCheckPrincipal, input: unknown, lowStock: LowStockConfig,
  options: { approvals?: boolean; onApprovalCreated?: (created: { sessionId: string }) => Promise<void>; onApprovalsReplaced?: (replaced: ReplacedApprovals) => Promise<void> } = {}) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal, true); await schemaReady(db)
  if (options.approvals) await approvalsReady(db)
  const access = getInventoryCheckAccess(actor)
  const branchId = positive(body.branchId), key = requestId(body.requestId)
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 500) return fail(400, 'inventory_check_product_ids_required')
  const lines = body.lines.map(submissionLine).sort((a, b) => a.productId - b.productId)
  const productIds = lines.map(line => line.productId)
  if (new Set(productIds).size !== productIds.length) fail(400, 'inventory_check_invalid_id')
  const title = body.title === undefined ? '' : typeof body.title === 'string' ? body.title.trim() : fail(400, 'inventory_check_invalid_title')
  if (title.length > 120) fail(400, 'inventory_check_invalid_title')
  if (!access.fields.stock && lines.some(line => line.checked)) fail(400, 'inventory_check_invalid_request')
  const task = submissionTask(body, actor)
  const hash = await inventoryCheckDigest(JSON.stringify({ action: 'submit', branchId, title, lines, ...(task ? { task } : {}) }))
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { ...(await committedSessionProjection(db, principal, existing.session_id)), ...(await sessionApproval(db, actor, existing.session_id, options)), receipt: receiptResponse(existing, true), created: false }
  const settings = await db.prepare(LOW_STOCK_ROWS_SQL).all<{key:string;value:string}>()
  const settingsSignature = JSON.stringify(settings.map(row=>({key:row.key,value:row.value})))
  lowStock = resolveLowStockConfig(Object.fromEntries(settings.map(row=>[row.key,row.value])))
  const membership = buildInventoryCheckProductMembershipQuery({ branchId: String(branchId) }, productIds, access, lowStock, { organizationId: actor.organization_id ?? null })
  const eligible = await db.prepare(membership.rowsSql).all<{ id: number }>(membership.params)
  if (eligible.length !== productIds.length) fail(400, 'inventory_check_product_not_eligible')
  const snapshot = await validatedStockSnapshot(db, branchId, productIds)
  const baselines = snapshot.rows
  if (baselines.length !== productIds.length) fail(409, 'inventory_check_baseline_changed')
  const byId = new Map(baselines.map(row => [row.product_id, row]))
  const products = await db.prepare('SELECT id,name,image_path,unit,parent_id,is_group FROM products WHERE id IN (SELECT value FROM json_each(@ids)) ORDER BY id').all<Record<string, unknown>>({ ids: JSON.stringify(productIds) })
  const productById = new Map(products.map(product => [Number(product.id), product]))
  // "Marked checked" means the count the person saw equalled stock. If stock moved since, the mark is stale and the whole submission is refused, never recorded as a difference.
  const resolved = lines.map(line => {
    const baseline = byId.get(line.productId), quantity = baseline?.quantity ?? null
    const matched = access.fields.stock && quantity !== null && Math.abs(quantity - line.counted) <= COUNT_EPSILON
    const state: 'done' | 'issue' = !access.fields.stock || matched ? 'done' : 'issue'
    // Without the stock field nobody is asked (that would tell them it differs). Their line is Done, and a Done line holds no reason (CHECK, migration 0259).
    return { line, baseline, matched, state, reason: state === 'issue' ? line.note : null }
  })
  // The figure the counter saw is checked against the stock of now by the server, never trusted: a count that differs is measured from that stock, so a screen that is
  // out of date (or a made-up figure) is a recount. Only a viewer who sees stock has a screen to be out of date; for everyone else the figure means nothing and is ignored.
  const staleScreen = (item: typeof resolved[number]): boolean => options.approvals === true && access.fields.stock && item.line.seen !== null && item.baseline?.quantity != null
    && !item.matched && Math.abs(item.baseline.quantity - item.line.seen) > COUNT_EPSILON
  const stale = resolved.filter(item => (item.line.checked && !item.matched) || staleScreen(item)).map(item => item.line.productId)
  if (stale.length) fail(409, 'inventory_check_stock_changed', { productIds: stale })
  // Judged against the stock of now. A line the person saw as a match is a stale screen, not a missing reason.
  const unexplained = resolved.filter(item => item.state === 'issue' && !item.reason)
  const movedSince = unexplained.filter(item => item.line.seen !== null && Math.abs(item.line.seen - item.line.counted) <= COUNT_EPSILON)
  if (movedSince.length) fail(409, 'inventory_check_stock_changed', { productIds: movedSince.map(item => item.line.productId) })
  // A count below stock is asked for a saved reason too, by countReasons. A counter who cannot see stock is not asked: that would tell them it differs.
  const before = (item: typeof resolved[number]): number | null => access.fields.stock ? item.baseline?.quantity ?? null : null
  const missing = unexplained.filter(item => !(before(item) !== null && item.line.counted < (before(item) as number) - COUNT_EPSILON))
  if (missing.length) fail(400, 'inventory_check_reason_required', { productIds: missing.map(item => item.line.productId) })
  const texts = await countReasons(db, actor, resolved.map(item => ({ productId: item.line.productId, before: before(item), counted: item.line.counted, seen: item.line.seen, note: item.line.note, stockReason: item.line.stockReason })))
  resolved.forEach((item, index) => { if (item.state === 'issue') item.reason = texts[index] })
  const now = new Date().toISOString(), id = crypto.randomUUID()
  const members = await Promise.all(resolved.map(async item => ({ product_id: item.line.productId, product: productById.get(item.line.productId), baseline: item.baseline,
    state: item.state, counted: item.line.counted, reason: item.reason, ...keptCause(item.line, item.baseline?.quantity != null && item.line.counted > item.baseline.quantity + COUNT_EPSILON),
    event_request_id: `${key}-${item.line.productId}`, event_hash: await inventoryCheckDigest(JSON.stringify({ action: 'submit-line', hash, productId: item.line.productId })) })))
  if (members.some(member => !member.product || !member.baseline)) fail(409, 'inventory_check_baseline_changed')
  // A count differs when stock was readable and not equal to it; this is judged here for every viewer, so a count typed without seeing stock is still reviewed.
  const differingItems = options.approvals ? resolved.filter(item => item.baseline?.quantity != null && Math.abs(item.baseline.quantity - item.line.counted) > COUNT_EPSILON) : []
  const differing = differingItems.length
  // The approval's lines, recorded with it (migration 0316): the products counted different from stock, the one set every reader of "waits for approval" reads.
  const lineSet = JSON.stringify(Object.fromEntries(differingItems.map(item => [String(item.line.productId), 1])))
  const scope = { membership: 'submission', ...(task ? { task } : {}) }
  // The figure a count is later measured against is the stock at submit. For a viewer who sees stock it equals what the counter saw (checked above); for anyone else it is the only trustworthy figure.
  const seenJson = JSON.stringify(Object.fromEntries(resolved.map(item => [String(item.line.productId), item.baseline?.quantity ?? null]).filter(([, seen]) => seen !== null)))
  const params = { id, organization: actor.organization_id, branchId, actorId: actor.id, actorName: actorSnapshot(actor), title, scopeJson: JSON.stringify(scope), now,
    members: JSON.stringify(members), baseline: JSON.stringify(baselines), count: productIds.length, signature: snapshot.signature }
  const stock = buildInventoryCheckStockQuery({ branchId, productIds })
  const comparisons = [...STOCK_COLUMNS, 'consistent'].map(column => `a.${column} IS json_extract(e.value,'$.${column}')`).join(' AND ')
  const supersede = options.approvals ? supersedeStatements({ ...params, submitted: JSON.stringify(productIds), key, hash }) : []
  const kept = causeColumns(members, name => `json_extract(value,'$.${name}')`)
  const statements: Statement[] = [
    guard(`EXISTS(SELECT 1 FROM branches WHERE id=@branchId AND is_active=1)
      AND (${PHYSICAL_SCHEMA_SQL}) IS @signature AND (${LOW_STOCK_SIGNATURE_SQL}) IS @settingsSignature`, 'inventory_check_baseline_changed', { ...params, settingsSignature }),
    ...foundDateGuard(members, params),
    guard(`(SELECT COUNT(*) FROM (${membership.rowsSql}))=@count`, 'inventory_check_baseline_changed', { ...membership.params, count: productIds.length }),
    { sql: `WITH actual AS (${stock.rowsSql}) SELECT CASE WHEN (SELECT COUNT(*) FROM actual)=@count AND NOT EXISTS(
      SELECT 1 FROM json_each(@baseline) e LEFT JOIN actual a ON a.product_id=json_extract(e.value,'$.product_id')
      WHERE a.product_id IS NULL OR NOT(${comparisons})) THEN 1 ELSE json_extract('[]','$[inventory_check_baseline_changed]') END`,
      params: { ...stock.params, baseline: params.baseline, count: productIds.length } },
    guard(`NOT EXISTS(SELECT 1 FROM json_each(@members) e LEFT JOIN products p ON p.id=json_extract(e.value,'$.product_id')
      WHERE p.id IS NULL OR p.name IS NOT json_extract(e.value,'$.product.name') OR p.image_path IS NOT json_extract(e.value,'$.product.image_path')
      OR p.unit IS NOT json_extract(e.value,'$.product.unit') OR p.parent_id IS NOT json_extract(e.value,'$.product.parent_id')
      OR p.is_group IS NOT json_extract(e.value,'$.product.is_group') OR NOT ${CHECKABLE_SQL})`, 'inventory_check_baseline_changed', params),
    ...supersede,
    { sql: `INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at,approval_state,waiting_at)
      VALUES(@id,@organization,@branchId,@actorId,@title,'closed',0,@scopeJson,@now,@now,@now,'waiting',@now)`, params },
    { sql: `INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,revision,updated_by,updated_at${kept.names})
      SELECT @id,json_extract(value,'$.product_id'),@branchId,json_extract(value,'$.product'),json_extract(value,'$.baseline.quantity'),json_extract(value,'$.baseline'),
        json_extract(value,'$.state'),json_extract(value,'$.counted'),json_extract(value,'$.reason'),1,@actorId,@now${kept.values} FROM json_each(@members)`, params },
    eventStatement(actor, { sessionId: id, action: 'create', key, hash, before: null, after: { status: 'closed', revision: 0, members: productIds.length }, result: { sessionRevision: 0 }, now }),
    { sql: `INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)
      SELECT @id,json_extract(value,'$.product_id'),@actorId,@actorName,'observe',json_extract(value,'$.event_request_id'),json_extract(value,'$.event_hash'),
        json_object('state','unstarted','counted_quantity',NULL,'reason',NULL,'revision',0),
        json_object('state',json_extract(value,'$.state'),'counted_quantity',json_extract(value,'$.counted'),'reason',json_extract(value,'$.reason'),'revision',1),
        json_object('sessionRevision',0,'itemRevision',1),@now FROM json_each(@members)`, params },
    ...(differing > 0 ? [{ sql: `INSERT INTO inventory_check_approvals(session_id,organization_id,branch_id,status,lines,submitted_by,submitted_at,baselines_json,line_set_json)
      VALUES(@id,@organization,@branchId,'pending',@differing,@actorId,@now,${withMovementMarkSql('@seenJson')},@lineSet)`, params: { ...params, differing, seenJson, lineSet } }] : []),
  ]
  const taskPart = autoClosePart(actor, { src: id, task, members: params.members, branchId, key, hash, now })
  statements.push(...taskPart.statements)
  let saved: Awaited<ReturnType<typeof commit>>
  try { saved = await commit(db, principal, actor, statements, key, hash) }
  catch (error) {
    // The refusal names the products, read only now that it happened: it is the same for every count of them, whatever the figure typed.
    if (error instanceof InventoryCheckSessionError && error.code === 'inventory_check_count_in_progress') {
      const busy = await db.prepare(`SELECT DISTINCT i.product_id ${BEING_APPLIED_SQL} ORDER BY i.product_id`).all<{ product_id: number }>({ organization: actor.organization_id, branchId, submitted: JSON.stringify(productIds) }).catch(() => [])
      fail(409, 'inventory_check_count_in_progress', { productIds: busy.map(row => row.product_id) })
    }
    throw error
  }
  // Told once, after the commit that made the approval (never for a replay); an announcement never fails the submission it announces.
  if (differing > 0 && !saved.replayed) { try { await options.onApprovalCreated?.({ sessionId: saved.event.session_id }) } catch { /* announced best-effort */ } }
  // The approvals this commit replaced were rejected by the system: each is a review decided, so each is told once (the statement that rejected them names them; a replay is never told again).
  if (!saved.replayed && supersede.length) await announceReplaced(options.onApprovalsReplaced, saved.results?.[statements.indexOf(supersede[2]) + 1]?.results)
  const closedTasks = closedBy(saved, statements, taskPart)
  return { ...(await committedSessionProjection(db, principal, saved.event.session_id)), ...(await sessionApproval(db, actor, saved.event.session_id, options)), receipt: receiptResponse(saved.event, saved.replayed), created: !saved.replayed, ...(task ? { task: { id: task, closed: false, waiting: closedTasks.includes(task), ...(namedTaskWasClosed(saved, statements, taskPart, task) ? { ordinary: true } : {}) } } : {}), ...(closedTasks.length ? { closedTasks } : {}) }
}
// ---- ic_lot_counts: a count per received date (INV-B S5; migration 0294; Inventory replan rev. 2, sections 2.6 and 2.7) ----------------------------------------------------------
// The submission of the owner's way to count, with a count typed per received date (or one branch total) for each product. Nothing here reads the stock ledger or verifies stock:
//   - a counter who sees stock sends the figure SEEN for every line; the batch itself refuses (409 inventory_check_stock_changed) unless the quantity of that received date
//     (the branch quantity, for a branch-total line) is that figure at the moment of the write -- the guard sits in the same atomic batch as the inserts;
//   - a counter who may not see stock sends none: the seen figure is read from live stock INSIDE the insert (seen_source 'write'), so a blind count is measured from the stock of the write.
// The product's item row keeps its state and total (counted = the sum of its lines, baseline = the sum of the seen figures), so sessions, history, the Issues filter, queue-first supersede and
// the approval plan work as they always did; the lines ride in inventory_check_lot_lines. A refused stale figure answers with the figures of now, read only on that refusal path.
type LotLine = { batchId: number; scope: 'lot' | 'branch'; counted: number; seen: number | null }
// A plain line (countedQuantity / seenQuantity, as the older writer takes it) counts the product's branch total with no received-date lines: a submission may mix both kinds.
// A count is one total per product (owner A203): a line may carry that total AND its received dates (`plain` beside `lots`), and the dates must then add up to it.
type LotSubmissionLine = { productId: number; checked: boolean; note: string | null; lots: LotLine[]; plain?: { counted: number; seen: number | null } } & LineCause
const LOT_SUBMISSION_LINE_KEYS = new Set(['productId', 'lots', 'checked', 'note', 'stock_reason', ...CAUSE_KEYS])
const PLAIN_SUBMISSION_LINE_KEYS = new Set(['productId', 'countedQuantity', 'seenQuantity', 'checked', 'note', 'stock_reason', ...CAUSE_KEYS])
const LOT_LINE_KEYS = new Set(['batchId', 'scope', 'counted', 'seen'])
/** The lines one product may carry (getPlanLimits.inventoryCheckLotLinesPerProduct): more received dates than that on one product is not a count of it. */
function lotSubmissionLine(value: unknown, sighted: boolean, perProduct: number): LotSubmissionLine {
  const line = object(value)
  if (line.lots === undefined && line.countedQuantity !== undefined) {
    if (Object.keys(line).some(key => !PLAIN_SUBMISSION_LINE_KEYS.has(key))) fail(400, 'inventory_check_invalid_request')
    if (line.checked !== undefined && typeof line.checked !== 'boolean') fail(400, 'inventory_check_invalid_request')
    const plainNote = line.note == null ? null : typeof line.note === 'string' ? line.note.trim() || null : fail(400, 'inventory_check_invalid_note')
    if (plainNote !== null && plainNote.length > 500) fail(400, 'inventory_check_invalid_note')
    const plainSeen = line.seenQuantity == null ? null : submissionQuantity(line.seenQuantity)
    if (sighted && plainSeen === null) fail(400, 'inventory_check_invalid_request')
    return { productId: positive(line.productId), checked: line.checked === true, note: plainNote, lots: [], plain: { counted: submissionQuantity(line.countedQuantity), seen: sighted ? plainSeen : null }, ...lineCause(line) }
  }
  const totalled = line.countedQuantity !== undefined
  if (Object.keys(line).some(key => !(totalled ? PLAIN_SUBMISSION_LINE_KEYS.has(key) || key === 'lots' : LOT_SUBMISSION_LINE_KEYS.has(key)))) fail(400, 'inventory_check_invalid_request')
  if (line.checked !== undefined && typeof line.checked !== 'boolean') fail(400, 'inventory_check_invalid_request')
  const note = line.note == null ? null : typeof line.note === 'string' ? line.note.trim() || null : fail(400, 'inventory_check_invalid_note')
  if (note !== null && note.length > 500) fail(400, 'inventory_check_invalid_note')
  if (!Array.isArray(line.lots) || line.lots.length < 1 || line.lots.length > perProduct) return fail(400, 'inventory_check_invalid_request')
  const lots = line.lots.map((raw): LotLine => {
    const lot = object(raw)
    if (Object.keys(lot).some(key => !LOT_LINE_KEYS.has(key))) fail(400, 'inventory_check_invalid_request')
    const scope = lot.scope === 'lot' || lot.scope === 'branch' ? lot.scope : fail(400, 'inventory_check_invalid_request')
    const batchId = scope === 'branch' ? (lot.batchId === undefined || lot.batchId === 0 ? 0 : fail(400, 'inventory_check_invalid_id')) : positive(lot.batchId)
    const seen = lot.seen == null ? null : submissionQuantity(lot.seen)
    if (sighted && seen === null) fail(400, 'inventory_check_invalid_request')
    return { batchId, scope, counted: submissionQuantity(lot.counted), seen: sighted ? seen : null }
  })
  // A product is counted by received date or by its branch total, not both; a received date is counted once.
  if (lots.some(lot => lot.scope === 'branch') && lots.length !== 1) fail(400, 'inventory_check_invalid_request')
  if (new Set(lots.map(lot => lot.batchId)).size !== lots.length) fail(400, 'inventory_check_invalid_id')
  if (!totalled) return { productId: positive(line.productId), checked: line.checked === true, note, lots, ...lineCause(line) }
  if (lots.some(lot => lot.scope !== 'lot')) fail(400, 'inventory_check_invalid_request')
  const seen = line.seenQuantity == null ? null : submissionQuantity(line.seenQuantity)
  if (sighted && seen === null) fail(400, 'inventory_check_invalid_request')
  return { productId: positive(line.productId), checked: line.checked === true, note, lots, plain: { counted: submissionQuantity(line.countedQuantity), seen: sighted ? seen : null }, ...lineCause(line) }
}
/** The quantity a line stands for right now: the received date's quantity at the branch, or the branch quantity for a branch-total line. */
const LIVE_LINE_SQL = (line: string) => `CASE json_extract(${line},'$.scope')
  WHEN 'lot' THEN COALESCE((SELECT bbs.quantity FROM branch_batch_stock bbs WHERE bbs.batch_id=json_extract(${line},'$.batch_id') AND bbs.branch_id=@branchId),0)
  ELSE COALESCE((SELECT bs.quantity FROM branch_stock bs WHERE bs.product_id=json_extract(${line},'$.product_id') AND bs.branch_id=@branchId),0) END`
const ACTIVE_LOT_SQL = (productId: string, batchId?: string) => `EXISTS(SELECT 1 FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id AND bbs.branch_id=@branchId
  WHERE pb.variant_product_id=${productId} AND pb.is_active=1${batchId ? ` AND pb.id=${batchId}` : ''})`
// A count that names SOME of a product's stocked received dates is not a count of the product: the dates it leaves out were never counted, yet the item would read Done. So every stocked date
// (active, quantity above 0 at this branch: the list /lots answers) of a product counted by date must be named, and the batch refuses (409 inventory_check_lots_incomplete) when one is not. That
// is how a stock-in on another device is caught: its new date is not on the screen that counted. The rule needs no per-line work: one pass over the stocked dates of the submitted products, each
// tested against the set of named batch ids (built once).
// Before that, a product whose dates cannot stand for its stock (they do not add up to the branch, or it is stocked on more dates than one count may carry,
// getPlanLimits.inventoryCheckLotLinesPerProduct) is refused by date altogether (409 inventory_check_total_only): it is counted as one total.
const TOTAL_ONLY_SQL = `SELECT p.value AS product_id FROM json_each(@lotProducts) p WHERE ${datesCannotTellSql('p.value', 'COALESCE(SUM(bbs.quantity>0),0)>@perProduct')}`
const UNNAMED_STOCKED_LOT_SQL = `SELECT p.value AS product_id FROM json_each(@lotProducts) p
  CROSS JOIN product_batches pb ON pb.variant_product_id=p.value
  CROSS JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id AND bbs.branch_id=@branchId
  WHERE pb.is_active=1 AND bbs.quantity>0
    AND pb.id NOT IN (SELECT json_extract(e.value,'$.batch_id') FROM json_each(@lines) e WHERE json_extract(e.value,'$.scope')='lot')`
export async function createInventoryCheckLotSubmission(db: D1Compat, principal: InventoryCheckPrincipal, input: unknown,
  options: { approvals?: boolean; maxLines: number; maxProducts: number; maxLinesPerProduct: number; onApprovalCreated?: (created: { sessionId: string }) => Promise<void>; onApprovalsReplaced?: (replaced: ReplacedApprovals) => Promise<void> }) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal, true); await schemaReady(db)
  if (options.approvals) await approvalsReady(db)
  const access = getInventoryCheckAccess(actor), sighted = access.fields.stock
  const branchId = positive(body.branchId), key = requestId(body.requestId)
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 500) return fail(400, 'inventory_check_product_ids_required')
  // The plan's product cap, before a single line is parsed: the work of this request grows with its products (measured), so an over-long request is refused for almost nothing.
  if (body.lines.length > options.maxProducts) return fail(400, 'inventory_check_too_many_products')
  const lines = body.lines.map(value => lotSubmissionLine(value, sighted, options.maxLinesPerProduct)).sort((a, b) => a.productId - b.productId)
  const productIds = lines.map(line => line.productId)
  if (new Set(productIds).size !== productIds.length) fail(400, 'inventory_check_invalid_id')
  if (lines.reduce((sum, line) => sum + Math.max(1, line.lots.length), 0) > options.maxLines) fail(400, 'inventory_check_too_many_lines')
  // The page's addition is never trusted: with the shown figures of the dates guarded in the batch and every stocked date named, this proves total = dates = the whole product.
  const offTotal = lines.filter(line => line.plain && line.lots.length && Math.abs(line.lots.reduce((sum, lot) => sum + lot.counted, 0) - line.plain.counted) > COUNT_EPSILON).map(line => line.productId)
  if (offTotal.length) fail(400, 'inventory_check_dates_not_total', { productIds: offTotal })
  const title = body.title === undefined ? '' : typeof body.title === 'string' ? body.title.trim() : fail(400, 'inventory_check_invalid_title')
  if (title.length > 120) fail(400, 'inventory_check_invalid_title')
  if (!sighted && lines.some(line => line.checked)) fail(400, 'inventory_check_invalid_request')
  const task = submissionTask(body, actor)
  const hash = await inventoryCheckDigest(JSON.stringify({ action: 'submit-lots', branchId, title, lines, ...(task ? { task } : {}) }))
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { ...(await committedSessionProjection(db, principal, existing.session_id)), ...(await sessionApproval(db, actor, existing.session_id, options)), receipt: receiptResponse(existing, true), created: false }
  // A product may be counted when it is a stock-visible, countable row (not a family header with children): the point lookups the snapshot guard repeats inside the batch. The older
  // membership cohort is not used here: it carries the stock ledger, which a count per received date never reads.
  const eligible = await db.prepare(`SELECT p.id FROM products p WHERE p.id IN (SELECT value FROM json_each(@ids)) AND ${stockVisibleProductSql()} AND ${CHECKABLE_SQL}`).all<{ id: number }>({ ids: JSON.stringify(productIds) })
  if (eligible.length !== productIds.length) fail(400, 'inventory_check_product_not_eligible')
  const products = await db.prepare('SELECT id,name,image_path,unit,parent_id,is_group FROM products WHERE id IN (SELECT value FROM json_each(@ids)) ORDER BY id').all<Record<string, unknown>>({ ids: JSON.stringify(productIds) })
  const productById = new Map(products.map(product => [Number(product.id), product]))
  if (products.length !== productIds.length) fail(409, 'inventory_check_baseline_changed')
  // "Marked checked" means the count the person saw equalled stock: the figures it was typed against are the ones the batch guards, so a mismatch here is a recount, never a difference.
  const resolved = lines.map(line => {
    const counted = line.plain ? line.plain.counted : line.lots.reduce((sum, lot) => sum + lot.counted, 0)
    const seen = !sighted ? null : line.plain ? line.plain.seen : line.lots.reduce((sum, lot) => sum + (lot.seen ?? 0), 0)
    // Every typed date must equal what it showed: a shortage on one date and a surplus on another (sums equal) is still two wrong figures.
    const matched = seen !== null && Math.abs(seen - counted) <= COUNT_EPSILON && line.lots.every(lot => lot.seen !== null && Math.abs(lot.seen - lot.counted) <= COUNT_EPSILON)
    const state: 'done' | 'issue' = !sighted || matched ? 'done' : 'issue'
    return { line, counted, seen, matched, state, reason: state === 'issue' ? line.note : null }
  })
  const stale = resolved.filter(item => item.line.checked && !item.matched).map(item => item.line.productId)
  if (stale.length) fail(409, 'inventory_check_stock_changed', { productIds: stale })
  // As in the older writer: a total below what the counter saw asks a saved reason too; more, or dates that only swap units, the note alone.
  const unexplained = resolved.filter(item => item.state === 'issue' && !item.reason && !(item.seen !== null && item.counted < item.seen - COUNT_EPSILON)).map(item => item.line.productId)
  if (unexplained.length) fail(400, 'inventory_check_reason_required', { productIds: unexplained })
  const texts = await countReasons(db, actor, resolved.map(item => ({ productId: item.line.productId, before: item.seen, counted: item.counted, seen: null, note: item.line.note, stockReason: item.line.stockReason })))
  resolved.forEach((item, index) => { if (item.state === 'issue') item.reason = texts[index] })
  const now = new Date().toISOString(), id = crypto.randomUUID()
  const members = await Promise.all(resolved.map(async item => ({ product_id: item.line.productId, product: productById.get(item.line.productId), baseline: item.seen,
    // A blind count's seen figure is read inside the write, so here it is not known: what was sent is kept and the approval uses what fits.
    state: item.state, counted: item.counted, reason: item.reason, ...keptCause(item.line, !item.line.lots.some(lot => lot.scope === 'lot') && (item.seen === null || item.counted > item.seen + COUNT_EPSILON)),
    event_request_id: `${key}-${item.line.productId}`, event_hash: await inventoryCheckDigest(JSON.stringify({ action: 'submit-line', hash, productId: item.line.productId })) })))
  const lotLines = resolved.flatMap(item => item.line.lots.map(lot => ({ product_id: item.line.productId, batch_id: lot.batchId, scope: lot.scope, seen: lot.seen, counted: lot.counted })))
  const params = { id, organization: actor.organization_id, branchId, actorId: actor.id, actorName: actorSnapshot(actor), title, scopeJson: JSON.stringify({ membership: 'submission', ...(task ? { task } : {}) }), now,
    members: JSON.stringify(members), lines: JSON.stringify(lotLines),
    plain: JSON.stringify(resolved.filter(item => item.line.plain).map(item => ({ product_id: item.line.productId, seen: item.line.plain!.seen }))), count: productIds.length, sighted: sighted ? 1 : 0, eps: COUNT_EPSILON }
  const lotProducts = resolved.filter(item => item.line.lots.some(lot => lot.scope === 'lot')).map(item => item.line.productId)
  const totalOnlyParams = { lotProducts: JSON.stringify(lotProducts), branchId, perProduct: options.maxLinesPerProduct, eps: COUNT_EPSILON }
  const incompleteParams = { lotProducts: totalOnlyParams.lotProducts, lines: params.lines, branchId }
  const supersede = options.approvals ? supersedeStatements({ ...params, submitted: JSON.stringify(productIds), key, hash }) : []
  const lineAlias = 'e.value'
  const kept = causeColumns(members, name => `json_extract(m.value,'$.${name}')`)
  const statements: Statement[] = [
    guard('EXISTS(SELECT 1 FROM branches WHERE id=@branchId AND is_active=1)', 'inventory_check_baseline_changed', params),
    ...foundDateGuard(members, params),
    guard(`NOT EXISTS(SELECT 1 FROM json_each(@members) e LEFT JOIN products p ON p.id=json_extract(e.value,'$.product_id')
      WHERE p.id IS NULL OR p.name IS NOT json_extract(e.value,'$.product.name') OR p.image_path IS NOT json_extract(e.value,'$.product.image_path')
      OR p.unit IS NOT json_extract(e.value,'$.product.unit') OR p.parent_id IS NOT json_extract(e.value,'$.product.parent_id')
      OR p.is_group IS NOT json_extract(e.value,'$.product.is_group') OR NOT (${stockVisibleProductSql()}) OR NOT ${CHECKABLE_SQL})`, 'inventory_check_baseline_changed', params),
    // Each received date exists, belongs to its product and is active at this branch; a branch-total line needs an active received date to land on.
    guard(`NOT EXISTS(SELECT 1 FROM json_each(@lines) e WHERE json_extract(${lineAlias},'$.scope')='lot' AND NOT ${ACTIVE_LOT_SQL(`json_extract(${lineAlias},'$.product_id')`, `json_extract(${lineAlias},'$.batch_id')`)})`, 'inventory_check_baseline_changed', params),
    guard(`NOT EXISTS(SELECT 1 FROM json_each(@lines) e WHERE json_extract(${lineAlias},'$.scope')='branch' AND NOT ${ACTIVE_LOT_SQL(`json_extract(${lineAlias},'$.product_id')`)})`, 'inventory_check_no_lot', params),
    // The seen figures, inside the batch: the quantity of each line is what the counter saw at the moment of the write, or nothing is written.
    // A plain line is measured against the branch total the counter saw, inside the same batch.
    ...(sighted ? [guard(`NOT EXISTS(SELECT 1 FROM json_each(@plain) e WHERE abs(COALESCE((SELECT bs.quantity FROM branch_stock bs WHERE bs.product_id=json_extract(e.value,'$.product_id') AND bs.branch_id=@branchId),0)-json_extract(e.value,'$.seen'))>@eps)`, 'inventory_check_stock_changed', params)] : []),
    ...(sighted ? [guard(`NOT EXISTS(SELECT 1 FROM json_each(@lines) e WHERE abs(${LIVE_LINE_SQL(lineAlias)}-json_extract(${lineAlias},'$.seen'))>@eps)`, 'inventory_check_stock_changed', params)] : []),
    // Both after the figure guards, so a moved quantity is reported first (see TOTAL_ONLY_SQL): dates that cannot tell the whole story, then a stocked date left out.
    ...(lotProducts.length ? [guard(`NOT EXISTS(${TOTAL_ONLY_SQL})`, 'inventory_check_total_only', totalOnlyParams),
      guard(`NOT EXISTS(${UNNAMED_STOCKED_LOT_SQL})`, 'inventory_check_lots_incomplete', incompleteParams)] : []),
    ...supersede,
    { sql: `INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at,approval_state,waiting_at)
      VALUES(@id,@organization,@branchId,@actorId,@title,'closed',0,@scopeJson,@now,@now,@now,'waiting',@now)`, params },
    // A blind count's baseline is the live sum of its lines, read by this very statement.
    { sql: `INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,revision,updated_by,updated_at${kept.names})
      SELECT @id,json_extract(m.value,'$.product_id'),@branchId,json_extract(m.value,'$.product'),
        CASE WHEN @sighted=1 THEN json_extract(m.value,'$.baseline')
          ELSE COALESCE((SELECT SUM(${LIVE_LINE_SQL('e.value')}) FROM json_each(@lines) e WHERE json_extract(e.value,'$.product_id')=json_extract(m.value,'$.product_id')),
            (SELECT COALESCE((SELECT bs.quantity FROM branch_stock bs WHERE bs.product_id=json_extract(m.value,'$.product_id') AND bs.branch_id=@branchId),0))) END,
        '{}',json_extract(m.value,'$.state'),json_extract(m.value,'$.counted'),json_extract(m.value,'$.reason'),1,@actorId,@now${kept.values} FROM json_each(@members) m`, params },
    { sql: `INSERT INTO inventory_check_lot_lines(session_id,product_id,branch_id,batch_id,scope,seen_quantity,counted_quantity,seen_source,created_at)
      SELECT @id,json_extract(e.value,'$.product_id'),@branchId,json_extract(e.value,'$.batch_id'),json_extract(e.value,'$.scope'),
        CASE WHEN @sighted=1 THEN json_extract(e.value,'$.seen') ELSE ${LIVE_LINE_SQL('e.value')} END,json_extract(e.value,'$.counted'),
        CASE WHEN @sighted=1 THEN 'screen' ELSE 'write' END,@now FROM json_each(@lines) e`, params },
    eventStatement(actor, { sessionId: id, action: 'create', key, hash, before: null, after: { status: 'closed', revision: 0, members: productIds.length }, result: { sessionRevision: 0 }, now }),
    { sql: `INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)
      SELECT @id,json_extract(value,'$.product_id'),@actorId,@actorName,'observe',json_extract(value,'$.event_request_id'),json_extract(value,'$.event_hash'),
        json_object('state','unstarted','counted_quantity',NULL,'reason',NULL,'revision',0),
        json_object('state',json_extract(value,'$.state'),'counted_quantity',json_extract(value,'$.counted'),'reason',json_extract(value,'$.reason'),'revision',1),
        json_object('sessionRevision',0,'itemRevision',1),@now FROM json_each(@members)`, params },
  ]
  // The approval exists only when a count differs (judged from the stored figures, so a blind count is reviewed too); it carries the per-product seen totals.
  const approvalAt = statements.length
  if (options.approvals) statements.push({ sql: `INSERT INTO inventory_check_approvals(session_id,organization_id,branch_id,status,lines,submitted_by,submitted_at,baselines_json,line_set_json)
    SELECT @id,@organization,@branchId,'pending',d.n,@actorId,@now,${withMovementMarkSql('(SELECT json_group_object(CAST(i.product_id AS TEXT),i.baseline_quantity) FROM inventory_check_items i WHERE i.session_id=@id AND i.baseline_quantity IS NOT NULL)')},d.line_set
    FROM (SELECT COUNT(*) AS n,json_group_object(CAST(i.product_id AS TEXT),1) AS line_set FROM inventory_check_items i WHERE i.session_id=@id AND ${countDiffersSql('i', '@eps')}) d WHERE d.n>0 RETURNING session_id`, params })
  const taskPart = autoClosePart(actor, { src: id, task, members: params.members, branchId, key, hash, now })
  statements.push(...taskPart.statements)
  let saved: Awaited<ReturnType<typeof commit>>
  try { saved = await commit(db, principal, actor, statements, key, hash) }
  catch (error) {
    if (error instanceof InventoryCheckSessionError && error.code === 'inventory_check_count_in_progress') {
      const busy = await db.prepare(`SELECT DISTINCT i.product_id ${BEING_APPLIED_SQL} ORDER BY i.product_id`).all<{ product_id: number }>({ organization: actor.organization_id, branchId, submitted: JSON.stringify(productIds) }).catch(() => [])
      fail(409, 'inventory_check_count_in_progress', { productIds: busy.map(row => row.product_id) })
    }
    if (error instanceof InventoryCheckSessionError && error.code === 'inventory_check_total_only') {
      // Read only because the write was refused. The page switches the named products to one total, so the code is never answered without them: nothing was written and the same request may be sent again.
      let told: Array<{ product_id: number }> = []
      try { told = await db.prepare(`${TOTAL_ONLY_SQL} ORDER BY p.value`).all<{ product_id: number }>(totalOnlyParams) } catch { /* answered as unavailable below */ }
      if (!told.length) throw new Error('total-only refusal with no product to name')
      fail(409, 'inventory_check_total_only', { productIds: told.map(row => Number(row.product_id)) })
    }
    if (error instanceof InventoryCheckSessionError && error.code === 'inventory_check_lots_incomplete') {
      // Read only because the write was refused: which products left a stocked date out, and the dates each holds now (bounded by the per-product cap: a product over it was refused as total only).
      const missing = await db.prepare(`SELECT DISTINCT u.product_id FROM (${UNNAMED_STOCKED_LOT_SQL}) u ORDER BY u.product_id`).all<{ product_id: number }>(incompleteParams).catch(() => [])
      const ids = missing.map(row => Number(row.product_id))
      const canList = access.fields.stock && access.fields.received
      const rows = canList && ids.length ? await db.prepare(INVENTORY_CHECK_LOTS_OF_PRODUCTS_SQL).all<LotRow & { product_id: number }>({ ids: JSON.stringify(ids), branchId }).catch(() => []) : []
      fail(409, 'inventory_check_lots_incomplete', { productIds: ids, lots: canList ? ids.map(productId => ({ productId, lots: rows.filter(row => Number(row.product_id) === productId).map(lotOfRow) })) : [] })
    }
    if (error instanceof InventoryCheckSessionError && error.code === 'inventory_check_stock_changed') {
      // The figures of now, read only because the write was refused: per line, what the quantity is at this moment (a few rows, never the ledger).
      const liveRows = await db.prepare(`SELECT json_extract(e.value,'$.product_id') AS productId,json_extract(e.value,'$.batch_id') AS batchId,json_extract(e.value,'$.scope') AS scope,
        json_extract(e.value,'$.seen') AS seen,${LIVE_LINE_SQL('e.value')} AS quantity FROM json_each(@lines) e`).all<{ productId: number; batchId: number; scope: string; seen: number | null; quantity: number }>({ lines: params.lines, branchId }).catch(() => [])
      // A plain (whole-product) line is guarded against the branch total, so it answers the same shape: batchId 0, scope 'branch'.
      const plainRows = await db.prepare(`SELECT json_extract(e.value,'$.product_id') AS productId,0 AS batchId,'branch' AS scope,json_extract(e.value,'$.seen') AS seen,
        COALESCE((SELECT bs.quantity FROM branch_stock bs WHERE bs.product_id=json_extract(e.value,'$.product_id') AND bs.branch_id=@branchId),0) AS quantity FROM json_each(@plain) e`).all<{ productId: number; batchId: number; scope: string; seen: number | null; quantity: number }>({ plain: params.plain, branchId }).catch(() => [])
      const changed = [...liveRows, ...plainRows].filter(row => row.seen === null || Math.abs(Number(row.quantity) - Number(row.seen)) > COUNT_EPSILON)
      fail(409, 'inventory_check_stock_changed', { productIds: [...new Set(changed.map(row => Number(row.productId)))], current: changed.map(row => ({ productId: Number(row.productId), batchId: Number(row.batchId), scope: row.scope, quantity: Number(row.quantity) })) })
    }
    throw error
  }
  const created = options.approvals && !saved.replayed && (saved.results?.[approvalAt + 1]?.results ?? []).length > 0
  if (created) { try { await options.onApprovalCreated?.({ sessionId: saved.event.session_id }) } catch { /* announced best-effort */ } }
  if (!saved.replayed && supersede.length) await announceReplaced(options.onApprovalsReplaced, saved.results?.[statements.indexOf(supersede[2]) + 1]?.results) // the batch starts with the authority guard
  const closedTasks = closedBy(saved, statements, taskPart)
  return { ...(await committedSessionProjection(db, principal, saved.event.session_id)), ...(await sessionApproval(db, actor, saved.event.session_id, options)), receipt: receiptResponse(saved.event, saved.replayed), created: !saved.replayed, ...(task ? { task: { id: task, closed: false, waiting: closedTasks.includes(task), ...(namedTaskWasClosed(saved, statements, taskPart, task) ? { ordinary: true } : {}) } } : {}), ...(closedTasks.length ? { closedTasks } : {}) }
}
export async function patchInventoryCheckObservation(db: D1Compat, principal: InventoryCheckPrincipal, id: string, productId: number, input: unknown) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal, true); await schemaReady(db)
  const session = await sessionRow(db, actor, id)
  if (!canEdit(actor, session)) fail(403, 'inventory_check_owner_required')
  // A task and a pickup hold no counts of their own: a task's items are never observed (that would make an unstarted line with no baseline a count), a pickup has none.
  if ([TASK_MEMBERSHIP, PICKUP_MEMBERSHIP].includes(membershipOf(session))) fail(409, 'inventory_check_task_not_countable')
  const expected = revision(body.expectedRevision), expectedSession = revision(body.expectedSessionRevision), key = requestId(body.requestId)
  const state = body.state
  if (!['unstarted','done','issue'].includes(String(state))) fail(400, 'inventory_check_invalid_state')
  const counted = state === 'unstarted' || body.counted_quantity == null ? null : typeof body.counted_quantity === 'number' && Number.isFinite(body.counted_quantity) && body.counted_quantity >= 0 ? body.counted_quantity : fail(400, 'inventory_check_invalid_quantity')
  const reason = state === 'issue' && typeof body.reason === 'string' ? body.reason.trim() : null
  if (state === 'issue' && (!reason || reason.length > 500)) fail(400, 'inventory_check_reason_required')
  const after = { state, counted_quantity: counted, reason, revision: expected+1 }
  const hash = await inventoryCheckDigest(JSON.stringify({ action: 'observe', id, productId, expected, expectedSession, ...after }))
  const previous = await receipt(db, actor, key, hash)
  if (previous) return observationResponse(db, principal, previous, true,session.branch_id)
  const item = await db.prepare('SELECT * FROM inventory_check_items WHERE session_id=@id AND product_id=@productId AND branch_id=@branchId').get<ItemRow>({ id, productId, branchId: session.branch_id })
  if (!item) return fail(404, 'inventory_check_item_not_found')
  const countGuards: Statement[] = []
  if (counted !== null && getInventoryCheckAccess(actor).fields.stock) {
    if (state === 'done') {
      const snapshot = await validatedStockSnapshot(db,session.branch_id,[productId])
      const current = snapshot.rows[0]
      if (current?.quantity == null || Math.abs(current.quantity-counted)>1e-9) fail(409,'inventory_check_count_requires_issue')
      const stock = buildInventoryCheckStockQuery({branchId:session.branch_id,productIds:[productId]})
      countGuards.push(guard(`(${PHYSICAL_SCHEMA_SQL}) IS @signature AND EXISTS(SELECT 1 FROM (${stock.rowsSql}) current WHERE current.quantity IS NOT NULL AND abs(current.quantity-@counted)<=0.000000001)`, 'inventory_check_conflict', {...stock.params,counted,signature:snapshot.signature}))
    }
  }
  const params = { id, productId, branchId: session.branch_id, expected, expectedSession, state, counted, reason, actor: actor.id, now: new Date().toISOString() }
  // A count in an open session is not final (it can be set back until the session closes), so it ticks and closes no task here: closing the session does (patchInventoryCheckSession).
  const saved = await commit(db, principal, actor, [sessionGuard(actor, session, expectedSession, 'open'),
    ...countGuards,
    guard(`EXISTS(SELECT 1 FROM inventory_check_items WHERE session_id=@id AND product_id=@productId AND branch_id=@branchId AND revision=@expected)
      AND EXISTS(SELECT 1 FROM products p WHERE p.id=@productId AND ${stockVisibleProductSql()} AND ${CHECKABLE_SQL})`, 'inventory_check_conflict', params),
    { sql: `UPDATE inventory_check_items SET state=@state,counted_quantity=@counted,reason=@reason,revision=revision+1,updated_by=@actor,updated_at=@now
      WHERE session_id=@id AND product_id=@productId AND branch_id=@branchId AND revision=@expected`, params },
    guard('changes()=1', 'inventory_check_conflict', {}),
    { sql: 'UPDATE inventory_check_sessions SET updated_at=@now WHERE id=@id', params },
    eventStatement(actor, { sessionId: id, productId, action: 'observe', key, hash, before: { state: item.state, counted_quantity: item.counted_quantity, reason: item.reason, revision: item.revision }, after, result: { sessionRevision: expectedSession, itemRevision: expected+1 }, now: params.now }),
  ], key, hash)
  return observationResponse(db, principal, saved.event, saved.replayed,session.branch_id)
}
async function observationResponse(db: D1Compat, principal: InventoryCheckPrincipal, event: EventRow, replayed: boolean, branchId:number) {
  if (event.product_id===null) return fail(503,'inventory_check_outcome_unknown')
  const detail = await committedSessionProjection(db, principal, event.session_id,{productId:event.product_id,branchId})
  return { item: detail.observation, session: detail.item, receipt: receiptResponse(event, replayed) }
}
/** The close of a TASK by hand records the figures it closes with (P2.1: lib/inventoryCheckTasks.ts taskCloseEventSql); every other event is the plain row. */
function taskClosedFigures(actor: Actor, event: Statement, task: boolean): Statement {
  return task ? { sql: taskCloseEventSql(), params: { ...event.params, org: actor.organization_id } } : event
}
export async function patchInventoryCheckSession(db: D1Compat, principal: InventoryCheckPrincipal, id: string, input: unknown) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal, true); await schemaReady(db)
  const session = await sessionRow(db, actor, id)
  if (!canEdit(actor, session)) fail(403, 'inventory_check_owner_required')
  const expected = revision(body.expectedRevision), key = requestId(body.requestId), action = body.action
  if (action !== 'close' && action !== 'resume') return fail(400, 'inventory_check_invalid_action')
  // A submitted count is final: it was recorded closed, and reopening it would let its saved lines be edited after the fact.
  if (action === 'resume' && ['submission', TASK_MEMBERSHIP, PICKUP_MEMBERSHIP].includes(membershipOf(session))) fail(409, 'inventory_check_session_final')
  // A handed back count (closed with no close time) was emptied: its products are counted in the task that stands for it.
  if (action === 'resume' && session.status === 'closed' && session.closed_at == null) fail(409, 'inventory_check_session_final')
  const hash = await inventoryCheckDigest(JSON.stringify({ action, id, expected })), previous = await receipt(db, actor, key, hash)
  if (previous) return { item: (await committedSessionProjection(db, principal, id)).item, receipt: receiptResponse(previous, true) }
  // A task that waits for approval is closed by hand only by someone who could approve it now; that close is not an approval (no approver is recorded) and its event says so.
  const taskClose = action === 'close' && membershipOf(session) === TASK_MEMBERSHIP && session.status === 'open'
  const waitingClose = taskClose && (session.approval_state === 'waiting' || (session.approval_state == null && await taskIsComplete(db, actor, id)))
  if (waitingClose && !await mayApproveTaskNow(db, actor, id)) fail(409, 'inventory_check_task_waiting')
  const status = action === 'close' ? 'closed' : 'open', now = new Date().toISOString()
  // Closing a count session makes its counts FINAL, so it is a count writer: the tasks it completes close in this same batch (autoClosePart). A task or a pickup holds no counts.
  const counting = action === 'close' && ![TASK_MEMBERSHIP, PICKUP_MEMBERSHIP].includes(membershipOf(session))
  // A submitted count is final and approved by a person (this one is submitted by its close): it waits for approval; an approved one is never taken back.
  if (action === 'resume' && session.approval_state === 'approved') fail(409, 'inventory_check_session_final')
  const params = { id, status, expected, now, closed: action === 'close' ? now : null, waits: counting ? 1 : 0 }
  const taskPart = counting ? autoClosePart(actor, { src: id, branchId: session.branch_id, key, hash, now }) : null
  // Resuming a count session takes its counts back (a task, a pickup and a submission were refused above): the tasks that rested on them reopen in this batch.
  const reopening = action === 'resume' ? reopenPart(actor, { src: id, branchId: session.branch_id, key, hash, now }) : null
  // The same refusal inside the write: a close that races the last count must not close a task that has just become complete (the person cannot approve it).
  // An approver is barred by the own-count rule when they counted the task and another approver exists; the other approver is not known here, so the write refuses any approver who counted it (a sole approver retries and passes the pre-read).
  const notWaiting = taskClose && !waitingClose
  const stillOpen = `EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @org AND approval_state IS NULL AND (${taskLeftSql('inventory_check_sessions')}
      OR NOT EXISTS(SELECT 1 FROM inventory_check_items cn WHERE cn.session_id=@id AND ${taskItemCountableSql('cn')})))`
  const notWaitingGuard = !notWaiting || (canApproveInventoryCountTasks(actor) && !ownCountBars(actor)) ? null : canApproveInventoryCountTasks(actor)
    ? guard(`(${stillOpen} OR NOT EXISTS(SELECT 1 FROM inventory_check_sessions t WHERE t.id=@id AND ${taskCountedByActorSql('t')}))`, 'inventory_check_task_waiting', { id, org: actor.organization_id, actor: actor.id })
    : guard(stillOpen, 'inventory_check_task_waiting', { id, org: actor.organization_id })
  const statements: Statement[] = [sessionGuard(actor, session, expected, action === 'close' ? 'open' : 'closed'),
    ...(notWaitingGuard ? [notWaitingGuard] : []),
    { sql: `UPDATE inventory_check_sessions SET status=@status,revision=revision+1,updated_at=@now,closed_at=@closed,approval_state=CASE WHEN @waits=1 THEN 'waiting' ELSE NULL END,waiting_at=CASE WHEN @waits=1 THEN @now ELSE NULL END WHERE id=@id AND revision=@expected AND (@status='closed' OR approval_state IS NOT 'approved')`, params },
    guard('changes()=1', 'inventory_check_conflict', {}),
    taskClosedFigures(actor, eventStatement(actor, { sessionId: id, action, key, hash, before: { status: session.status, revision: session.revision }, after: { status, revision: expected+1, ...(waitingClose ? { waitingClosed: 1 } : {}) }, result: { sessionRevision: expected+1 }, now }), action === 'close' && membershipOf(session) === TASK_MEMBERSHIP),
    // Closing a task closes the pickup it has open, in the same batch (a task is closed by hand with the issue permission; undo is this close record, never a delete).
    ...(action === 'close' && membershipOf(session) === TASK_MEMBERSHIP ? closePickupsStatements().map(({ sql }) => ({ sql, params: { task: id, org: actor.organization_id, actorId: actor.id, actorName: actorSnapshot(actor), key, hash, now } })) : []),
    ...(taskPart ? taskPart.statements : []),
    // LAST: after the UPDATE that makes the session's counts not final.
    ...(reopening ? reopening.statements : []),
  ]
  const saved = await commit(db, principal, actor, statements, key, hash)
  const closedTasks = closedBy(saved, statements, taskPart), reopenedTasks = reopenedBy(saved, statements, reopening)
  return { item: (await committedSessionProjection(db, principal, id)).item, receipt: receiptResponse(saved.event, saved.replayed), ...(closedTasks.length ? { closedTasks } : {}), ...(reopenedTasks.length ? { reopenedTasks } : {}) }
}
export async function inventoryCheckSessionHistory(db: D1Compat, principal: InventoryCheckPrincipal, id: string, query: Record<string,string>) {
  let actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  const session = await sessionRow(db, actor, id)
  const page = pageNumber(query.page,1,100000), pageSize = pageNumber(query.pageSize,20,100)
  // product_name is the session's frozen starting name (never a live products lookup), so renames, merges and deletes cannot change or leak it.
  const rows = await db.prepare(`SELECT e.*,json_extract(i.product_snapshot_json,'$.name') AS product_name FROM inventory_check_events e
    LEFT JOIN inventory_check_items i ON i.session_id=e.session_id AND i.product_id=e.product_id AND i.branch_id=@branchId
    WHERE e.session_id=@id ORDER BY e.id DESC LIMIT @limit OFFSET @offset`).all<EventRow & { product_name: string | null }>({ id, branchId: session.branch_id, limit: pageSize, offset: (page-1)*pageSize })
  const count = await db.prepare('SELECT COUNT(*) AS total FROM inventory_check_events WHERE session_id=@id').get<{ total: number }>({ id })
  actor = await currentInventoryCheckActor(db, principal)
  if (actor.organization_id !== session.organization_id) fail(404, 'inventory_check_session_not_found')
  const access = getInventoryCheckAccess(actor), showCount = access.fields.stock || session.created_by === actor.id
  const approvalKeys = access.fields.stock ? ['approval', 'stock_before', 'stock_after', 'lines', 'superseded_by'] : []
  const reasons = access.fields.stock ? [] : await readReasons(db)
  const said = (value: unknown): unknown => Array.isArray(value) ? value.map(said)
    : !value || typeof value !== 'object' ? value
      : Object.fromEntries(Object.entries(value).map(([key, part]) => [key, key === 'reason' && typeof part === 'string' ? unlabelledCountText(reasons, part) : said(part)]))
  return { items: rows.map(row => {
    const project = (json: string) => {
      const parsed = JSON.parse(json) as Record<string, unknown> | null
      if (!parsed) return null
      const kept = Object.fromEntries(['state','reason','revision','status','members','reopened','cause', ...approvalKeys, ...(showCount ? ['counted_quantity'] : [])].filter(key => Object.hasOwn(parsed,key)).map(key => [key, parsed[key]]))
      return access.fields.stock ? kept : said(kept)
    }
    const productName = projectInventoryCheckProduct({ name: row.product_name }, access).name
    return { id: row.id, session_id: row.session_id, product_id: row.product_id, product_name: typeof productName === 'string' ? productName : null, actor_id: row.actor_id,
      ...(canSeeStaffIdentity(actor, row.actor_id) ? { actor_name: row.actor_name } : {}),
      action: row.action, created_at: row.created_at, before: project(row.before_json), after: project(row.after_json) }
  }), total: Number(count?.total || 0), page, pageSize }
}

// ---- count tasks (owner, 18 Nov 2026; migration 0318; lib/inventoryCheckTasks.ts holds the SQL text and the reads) ----------------------------------------------------------
// A task is an OPEN count session with scope {membership:'task'}: its items are `unstarted` with no baseline, so it is never a latest count (the lists read done and issue only) and changes no chip,
// date, Not checked figure or overlay. Issuing writes the session, its items and one create event in ONE batch, with no stock snapshot (the counter measures stock when counting).
export type TaskIssue = { selection: unknown; maxProducts: number; maxOpenTasks: number; dropIneligible?: boolean }
async function createTaskSession(db: D1Compat, principal: InventoryCheckPrincipal, input: unknown, issue: TaskIssue) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal, true); await schemaReady(db)
  if (!canIssueInventoryCountTasks(actor)) fail(403, 'inventory_check_issue_required')
  const branchId = positive(body.branchId), key = requestId(body.requestId)
  const values = body.productIds
  if (!Array.isArray(values) || values.length < 1) return fail(400, 'inventory_check_product_ids_required')
  const asked = [...new Set(values.map(positive))].sort((a, b) => a - b)
  if (!issue.dropIneligible && asked.length !== values.length) fail(400, 'inventory_check_invalid_id')
  const title = body.title === undefined ? '' : typeof body.title === 'string' ? body.title.trim() : fail(400, 'inventory_check_invalid_title')
  if (title.length > 120) fail(400, 'inventory_check_invalid_title')
  if (asked.length > issue.maxProducts && !issue.dropIneligible) fail(400, 'inventory_check_task_too_many', { total: asked.length, limit: issue.maxProducts })
  const hash = await inventoryCheckDigest(JSON.stringify({ action: 'issue', branchId, productIds: asked, title, selection: issue.selection }))
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { ...(await committedSessionProjection(db, principal, existing.session_id)), receipt: receiptResponse(existing, true), created: false }
  // Only a product the list shows and a person may count (TASK_COUNTABLE_SQL): active and not a family header. An explicit list must be all of them; a list a filter resolved drops the rest.
  const products = await db.prepare(`SELECT p.id,p.name,p.image_path,p.unit,p.parent_id,p.is_group FROM products p WHERE p.id IN (SELECT value FROM json_each(@ids)) AND ${TASK_COUNTABLE_SQL} ORDER BY p.id`).all<Record<string, unknown>>({ ids: JSON.stringify(asked) })
  if (!products.length) fail(400, 'inventory_check_product_not_eligible')
  if (!issue.dropIneligible && products.length !== asked.length) fail(400, 'inventory_check_product_not_eligible')
  if (products.length > issue.maxProducts) fail(400, 'inventory_check_task_too_many', { total: products.length, limit: issue.maxProducts })
  const now = new Date().toISOString(), id = crypto.randomUUID()
  const scope = { membership: TASK_MEMBERSHIP, products: products.length, selection: issue.selection }
  const params = { id, organization: actor.organization_id, branchId, actorId: actor.id, title, scopeJson: JSON.stringify(scope), now, members: JSON.stringify(products.map(product => ({ product_id: product.id, product }))), count: products.length }
  // The board shows every open task of a branch (at most the cap), so a task is never issued past it: the count is read inside the batch, so two issues at once cannot both pass.
  const statements: Statement[] = [
    guard('EXISTS(SELECT 1 FROM branches WHERE id=@branchId AND is_active=1)', 'inventory_check_baseline_changed', params),
    guard(`(${OPEN_TASK_COUNT_SQL})<@maxOpenTasks`, 'inventory_check_task_limit', { ...params, maxOpenTasks: issue.maxOpenTasks }),
    guard(`NOT EXISTS(SELECT 1 FROM json_each(@members) e LEFT JOIN products p ON p.id=json_extract(e.value,'$.product_id')
      WHERE p.id IS NULL OR p.name IS NOT json_extract(e.value,'$.product.name') OR p.image_path IS NOT json_extract(e.value,'$.product.image_path')
      OR p.unit IS NOT json_extract(e.value,'$.product.unit') OR p.parent_id IS NOT json_extract(e.value,'$.product.parent_id')
      OR p.is_group IS NOT json_extract(e.value,'$.product.is_group') OR NOT ${TASK_COUNTABLE_SQL})`, 'inventory_check_baseline_changed', params),
    { sql: `INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at)
      VALUES(@id,@organization,@branchId,@actorId,@title,'open',0,@scopeJson,@now,@now)`, params },
    { sql: `INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json)
      SELECT @id,json_extract(value,'$.product_id'),@branchId,json_extract(value,'$.product'),NULL,'{}' FROM json_each(@members)`, params },
    eventStatement(actor, { sessionId: id, action: 'create', key, hash, before: null, after: { status: 'open', revision: 0, members: products.length, task: true }, result: { sessionRevision: 0 }, now }),
  ]
  let saved: Awaited<ReturnType<typeof commit>>
  try { saved = await commit(db, principal, actor, statements, key, hash) }
  catch (error) {
    // Read only because the issue was refused: how many tasks the branch has open, so the page can say so.
    if (error instanceof InventoryCheckSessionError && error.code === 'inventory_check_task_limit') {
      let open: { n: number } | undefined
      try { open = await db.prepare(`SELECT (${OPEN_TASK_COUNT_SQL}) AS n`).get<{ n: number }>({ organization: actor.organization_id, branchId }) } catch { /* the refusal stands without the count */ }
      fail(409, 'inventory_check_task_limit', { open: Number(open?.n ?? issue.maxOpenTasks), limit: issue.maxOpenTasks })
    }
    throw error
  }
  return { ...(await committedSessionProjection(db, principal, saved.event.session_id)), receipt: receiptResponse(saved.event, saved.replayed), created: !saved.replayed }
}
/** A task of the actor's organization and the open pickup it has, if any (one statement). */
async function taskState(db: D1Compat, actor: Actor, taskId: string) {
  return db.prepare(`SELECT s.*,pk.id AS pickup_id,pk.created_by AS picked_by,pk.revision AS pickup_revision,pu.username AS picker FROM inventory_check_sessions s
    LEFT JOIN inventory_check_sessions pk INDEXED BY inventory_check_sessions_kind_task ON pk.organization_id IS s.organization_id AND ${kindOf('pk')}='${PICKUP_MEMBERSHIP}' AND ${taskOf('pk')}=+s.id AND pk.status='open'
    LEFT JOIN users pu ON pu.id=pk.created_by
    WHERE s.id=@id AND s.organization_id IS @organization AND ${kindOf('s')}='${TASK_MEMBERSHIP}'`).get<SessionRow & { pickup_id: string | null; picked_by: number | null; pickup_revision: number | null; picker: string | null }>({ id: taskId, organization: actor.organization_id })
}
/**
 * Picking a task up: the employee's own open session {membership:'pickup', task:<id>} with no items (one session row and one create event), shown under Count sessions as theirs. ONE person per task:
 * the batch itself refuses while the task has an open pickup (and when the task is closed), so two people tapping at once cannot both win. Needs the action inventory_checks:tasks and the count grant.
 */
export async function pickupInventoryCheckTask(db: D1Compat, principal: InventoryCheckPrincipal, taskId: string, input: unknown) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal, true); await schemaReady(db)
  if (!canWorkInventoryCountTasks(actor)) fail(403, 'inventory_check_tasks_required')
  const key = requestId(body.requestId)
  const hash = await inventoryCheckDigest(JSON.stringify({ action: 'pickup', task: taskId }))
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { ...(await committedSessionProjection(db, principal, existing.session_id)), receipt: receiptResponse(existing, true), created: false }
  const task = await taskState(db, actor, taskId)
  if (!task) return fail(404, 'inventory_check_task_not_found')
  if (task.status !== 'open') fail(409, 'inventory_check_task_closed')
  if (task.pickup_id) fail(409, 'inventory_check_task_picked_up', { pickedUpBy: task.picker ?? null, mine: task.picked_by === actor.id })
  const now = new Date().toISOString(), id = crypto.randomUUID()
  const params = { id, task: taskId, organization: actor.organization_id, branchId: task.branch_id, actorId: actor.id, title: task.title, scopeJson: JSON.stringify({ membership: PICKUP_MEMBERSHIP, task: taskId }), now }
  const saved = await commit(db, principal, actor, [
    guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@task AND organization_id IS @organization AND ${kindOf('inventory_check_sessions')}='${TASK_MEMBERSHIP}' AND status='open')`, 'inventory_check_task_closed', params),
    guard(`NOT ${OPEN_PICKUP_SQL('@task', '@organization')}`, 'inventory_check_task_picked_up', params),
    { sql: `INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at)
      VALUES(@id,@organization,@branchId,@actorId,@title,'open',0,@scopeJson,@now,@now)`, params },
    eventStatement(actor, { sessionId: id, action: 'create', key, hash, before: null, after: { status: 'open', revision: 0, members: 0, task: taskId }, result: { sessionRevision: 0 }, now }),
  ], key, hash)
  return { ...(await committedSessionProjection(db, principal, saved.event.session_id)), receipt: receiptResponse(saved.event, saved.replayed), created: !saved.replayed }
}
/**
 * Handing a task back: closes the open pickup with the existing close writer (patchInventoryCheckSession), by the picker or by whoever may issue tasks. The task stays open and can be picked up again.
 */
export async function releaseInventoryCheckTask(db: D1Compat, principal: InventoryCheckPrincipal, taskId: string, input: unknown) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  const key = requestId(body.requestId)
  // A repeat of a release that went through finds its own event by the request id (the pickup is no longer open then).
  const prior = await db.prepare('SELECT * FROM inventory_check_events WHERE actor_id=@actor AND request_id=@key').get<EventRow>({ actor: actor.id, key })
  if (prior) {
    const pickup = await sessionRow(db, actor, prior.session_id).catch(() => null)
    if (!pickup || membershipOf(pickup) !== PICKUP_MEMBERSHIP || parse(pickup.scope_json).task !== taskId || prior.action !== 'close') fail(409, 'inventory_check_request_reused')
    return { item: (await committedSessionProjection(db, principal, prior.session_id)).item, receipt: receiptResponse(prior, true), released: true }
  }
  const task = await taskState(db, actor, taskId)
  if (!task) return fail(404, 'inventory_check_task_not_found')
  const pickupId = task.pickup_id ?? fail(409, 'inventory_check_task_not_picked_up')
  if (task.picked_by !== actor.id && !canIssueInventoryCountTasks(actor)) fail(403, 'inventory_check_release_forbidden')
  const result = await patchInventoryCheckSession(db, principal, pickupId, { expectedRevision: task.pickup_revision, requestId: key, action: 'close' })
  return { ...result, released: true }
}
/** The counts sent for one task (@task), whatever their state. */
const TASK_SUBMISSIONS_SQL = `FROM inventory_check_sessions s INDEXED BY inventory_check_sessions_kind_task WHERE s.organization_id IS @org AND ${kindOf('s')}='submission' AND ${taskOf('s')}=@task AND s.status='closed'`
/** Was stock written from any of the counts (@all)? By an approval (lines or units recorded as applied), or by a Set that closed a difference of one of them. */
const stockSetFromSql = (approvals: boolean): string => `${approvals ? `EXISTS(SELECT 1 FROM inventory_check_approvals a WHERE a.organization_id IS @org AND a.session_id IN (SELECT value FROM json_each(@all))
    AND (EXISTS(SELECT 1 FROM json_each(a.applied_json,'$.lines')) OR EXISTS(SELECT 1 FROM json_each(a.applied_json,'$.units')))) OR ` : ''}EXISTS(SELECT 1 FROM inventory_check_items n
    CROSS JOIN inventory_check_items x INDEXED BY inventory_check_items_product_latest ON x.product_id=n.product_id AND x.branch_id=n.branch_id AND x.updated_at>=n.updated_at
    CROSS JOIN inventory_check_sessions xs ON xs.id=x.session_id
    WHERE n.session_id IN (SELECT value FROM json_each(@all)) AND n.state<>'unstarted' AND json_extract(xs.scope_json,'$.closes')=n.session_id)`
const THEIRS_SQL = 'organization_id IS @org AND session_id IN (SELECT value FROM json_each(@ids))'
const notBeingAppliedGuard = (params: Record<string, unknown>): Statement =>
  guard(`NOT EXISTS(SELECT 1 FROM inventory_check_approvals WHERE ${THEIRS_SQL} AND status='pending' AND applying_request_id IS NOT NULL)`, 'inventory_check_count_in_progress', params)
/** What every hand back does to the counts (@ids) before their lines go back: a waiting stock approval is rejected with the reason, and each line's old figure and reason go into its event. */
const takeBackStatements = (approvals: boolean, params: Record<string, unknown>): Statement[] => [
  ...(approvals ? [{ sql: `UPDATE inventory_check_approvals SET status='rejected',decided_by=@actorId,decided_by_name=@actorName,decided_at=@now,decision_note=@reason,decision_request_id=@key,plan_json='{}' WHERE ${THEIRS_SQL} AND status='pending'`, params }] : []),
  // The events read the lines as they were, so they come before the lines are cleared.
  { sql: `INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at)
    SELECT i.session_id,i.product_id,@actorId,@actorName,'observe',@key||'-recount-'||i.session_id||'-'||i.product_id,@hash,
      json_object('state',i.state,'counted_quantity',i.counted_quantity,'reason',i.reason,'revision',i.revision,'updated_by',i.updated_by,'updated_at',i.updated_at),
      json_object('state','unstarted','counted_quantity',NULL,'reason',NULL,'revision',i.revision+1,'cause','recount'),json_object('sessionRevision',s.revision+1,'itemRevision',i.revision+1),@now
    FROM inventory_check_items i CROSS JOIN inventory_check_sessions s ON s.id=i.session_id WHERE i.session_id IN (SELECT value FROM json_each(@ids)) AND i.state<>'unstarted'`, params },
]
/**
 * Handing a sent count back for a recount (owner, 29 Dec 2026): whoever may approve this task now or may issue tasks, while it waits. In ONE batch: every line of the counts sent for the task goes back to not
 * counted (the Undo of a Set takes a line back the same way), with the old figure and reason in its event; a waiting stock approval is rejected with the reason; the task is open again for whoever holds it.
 * No stock is written. Once stock was set from a count, in part too, nothing is taken back. An approval of the task racing this one loses or wins by the task's revision.
 */
export async function recountInventoryCheckTask(db: D1Compat, principal: InventoryCheckPrincipal, taskId: string, input: unknown) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  if (!canApproveInventoryCountTasks(actor) && !canIssueInventoryCountTasks(actor)) fail(403, 'inventory_check_recount_forbidden')
  const key = requestId(body.requestId), reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!reason || reason.length > 200) fail(400, 'inventory_check_invalid_note')
  const hash = await inventoryCheckDigest(JSON.stringify({ action: 'recount', task: taskId, reason }))
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { item: { id: taskId, branch_id: (await sessionRow(db, actor, taskId)).branch_id }, receipt: receiptResponse(existing, true), returned: [] as string[] }
  const task = await taskState(db, actor, taskId)
  if (!task) return fail(404, 'inventory_check_task_not_found')
  if (!canIssueInventoryCountTasks(actor) && !await mayApproveTaskNow(db, actor, taskId)) fail(403, 'inventory_check_recount_forbidden')
  if (task.status !== 'open') fail(409, 'inventory_check_recount_closed')
  if (task.approval_state !== 'waiting') fail(409, 'inventory_check_task_not_waiting')
  const approvals = await approvalsAvailable(db)
  const counts = await db.prepare(`SELECT s.id,s.approval_state,EXISTS(SELECT 1 FROM inventory_check_items i WHERE i.session_id=s.id AND i.state<>'unstarted') AS held ${TASK_SUBMISSIONS_SQL}`)
    .all<{ id: string; approval_state: string | null; held: number }>({ org: actor.organization_id, task: taskId })
  const all = JSON.stringify(counts.map(count => count.id)), sent = counts.filter(count => count.approval_state !== 'approved' && count.held).map(count => count.id)
  const setFrom = stockSetFromSql(approvals)
  if ((await db.prepare(`SELECT (${setFrom}) AS taken`).get<{ taken: number }>({ org: actor.organization_id, all }))?.taken) fail(409, 'inventory_check_recount_set')
  if (!sent.length) fail(409, 'inventory_check_recount_no_count')
  const now = new Date().toISOString(), name = actorSnapshot(actor)
  const params = { id: taskId, org: actor.organization_id, rev: task.revision, now, all, ids: JSON.stringify(sent), actorId: actor.id, actorName: name, reason, key, hash }
  const held = "session_id IN (SELECT value FROM json_each(@ids)) AND state<>'unstarted'"
  const statements: Statement[] = [
    guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @org AND status='open')`, 'inventory_check_recount_closed', params),
    guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @org AND approval_state='waiting' AND revision=@rev)`, 'inventory_check_task_not_waiting', params),
    ...(approvals ? [notBeingAppliedGuard(params)] : []),
    guard(`NOT (${setFrom})`, 'inventory_check_recount_set', params),
    ...takeBackStatements(approvals, params),
    { sql: `UPDATE inventory_check_items SET state='unstarted',counted_quantity=NULL,reason=NULL,updated_by=NULL,updated_at=NULL,revision=revision+1 WHERE ${held}`, params },
    { sql: `UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL,revision=revision+1,updated_at=@now WHERE organization_id IS @org AND id IN (SELECT value FROM json_each(@ids))`, params },
    { sql: `UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL,revision=revision+1,updated_at=@now WHERE id=@id AND organization_id IS @org AND status='open' AND approval_state='waiting' AND revision=@rev`, params },
    guard('changes()=1', 'inventory_check_task_not_waiting', {}),
    // Something must be left to count: a task that other counts alone complete stays as it is.
    guard(`EXISTS(SELECT 1 FROM inventory_check_sessions t CROSS JOIN inventory_check_items n ON n.session_id=t.id WHERE t.id=@id AND ${taskItemCountableSql('n')} AND NOT ${taskItemDoneSql('n', 't.branch_id', 't.started_at', '@org')})`, 'inventory_check_recount_nothing', params),
    eventStatement(actor, { sessionId: taskId, action: 'resume', key, hash, before: { status: 'open', revision: task.revision }, after: { status: 'open', revision: task.revision + 1, reopened: 1, cause: 'recount', note: reason, counts: sent }, result: { sessionRevision: task.revision + 1 }, now }),
  ]
  const saved = await commit(db, principal, actor, statements, key, hash)
  return { item: { id: taskId, branch_id: task.branch_id }, receipt: receiptResponse(saved.event, saved.replayed), returned: saved.replayed ? [] as string[] : sent }
}
/** The person who sent a count, if they may still work a task: they get the handed back count back. */
async function counterWhoMayWork(db: D1Compat, organization: number | null, userId: number): Promise<boolean> {
  const row = await db.prepare(`SELECT u.id,u.username,u.name,u.organization_id,u.role_id,u.permissions,u.is_active,r.code AS role_code,r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id=u.role_id WHERE u.id=@id AND u.organization_id IS @organization AND u.is_active=1 AND u.deleted_at IS NULL`).get<Actor>({ id: userId, organization })
  return !!row && canWorkInventoryCountTasks(row)
}
/**
 * Handing back a waiting count that no open task owns: the same right and rule as its approval, or the right to issue tasks. The count becomes an open task with the same products, picked up by the person who
 * counted, so every task screen serves it. The count keeps no numbers (they stand in its history) and drops off the list: closed_at NULL is what says so, as a count's scope cannot be rewritten.
 * A task elsewhere that this count had completed goes back to open. No stock is written, and a hand back is never refused for the cap of open tasks.
 */
export async function recountInventoryCheckCount(db: D1Compat, principal: InventoryCheckPrincipal, sessionId: string, input: unknown) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  if (!canApproveInventoryCountTasks(actor) && !canIssueInventoryCountTasks(actor)) fail(403, 'inventory_check_recount_forbidden')
  const key = requestId(body.requestId), reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!reason || reason.length > 200) fail(400, 'inventory_check_invalid_note')
  const hash = await inventoryCheckDigest(JSON.stringify({ action: 'recount-count', session: sessionId, reason }))
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { item: { id: existing.session_id, branch_id: (await sessionRow(db, actor, existing.session_id)).branch_id }, receipt: receiptResponse(existing, true), returned: [] as string[] }
  const session = await sessionRow(db, actor, sessionId)
  if (session.status !== 'closed' || session.approval_state !== 'waiting' || [TASK_MEMBERSHIP, PICKUP_MEMBERSHIP].includes(membershipOf(session))) fail(409, 'inventory_check_count_not_waiting')
  if (!canIssueInventoryCountTasks(actor) && !await mayApproveNow(db, actor, () => session.created_by === actor.id)) fail(403, 'inventory_check_recount_forbidden')
  const approvals = await approvalsAvailable(db)
  const ids = JSON.stringify([sessionId]), setFrom = stockSetFromSql(approvals)
  if ((await db.prepare(`SELECT (${setFrom}) AS taken`).get<{ taken: number }>({ org: actor.organization_id, all: ids }))?.taken) fail(409, 'inventory_check_count_recount_set')
  // Per product: is a figure of it under an approved task, has it been counted since, and does an open task already ask for it.
  const products = await db.prepare(`SELECT p.product,p.approved,p.newer,p.task,t.revision,t.approval_state,${OPEN_PICKUP_SQL('p.task', '@org')} AS picked FROM (
      SELECT i.product_id AS product, (${approvedRestSql('i')}) AS approved,
        EXISTS(SELECT 1 FROM inventory_check_items x INDEXED BY inventory_check_items_product_latest CROSS JOIN inventory_check_sessions xs ON xs.id=x.session_id
          WHERE x.product_id=i.product_id AND x.branch_id=i.branch_id AND x.updated_at>=i.updated_at AND x.session_id<>i.session_id AND ${finalCountSql('x', 'xs', '@org')}) AS newer,
        (SELECT t.id FROM ${taskOfItemSql('i')} AND t.status='open' ORDER BY t.started_at LIMIT 1) AS task
      FROM inventory_check_items i WHERE i.session_id=@id) p LEFT JOIN inventory_check_sessions t ON t.id=p.task`)
    .all<{ product: number; approved: number | null; newer: number; task: string | null; revision: number | null; approval_state: string | null; picked: number }>({ id: sessionId, org: actor.organization_id })
  if (products.some((row) => row.approved)) fail(409, 'inventory_check_count_task_approved')
  // A product counted since is not asked for again, and one an open task asks for stays with that task: never a second open task for it.
  const live = products.filter((row) => !row.newer), need = live.filter((row) => !row.task).map((row) => row.product), standing = live.find((row) => row.task)
  if (!need.length && !standing) fail(409, 'inventory_check_recount_nothing')
  const counterWorks = await counterWhoMayWork(db, actor.organization_id, session.created_by)
  const owner = parse(session.scope_json).task
  const now = new Date().toISOString(), name = actorSnapshot(actor), task = need.length ? crypto.randomUUID() : standing!.task!, pickup = crypto.randomUUID()
  const pickedUp = counterWorks && (need.length > 0 || !standing!.picked)
  // The reopen below moves a task that waits one revision on.
  const revision = need.length ? 0 : Number(standing!.revision) + (standing!.approval_state === 'waiting' ? 1 : 0)
  const params = { id: sessionId, org: actor.organization_id, rev: session.revision, now, all: ids, ids, actorId: actor.id, actorName: name, reason, key, hash,
    owner: typeof owner === 'string' ? owner : null, task, need: JSON.stringify(need), branchId: session.branch_id, title: session.title, counter: session.created_by,
    taskScope: JSON.stringify({ membership: TASK_MEMBERSHIP, selection: { kind: 'ids' } }), pickup, pickupScope: JSON.stringify({ membership: PICKUP_MEMBERSHIP, task }) }
  const waiting = "id=@id AND organization_id IS @org AND status='closed' AND approval_state='waiting' AND revision=@rev"
  const reopening = reopenTaskStatements()
  const reopen = reopenParams({ src: sessionId, undo: true, cause: 'resumed', organization: actor.organization_id, branchId: session.branch_id, actorId: actor.id, actorName: name, key, hash, now })
  const insertSession = `INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at)`
  const statements: Statement[] = [
    guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE ${waiting})`, 'inventory_check_count_not_waiting', params),
    guard(`NOT EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@owner AND organization_id IS @org AND status='open')`, 'inventory_check_task_open', params),
    ...(approvals ? [notBeingAppliedGuard(params)] : []),
    guard(`NOT (${setFrom})`, 'inventory_check_count_recount_set', params),
    guard(`NOT EXISTS(SELECT 1 FROM inventory_check_items i WHERE i.session_id=@id AND ${approvedRestSql('i')})`, 'inventory_check_count_task_approved', params),
    ...takeBackStatements(approvals, params),
    // updated_at stays until the reopen and the new task have read what the count covered.
    { sql: `UPDATE inventory_check_items SET state='unstarted',counted_quantity=NULL,reason=NULL,revision=revision+1 WHERE session_id=@id AND state<>'unstarted'`, params },
    ...reopening.statements.map(({ sql }) => ({ sql, params: reopen })),
    { sql: `UPDATE inventory_check_items SET updated_by=NULL,updated_at=NULL WHERE session_id=@id`, params },
    { sql: `UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL,closed_at=NULL,revision=revision+1,updated_at=@now WHERE ${waiting}`, params },
    guard('changes()=1', 'inventory_check_count_not_waiting', {}),
    ...(need.length ? [
      { sql: `${insertSession} VALUES(@task,@org,@branchId,@actorId,@title,'open',0,@taskScope,@now,@now)`, params },
      { sql: `INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json)
        SELECT @task,product_id,branch_id,product_snapshot_json,NULL,'{}' FROM inventory_check_items WHERE session_id=@id AND product_id IN (SELECT value FROM json_each(@need))`, params },
      guard(`EXISTS(SELECT 1 FROM inventory_check_items n WHERE n.session_id=@task AND ${taskItemCountableSql('n')})`, 'inventory_check_recount_nothing', params),
      eventStatement(actor, { sessionId: task, action: 'create', key: `${key}-task`, hash, before: null, after: { status: 'open', revision: 0, task: true }, result: { sessionRevision: 0 }, now }),
    ] : [guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@task AND organization_id IS @org AND status='open')`, 'inventory_check_count_not_waiting', params)]),
    ...(pickedUp ? [
      { sql: `${insertSession} VALUES(@pickup,@org,@branchId,@counter,@title,'open',0,@pickupScope,@now,@now)`, params },
      eventStatement(actor, { sessionId: pickup, action: 'create', key: `${key}-pickup`, hash, before: null, after: { status: 'open', revision: 0, members: 0, task }, result: { sessionRevision: 0 }, now }),
    ] : []),
    // The newest event of the task: the board reads why it is to be counted from it, and its receipt answers a repeat.
    eventStatement(actor, { sessionId: task, action: 'resume', key, hash, before: { status: 'open', revision }, after: { status: 'open', revision, reopened: 1, cause: 'recount', note: reason, counts: [sessionId] }, result: { sessionRevision: revision }, now }),
  ]
  const saved = await commit(db, principal, actor, statements, key, hash)
  return { item: { id: saved.event.session_id, branch_id: session.branch_id }, receipt: receiptResponse(saved.event, saved.replayed), returned: saved.replayed ? [] as string[] : [sessionId] }
}
/** Can anyone else in the organization approve a waiting task? Only then is a person kept from approving a task they counted; a sole approver must still be able to. */
/** Whether this person may approve the task now: the approve permission, and the own-count rule (a person who counted it is barred while another approver exists). One rule for the approve writer and the hand close of a waiting task. */
export async function mayApproveTaskNow(db: D1Compat, actor: Actor, taskId: string): Promise<boolean> {
  if (!canApproveInventoryCountTasks(actor)) return false
  return mayApproveNow(db, actor, async () => (await tasksCountedBy(db, { organization: actor.organization_id, actorId: actor.id, taskIds: [taskId] })).has(taskId))
}
/** THE approval rule of a task and of a count: the approve permission, and not a count the person made while another approver exists (an administrator is exempt). `counted` is read only for a holder. */
export async function mayApproveNow(db: D1Compat, actor: Actor, counted: () => boolean | Promise<boolean>): Promise<boolean> {
  if (!canApproveInventoryCountTasks(actor)) return false
  if (!ownCountBars(actor)) return true
  return !(await counted() && await anotherTaskApproverExists(db, actor))
}
async function taskIsComplete(db: D1Compat, actor: Actor, id: string): Promise<boolean> {
  const state = await readTaskLeftToCount(db, { organization: actor.organization_id, id })
  return state.countable > 0 && state.left === 0
}
export async function anotherTaskApproverExists(db: D1Compat, actor: Pick<Actor, 'id' | 'organization_id'>): Promise<boolean> {
  const people = await db.prepare(`SELECT u.id,u.username,u.name,u.organization_id,u.role_id,u.permissions,u.is_active,r.code AS role_code,r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id=u.role_id
    WHERE u.id<>@actorId AND u.organization_id IS @organization AND u.is_active=1 AND u.deleted_at IS NULL AND COALESCE(u.must_change_password,0)=0`)
    .all<Actor>({ actorId: actor.id, organization: actor.organization_id })
  return people.some(canApproveInventoryCountTasks)
}
/**
 * Approving a task that waits (owner, 4 Dec 2026): an administrator or a holder of inventory_check_approve closes it and the batch records who and when. It changes NO stock. The close event carries the figures
 * the task is closed with (taskCloseEventSql) and approved:1, so a later count taken back never reopens it (a person decided). The open pickup closes in the same batch. A person who counted the task is refused
 * while another approver exists (tasksCountedBy). Replays answer the stored receipt.
 */
export async function approveInventoryCheckTask(db: D1Compat, principal: InventoryCheckPrincipal, taskId: string, input: unknown) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  if (!canApproveInventoryCountTasks(actor)) fail(403, 'inventory_check_approve_required')
  const key = requestId(body.requestId), hash = await inventoryCheckDigest(JSON.stringify({ action: 'approve', task: taskId }))
  // What the approver saw: the newest count instant of the dialog's figures. A count of this task that arrived after it is refused (409) instead of being approved unseen.
  const seenAt = body.seenAt === undefined || body.seenAt === null ? null : typeof body.seenAt === 'string' && body.seenAt.length >= 10 && body.seenAt.length <= 40 ? body.seenAt : fail(400, 'inventory_check_invalid_request')
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { item: { id: taskId, branch_id: (await sessionRow(db, actor, taskId)).branch_id }, receipt: receiptResponse(existing, true), approved: true as const, replayed: true }
  const task = await taskState(db, actor, taskId)
  if (!task) return fail(404, 'inventory_check_task_not_found')
  if (task.status !== 'open' || (task.approval_state != null && task.approval_state !== 'waiting')) fail(409, 'inventory_check_task_not_waiting')
  const state = await readTaskLeftToCount(db, { organization: actor.organization_id, id: taskId })
  if (task.approval_state == null && (state.countable === 0 || state.left > 0)) fail(409, 'inventory_check_task_not_waiting')
  if (!await mayApproveTaskNow(db, actor, taskId)) fail(403, 'inventory_check_self_approval')
  if (state.countable === 0 || state.left > 0) {
    // Something to count again (a product came back while the task waited): the task returns to open, in its own batch under its own key (the approve key stays free), and the answer says why.
    const back = await inventoryCheckDigest(JSON.stringify({ action: 'approve-back', task: taskId, revision: task.revision })), backNow = new Date().toISOString()
    const backParams = { id: taskId, org: actor.organization_id, rev: task.revision, now: backNow }
    await commit(db, principal, actor, [
      guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @org AND status='open' AND approval_state='waiting' AND revision=@rev)`, 'inventory_check_conflict', backParams),
      { sql: `UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL,revision=revision+1,updated_at=@now WHERE id=@id AND organization_id IS @org AND status='open' AND approval_state='waiting' AND revision=@rev`, params: backParams },
      guard('changes()=1', 'inventory_check_conflict', {}),
      eventStatement(actor, { sessionId: taskId, action: 'resume', key: `${key}-back`, hash: back, before: { status: 'open', revision: task.revision }, after: { status: 'open', revision: task.revision + 1, reopened: 1, cause: 'resumed', by: null, waiting: 0 }, result: { sessionRevision: task.revision + 1 }, now: backNow }),
    ], `${key}-back`, back)
    fail(409, 'inventory_check_task_incomplete')
  }
  const now = new Date().toISOString(), name = actorSnapshot(actor)
  const params = { id: taskId, task: taskId, sessionId: taskId, org: actor.organization_id, actorId: actor.id, actorName: name, key, hash, now, seenAt,
    before: JSON.stringify({ status: 'open', revision: task.revision, approval_state: 'waiting' }), after: JSON.stringify({ status: 'closed', revision: task.revision + 1, approved: 1 }), result: JSON.stringify({ sessionRevision: task.revision + 1 }) }
  // A count with a stock approval is decided there: it is not approved with its task and waits for that decision.
  const noStockApproval = await approvalsAvailable(db) ? ' AND NOT EXISTS(SELECT 1 FROM inventory_check_approvals a WHERE a.session_id=inventory_check_sessions.id AND a.organization_id IS @org)' : ''
  const statements: Statement[] = [
    guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @org AND ${kindOf('inventory_check_sessions')}='${TASK_MEMBERSHIP}' AND status='open' AND (approval_state='waiting' OR approval_state IS NULL) AND NOT ${taskLeftSql('inventory_check_sessions')})`, 'inventory_check_task_incomplete', params),
    guard(`@seenAt IS NULL OR NOT EXISTS(SELECT 1 FROM inventory_check_sessions INDEXED BY inventory_check_sessions_kind_task WHERE organization_id IS @org AND ${kindOf('inventory_check_sessions')}='submission' AND ${taskOf('inventory_check_sessions')}=@task
      AND approval_state='waiting' AND updated_at>@seenAt)`, 'inventory_check_task_counts_changed', params),
    { sql: taskCloseEventSql(), params },
    ...closePickupsStatements().map(({ sql }) => ({ sql, params })),
    { sql: `UPDATE inventory_check_sessions SET status='closed',approval_state='approved',approved_by=@actorId,approved_by_name=@actorName,approved_at=@now,revision=revision+1,updated_at=@now,closed_at=@now
      WHERE id=@id AND organization_id IS @org AND status='open' AND (approval_state='waiting' OR approval_state IS NULL)`, params },
    guard('changes()=1', 'inventory_check_task_not_waiting', {}),
    // The task's own submissions wait too (born waiting); this approval is theirs: same approver, same moment. A count made outside the task is not named by it and keeps waiting.
    { sql: `UPDATE inventory_check_sessions INDEXED BY inventory_check_sessions_kind_task SET approval_state='approved',approved_by=@actorId,approved_by_name=@actorName,approved_at=@now,revision=revision+1,updated_at=@now
      WHERE organization_id IS @org AND ${kindOf('inventory_check_sessions')}='submission' AND ${taskOf('inventory_check_sessions')}=@task AND approval_state='waiting'${noStockApproval}`, params },
  ]
  const saved = await commit(db, principal, actor, statements, key, hash)
  return { item: { id: taskId, branch_id: task.branch_id }, receipt: receiptResponse(saved.event, saved.replayed), approved: true as const, ...(saved.replayed ? { replayed: true } : {}) }
}
/**
 * Approving a submitted count that no open task owns (owner, 10 Dec 2026: every count waits for a person to check the counted figures): the same rule and the same shape as approving a task, on the count's own session row.
 * It changes NO stock (the screen's second step sets stock through the Set quantity path). A submission that names a task is approved by that task's approval; only after the task is no longer open (closed by hand
 * before it was complete) is it approved here. Replays answer the stored receipt; a second approval, or an approval of a count that was never waiting, is refused 409 inventory_check_count_not_waiting.
 */
export async function approveInventoryCheckCount(db: D1Compat, principal: InventoryCheckPrincipal, sessionId: string, input: unknown) {
  const body = object(input), actor = await currentInventoryCheckActor(db, principal); await schemaReady(db)
  if (!canApproveInventoryCountTasks(actor)) fail(403, 'inventory_check_approve_required')
  const key = requestId(body.requestId), hash = await inventoryCheckDigest(JSON.stringify({ action: 'approve-count', session: sessionId }))
  // The revision the dialog opened with. Present and different from the stored one: the count changed since the approver looked, so nothing is written (409). Absent: approved as before.
  const expectedRevision = body.expectedRevision === undefined || body.expectedRevision === null ? null : Number.isInteger(body.expectedRevision) && (body.expectedRevision as number) >= 0 ? body.expectedRevision as number : fail(400, 'inventory_check_invalid_request')
  const existing = await receipt(db, actor, key, hash)
  if (existing) return { item: { id: sessionId, branch_id: (await sessionRow(db, actor, sessionId)).branch_id }, receipt: receiptResponse(existing, true), approved: true as const, replayed: true }
  const session = await sessionRow(db, actor, sessionId)
  const kind = membershipOf(session)
  if (session.status !== 'closed' || session.approval_state !== 'waiting' || [TASK_MEMBERSHIP, PICKUP_MEMBERSHIP].includes(kind)) fail(409, 'inventory_check_count_not_waiting')
  if (expectedRevision !== null && expectedRevision !== session.revision) fail(409, 'inventory_check_count_changed')
  if (!await mayApproveNow(db, actor, () => session.created_by === actor.id)) fail(403, 'inventory_check_self_approval')
  const task = parse(session.scope_json).task
  const now = new Date().toISOString(), name = actorSnapshot(actor)
  const params = { id: sessionId, org: actor.organization_id, task: typeof task === 'string' ? task : null, actorId: actor.id, actorName: name, key, hash, now, rev: session.revision, expected: expectedRevision }
  // A count with a stock approval, in any state, is decided there: marked approved beside it, the two would say different things.
  const noStockApproval = await approvalsAvailable(db) ? ' AND NOT EXISTS(SELECT 1 FROM inventory_check_approvals a WHERE a.session_id=@id AND a.organization_id IS @org)' : ''
  const statements: Statement[] = [
    guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @org AND status='closed' AND approval_state='waiting')${noStockApproval}`, 'inventory_check_count_not_waiting', params),
    guard(`@expected IS NULL OR EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @org AND revision=@expected)`, 'inventory_check_count_changed', params),
    guard(`EXISTS(SELECT 1 FROM inventory_check_sessions WHERE id=@id AND organization_id IS @org AND status='closed' AND approval_state='waiting' AND revision=@rev)`, 'inventory_check_count_not_waiting', params),
    guard(`NOT EXISTS(SELECT 1 FROM inventory_check_sessions t WHERE t.id=@task AND t.organization_id IS @org AND t.status='open')`, 'inventory_check_task_open', params),
    { sql: `UPDATE inventory_check_sessions SET approval_state='approved',approved_by=@actorId,approved_by_name=@actorName,approved_at=@now,revision=revision+1,updated_at=@now
      WHERE id=@id AND organization_id IS @org AND status='closed' AND approval_state='waiting' AND revision=@rev`, params },
    guard('changes()=1', 'inventory_check_count_not_waiting', {}),
    eventStatement(actor, { sessionId, action: 'observe', key, hash, before: { status: 'closed', revision: session.revision, approval_state: 'waiting' }, after: { status: 'closed', revision: session.revision + 1, approved: 1 }, result: { sessionRevision: session.revision + 1 }, now }),
  ]
  const saved = await commit(db, principal, actor, statements, key, hash)
  return { item: { id: sessionId, branch_id: session.branch_id }, receipt: receiptResponse(saved.event, saved.replayed), approved: true as const, ...(saved.replayed ? { replayed: true } : {}) }
}
