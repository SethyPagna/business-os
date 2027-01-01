import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { requireAuth, type SessionUser } from '../lib/auth'
import { actorSnapshot } from '../lib/actorSnapshot'
import { getDb } from '../lib/db'
import { loadLowStockConfig, resolveLowStockConfig } from '../lib/lowStockSettings'
import { readSwitch, readSwitchMemoMs } from '../lib/readSwitches'
import type { Env } from '../index'
import { decideInventoryCheckApproval, decideInventoryCheckLine, type ApprovalDecided } from '../lib/inventoryCheckApprovals'
import { getPlanLimits } from '../lib/planTier'
import { getInventoryCheckTaskLimits } from '../lib/inventoryCheckTaskLimits'
import type { ReviewAlertEvent, ReviewAlertHook } from '../lib/reviewAlert'
import type { InventoryContext } from './inventory'
import type { StockInCommitLine } from './stockInCommit'
import { bumpVersions, cacheIdentity, cachedJsonResponse, getVersionWithFallback, getVersionsWithFallback } from '../lib/cache'
import { stockVisibleProductSql } from '../lib/productStockGuard'
import { canApproveInventoryCounts, canApproveInventoryCountTasks, ownCountBars, canIssueInventoryCountTasks, canWorkInventoryCountTasks, getInventoryCheckAccess, INVENTORY_CHECK_MAX_BOARD_BRANCHES, InventoryCheckQueryError, pickedBranchIds } from '../lib/inventoryCheckAccess'
import { unitsForViewer } from '../lib/countSpread'
import { icTasksNamespace, readTaskCountedUnits, readTaskDetails, readTaskProducts, readTaskRow, readTaskRows, tasksCountedBy, type TaskBoardFilter, type TaskRow } from '../lib/inventoryCheckTasks'
import { canonicalProductsRequest, checkStateRestriction, inventoryChecksVersion, LIST_MAX_PAGE_SIZE, planInventoryList, projectInventoryList, readBranchCheckStateSets, readCheckSummary, type CheckStateSets } from '../lib/inventoryCheckList'
import { parseOverlayIds, readInventoryOverlay } from '../lib/inventoryCheckOverlay'
import { availableGroupings, buildGroupingBlock, type GroupingBlock } from '../lib/inventoryCheckGrouping'
import type { FamilyGroupTotals } from '../lib/familyPagination'
import { readInventoryCheckLots, readInventoryCheckSetLine } from '../lib/inventoryCheckLots'
import { parseSalesFiguresQuery, readSalesFigures } from '../lib/inventoryCheckSalesFigures'
import { getActionTier } from '../lib/permissions'
import { attachLotRows, readProductSearchList } from './products'
import { anotherTaskApproverExists, approveInventoryCheckCount, approveInventoryCheckTask, approvalsAvailable, readInventoryCheckSessionUnits, createInventoryCheckLotSubmission, createInventoryCheckSession, createInventoryCheckSubmission, lotLinesAvailable, getInventoryCheckSession, inventoryCheckDigest, inventoryCheckSessionHistory,
  InventoryCheckSessionError, listInventoryCheckSessions, patchInventoryCheckObservation, patchInventoryCheckSession, pickupInventoryCheckTask, recountInventoryCheckCount, recountInventoryCheckTask, releaseInventoryCheckTask, REPLACED_NOTE,
  taskBoardFilter, type InventoryCheckPickupTask } from '../lib/inventoryCheckSessions'

// A global hook, not an import: the alert module is installed by index.ts, many tests load this route alone, and an absent hook is a no-op
// (the same contract as lib/reviewGate.ts). The Telegram alert is sent after the write it announces committed, never on a replay or a refusal.
const reviewAlertHook = (): ReviewAlertHook | undefined =>
  (globalThis as unknown as Record<symbol, ReviewAlertHook | undefined>)[Symbol.for('business-os.review-alert.v1')]
// `system`: no person decided (an approval every line of which a newer count replaced), so no "By" row is sent.
// `by`: the person who decided, when it is not the caller (an approval ended by a submission after the approver's own rejected lines: it is that approver's decision, not the submitter's).
const announceCount = (env: Env, user: SessionUser, event: Pick<ReviewAlertEvent, 'kind' | 'reason' | 'summary'> & { sessionId: string; system?: true; by?: string }): Promise<void> =>
  Promise.resolve(reviewAlertHook()?.announce(env, {
    kind: event.kind, by: event.kind === 'created' || event.system ? undefined : event.by ?? actorSnapshot(user), reason: event.reason ?? null, ...(event.summary ? { summary: event.summary } : {}),
    row: { section: 'inventory_checks', action_type: 'approve', entity_type: 'count', entity_id: event.sessionId, payload_json: '{}', requested_by_name: event.kind === 'created' ? actorSnapshot(user) : null },
  }))

// A count task's alert (lib/reviewAlert.ts): `waiting` = this write completed it (its answer's closedTasks, empty for a replay), `approved` = the approve writer committed it (not a replay). Nothing is read here.
const announceTask = (env: Env, user: SessionUser, kind: 'created' | 'approved', taskId: string): Promise<void> =>
  Promise.resolve(reviewAlertHook()?.announce(env, { kind, by: kind === 'approved' ? actorSnapshot(user) : undefined,
    row: { section: 'inventory_checks', action_type: 'approve', entity_type: 'task', entity_id: taskId, payload_json: '{}', requested_by_name: kind === 'created' ? actorSnapshot(user) : null } }))
const announceWaitingTasks = async (c: Context<{ Bindings: Env; Variables: IcVariables }>, result: { closedTasks?: string[] }): Promise<void> => {
  for (const taskId of result.closedTasks ?? []) await announceTask(c.env, c.get('user'), 'created', taskId)
}

// The write committed but the cache version that keeps the check-state sets honest could not be advanced. The answer says so (the page shows 'saved, refresh'), and keeps outcome 'unknown'
// so the page keeps its frozen request: a retry replays the stored receipt and tries the bump again.
const SAVED_REFRESH_CODE = 'inventory_check_saved_refresh'
// icBoard: this writer can change a figure of the task board (see the table at the board's reader); icBranch: the branch whose board it moved, read from the writer's own answer. Both are set by the handler, read by the bump below.
type IcVariables = { user: SessionUser; icBoard?: true; icBranch?: number }
const app = new Hono<{ Bindings: Env; Variables: IcVariables }>()
app.use('*', requireAuth)
app.use('*', async (c, next) => { c.header('Cache-Control','private, no-store'); await next() })
app.onError((error,c) => {
  const status = error instanceof InventoryCheckSessionError ? error.status : 'status' in error && typeof error.status === 'number' && [400,403,409,503].includes(error.status) ? error.status as 400|403|409|503 : 503
  const own = 'code' in error && typeof error.code === 'string' ? error.code : 'inventory_check_unavailable'
  // The other backend's error has a driver code this page does not know.
  if (error.name === 'SqlError' && own === 'quota_blocked') return c.json({ code: 'database_usage_limit', error: 'Database limit reached. Nothing can be saved.' }, 503)
  const code = error.name !== 'SqlError' ? own : own === 'outcome_unknown' ? 'inventory_check_outcome_unknown' : 'inventory_check_unavailable'
  const details = error instanceof InventoryCheckSessionError && error.details ? error.details : error instanceof InventoryCheckQueryError ? { parameter: error.parameter } : {}
  return c.json({ ...details, error: code, code, ...(code === 'inventory_check_outcome_unknown' || code === SAVED_REFRESH_CODE ? { outcome: 'unknown' } : {}) }, status)
})
/**
 * THE WRITERS OF THE TASK BOARD (P2.3/P2.4). The board (GET /tasks and the pickup rows of GET /sessions) is cached on ic_tasks:<branch> and the products version. A writer that calls boardWrites/boardBranch moves the namespace of the branch its answer
 * names, in the one awaited bump of the middleware above. They are exactly the writers that change what the Tasks page shows: a count made final (a submission, the close of a count session), a count taken back (the
 * resume of one), a task issued, picked up, released or closed, and what the page lists beside the board: a new open count, a count approval, the decision that ends a stock approval. NOT marked: an observation
 * (an open session's count is not final). The Sets that close a difference and their Undo, Redo and Revert are in routes/inventory.ts, routes/batches.ts and lib/stockLotAdjustment.ts.
 * Pinned by test-inventory-check-tasks-board-version-pure.cjs.
 */
type BoardContext = Context<{ Bindings: Env; Variables: IcVariables }>
/** Before the writer runs: it can change the board (so a 5xx answer, whose branch is unknown, still moves the board's key). */
const boardWrites = (c: BoardContext): void => { c.set('icBoard', true) }
/** After it answered: the branch of the session its answer names, whose board it moved. */
function boardBranch<T extends { item?: { branch_id?: number } }>(c: BoardContext, result: T): T {
  const branch = Number(result.item?.branch_id)
  if (Number.isSafeInteger(branch) && branch > 0) c.set('icBranch', branch)
  return result
}
/**
 * The alert an approval's end sends, once and only when it ends (never per line). A close that applied nothing reads as a rejection (the reason is its note or "Closed"); one that applied something reads as
 * an approval. When the approver rejected lines, the alert says how many lines were applied and how many were rejected.
 */
const approvalAnnouncer = (c: Context<{ Bindings: Env; Variables: IcVariables }>): ApprovalDecided => ({ decision, sessionId, note, applied, rejectedLines }) => {
  if (decision === 'replaced') return announceCount(c.env, c.get('user'), { kind: 'rejected', sessionId, reason: REPLACED_NOTE, system: true })
  const rejected = decision === 'reject' || (decision === 'close' && !applied)
  return announceCount(c.env, c.get('user'), { kind: rejected ? 'rejected' : 'approved', sessionId, reason: rejected ? note ?? (decision === 'close' ? 'Closed' : null) : null,
    ...(rejectedLines ? { summary: { applied: applied ?? 0, rejected: rejectedLines } } : {}) })
}
/** ic_fix_stock counts as ON only once migration 0286 is applied: with the switch on and the table missing every count would fail, so it answers exactly as OFF. */
const fixStockOn = async (c: Context<{ Bindings: Env; Variables: IcVariables }>): Promise<boolean> => await readSwitch(c.env, 'ic_fix_stock') && await approvalsAvailable(getDb(c.env))
/** ic_lot_counts counts as ON only once migration 0294 is applied: with the switch on and the table missing every lot count would fail, so it answers exactly as OFF. */
const lotCountsOn = async (c: Context<{ Bindings: Env; Variables: IcVariables }>): Promise<boolean> => await readSwitch(c.env, 'ic_lot_counts') && await lotLinesAvailable(getDb(c.env), readSwitchMemoMs(c.env))
async function principal(c: Context<{ Bindings: Env; Variables: IcVariables }>) {
  const token = getCookie(c, 'bos_session')
  if (!token) throw new InventoryCheckSessionError(401,'invalid_session')
  return { id: c.get('user').id, tokenHash: await inventoryCheckDigest(token) }
}
// Every Inventory Check writer moves the inventory_checks version, AWAITED before the answer leaves (the check-state sets and every restricted list key on it). Only a
// request that wrote or may have written: a refusal before the write (4xx) moves nothing. The bump does NOT depend on ic_wired: a write made while the switch is OFF must still move
// the version, because the sets and the restricted rankings cached while it was ON live productListCacheSeconds (an hour on Free) and a flip back ON would otherwise serve them
// stale (test-read-switches-bump-outside-pure: a bump inside a switched block is a violation). The bump is a cache-version write, not a D1 statement: the write's statements are what they were.
app.use('*', async (c, next) => {
  await next()
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return
  const status = c.res.status
  if (status >= 400 && status < 500) return
  // ON, a bump that did not land fails the write's answer (its outcome is unknown to the caller, and a stale set must never be served as fresh). OFF, nothing is being served from these
  // versions right now, so an unreachable cache store must not turn a committed Inventory Check write into an error: the failure is logged and the next flip ON starts from a bumped version
  // anyway (the version is also moved by every later writer).
  const wired = await readSwitch(c.env, 'ic_wired')
  // P2.3/P2.4: a writer that can change a figure of the task board also moves the board's own version for ITS branch, in this same awaited call (a KV write, no D1 statement). A writer that answered 5xx may have
  // written and its branch is not known (its answer carries none): it moves 'products', which the board also keys on, so the board is never served stale, and a replay of the request moves the branch's own.
  const board = c.get('icBoard') ? [c.get('icBranch') ? icTasksNamespace(c.get('icBranch') as number) : 'products'] : []
  try { await bumpVersions(c.env, ['inventory_checks', ...board]) } catch (error) {
    // Only an answer that said the write was made (below 400) becomes 'saved, refresh'. A writer that itself answered 5xx may not have committed anything: it keeps its own answer
    // (a D1 failure, outcome unknown) and the bump failure is only logged, so 'Saved' is never claimed over a failed write.
    if (wired && status < 400) throw new InventoryCheckSessionError(503, SAVED_REFRESH_CODE)
    console.error(`[inventory_checks] version not advanced (ic_wired ${wired ? 'ON' : 'OFF'}, writer answered ${status})`, error)
  }
})

// ---- ic_wired: the Inventory Check list and overlay over the shared Products reader (INV-A S4a) ----------------------------------------------------------
// Both answer 404 while the switch is OFF (the page keeps its old path). /list is GET /api/products/search for the scope plus the viewer's grants; /overlay is the
// only other read Inventory makes, scoped to a window of ids. See lib/inventoryCheckList.ts and lib/inventoryCheckOverlay.ts.
type IcContext = Context<{ Bindings: Env; Variables: IcVariables }>
const notWired = (c: IcContext) => c.json({ error: 'not_found', code: 'not_found' }, 404)
const singleValued = (c: IcContext): void => {
  for (const [key, values] of Object.entries(c.req.queries())) if (values.length !== 1) throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', key)
}
// The two answers a page needs beside its rows, built once for /list and /overlay: the same grants decide them in both. The counts are the check-state sets (Inventory Check tables only, cached by the
// inventory_checks version), never a stock read.
const fixStockCapabilities = (user: SessionUser) => ({ fixStock: true, approveCounts: getActionTier(user, 'inventory', 'adjust') === 'full' && canApproveInventoryCounts(user) })
// ic_lot_counts: counts are typed per received date; a holder of Full stock-adjust who sees stock may also Set a received date or the branch total straight from the row.
// lotLinesPerSubmission: the most received-date lines one submission may carry (the plan's number); the page sends what fits and keeps the rest, so a normal page is never refused.
// The submission caps are sent whenever the server will enforce them: ic_lot_counts ON, or the wired page (ic_wired) whose every submission, plain lines included, goes through the lot writer and its caps (POST /submissions).
// productsPerSubmission is the JavaScript budget of one request (Free: 10 ms), lotLinesPerSubmission the written rows. The page splits a submission by both.
// groupings: the groupBy values the list can answer (category only with the category field); a client sends groupBy only for a name listed here.
const capabilitiesOf = (user: SessionUser, fixStock: boolean, lotCounts: boolean, stockField: boolean, caps: { lines: number; products: number } | null, groupings: string[]) => {
  return { ...(fixStock ? fixStockCapabilities(user) : {}), ...(lotCounts ? { lotCounts: true as const, ...(stockField && getActionTier(user, 'inventory', 'adjust') === 'full' ? { directSet: true as const } : {}) } : {}),
    ...(caps ? { lotLinesPerSubmission: caps.lines, productsPerSubmission: caps.products } : {}), groupings }
}
const submissionCaps = async (c: Context<{ Bindings: Env; Variables: IcVariables }>, lotCounts: boolean) => {
  if (!lotCounts && !await lotLinesAvailable(getDb(c.env), readSwitchMemoMs(c.env))) return null
  const limits = getPlanLimits(c.env)
  return { lines: limits.inventoryCheckLotLinesPerSubmission, products: limits.inventoryCheckProductsPerSubmission }
}
// The summary (lib/inventoryCheckList.ts readCheckSummary) is ONE object, the same from /list (when the request names a branch) and /overlay (always): counts of product rows, total, not_checked, the date chips and,
// with Fix stock, pending. tooLarge: more checked products than inventoryCheckFilterMaxIds, so there are no counts and no days to give: it says `{ tooLarge: true }` instead of vanishing, and a page that holds
// chips from an earlier answer clears them. The check-state filters are refused (503) while it holds.
// The countable products of one task (count tasks): its identity and product ids, read once per inventory_checks version and products version (a task's items never change; the version moves whenever the task closes or is counted, and a deactivation, merge or header moves the products version).
type TaskProducts = { branchId: number; status: 'open' | 'closed'; startedAt: string; productIds: number[] }
async function readTaskCached(c: IcContext, taskId: string): Promise<TaskProducts | null> {
  const [version, productsVersion] = await Promise.all([inventoryChecksVersion(c.env), getVersionWithFallback(c.env, 'products')])
  return cachedJsonResponse(new Request(`https://ic.invalid/__bos/ic-task?id=${encodeURIComponent(taskId)}&order=1`, { method: 'GET' }), c.executionCtx, `ict:${version}:${productsVersion}`, getPlanLimits(c.env).productListCacheSeconds,
    () => readTaskProducts(getDb(c.env), { organization: c.get('user').organization_id ?? null, taskId }), cacheIdentity(c))
}
// idsOnly: the caller wants the ids of the rows (the filter of a task being issued), not the rows: no received dates, no tagged lots and no summary are read for them.
type ListExtra = { task?: TaskProducts & { id: string }; idsOnly?: boolean }
type ListPageAnswer = Record<string, unknown> & { items?: Array<{ id: number; is_group?: number | boolean }>; total?: number }
async function readListPage(c: IcContext, rawQuery: Record<string, string>, extra: ListExtra = {}): Promise<ListPageAnswer> {
  const user = c.get('user'), db = getDb(c.env)
  const access = getInventoryCheckAccess(user)
  // Counts waiting for approval are known only to a viewer who may see stock, and only while ic_fix_stock is on (migration 0286 applied): the same rule as the old list.
  const fixStock = access.fields.stock && await fixStockOn(c)
  const plan = planInventoryList(user, rawQuery, { pendingAvailable: fixStock, maxIds: getPlanLimits(c.env).inventoryOverlayMaxRows })
  const productsQuery = { ...plan.productsQuery }
  let codeHit: number | null = null
  if (plan.codeLookup) {
    // A viewer without the barcode field finds a product by its WHOLE code only: an exact hit is read by id, anything else is searched by name.
    // Only a product the list itself may show (active, or still holding stock): a retired product that happens to share the code must not capture the search.
    const hit = await db.prepare(`SELECT p.id FROM products p WHERE (p.barcode = @code OR p.sku = @code) AND ${stockVisibleProductSql('p', false)} LIMIT 2`).all<{ id: number }>({ code: plan.codeLookup })
    if (hit.length === 1) { delete productsQuery.query; delete productsQuery.searchFields; productsQuery.ids = String(hit[0].id); productsQuery.page = '1'; productsQuery.pageSize = '1'; codeHit = Number(hit[0].id) }
  }
  let sets: CheckStateSets[] | null = null
  let setsVersion = ''
  if (plan.branchIds.length && (plan.checkState || plan.checkedOn)) ({ sets, version: setsVersion } = await readBranchCheckStateSets(c, plan.branchIds, fixStock))
  let restriction: { restrictIdsJson?: string; excludeIdsJson?: string } = (plan.checkState || plan.checkedOn) && sets ? checkStateRestriction(plan.checkState, sets, plan.checkedOn) : {}
  // taskId: the list is restricted to the task's products, built like the check-state restriction (and intersected with it when both are asked: a task's Differs, a task's Not checked).
  if (extra.task) {
    let ids = new Set(extra.task.productIds)
    if (restriction.restrictIdsJson !== undefined) { const keep = new Set(JSON.parse(restriction.restrictIdsJson) as number[]); ids = new Set([...ids].filter((id) => keep.has(id))) }
    if (restriction.excludeIdsJson !== undefined) { const drop = new Set(JSON.parse(restriction.excludeIdsJson) as number[]); ids = new Set([...ids].filter((id) => !drop.has(id))) }
    restriction = { restrictIdsJson: JSON.stringify([...ids]) }
  }
  // idsOnly with no restriction of its own (a filter being issued): read leaf-only. An exclusion of no ids is the check lists' own restriction and leaves family headers out of the rows; the reader's leafOnly option lets a
  // family still qualify through its header under a typed search (the plain list shows that family), so the children a search finds through their header are issued, and a page holds only families with a product in them
  // (the page bound counts products). The key carries `leaf`, so the page never shares an entry with the plain list.
  const leafOnly = Boolean(extra.idsOnly) && restriction.restrictIdsJson === undefined && restriction.excludeIdsJson === undefined
  if (leafOnly) restriction = { excludeIdsJson: '[]' }
  // The shared cache key is the canonical request. A grouped read never takes a by-id read (its ranking needs the keyed page read): an exact code hit becomes a restriction to that id, and the key keeps the id.
  const keyRequest = canonicalProductsRequest(productsQuery)
  if (plan.grouping && codeHit !== null) {
    delete productsQuery.ids
    const kept: number[] = restriction.restrictIdsJson === undefined ? [codeHit] : (JSON.parse(restriction.restrictIdsJson) as number[]).filter((id) => Number(id) === codeHit)
    restriction = { ...restriction, restrictIdsJson: JSON.stringify(kept) }
  }
  const grouping = plan.grouping ? { by: plan.grouping === 'checked' && plan.branchIds.length > 1 ? 'checked_chosen' as const : plan.grouping, checkOrg: user.organization_id ?? null } : undefined
  const include = new Set<string>(extra.idsOnly ? [] : [...access.fields.stock ? ['tagged_lots'] : [], ...access.fields.received ? ['lots'] : []])
  // A grouped list keys on the inventory_checks version even with no check state: the checked grouping orders by the checks themselves.
  // A task's list does NOT key on it (P2.6): its restricted id set is the task's items (immutable) filtered by countability, which moves only with the products version the reader's base key already holds, and its page is keyed by
  // ic_set=task:<id>. The count-dependent parts keep their own version: the check state and the day (setsVersion) and the grouping by count. The task's status beside the page is read live (readTaskCached), outside the cached payload.
  const groupedVersion = grouping && !setsVersion ? await inventoryChecksVersion(c.env) : setsVersion
  // The cached page is keyed by the restriction's own name: the state (Pending without the right to see it is an empty set of its own: it must not share a cached page with the admin's real Pending set)
  // and the day, so a page of one day never serves another.
  const stateKey = plan.checkState && !fixStock ? plan.checkState.split(',').map((word) => word === 'pending' ? 'pending_unavailable' : word).join(',') : plan.checkState ?? ''
  const setKey = [stateKey, plan.checkedOn ? `day:${plan.checkedOn}` : '', extra.task ? `task:${extra.task.id}` : '', leafOnly ? 'leaf' : ''].filter(Boolean).join('|')
  const { groups, ...payload } = await readProductSearchList(c, productsQuery, { include, keyRequest, ...restriction, ...(leafOnly ? { leafOnly: true } : {}), ...(extra.idsOnly ? { idsOnly: true } : {}), ...(grouping ? { grouping } : {}),
    ...(setKey ? { setKey } : codeHit !== null && grouping ? { setKey: 'code' } : {}),
    ...(plan.checkState || plan.checkedOn || grouping ? { setVersion: groupedVersion } : {}), lotsAdmitted: access.fields.received && !extra.idsOnly, taggedLotsAdmitted: access.fields.stock && !extra.idsOnly }) as Awaited<ReturnType<typeof readProductSearchList>> & { groups?: FamilyGroupTotals[] }
  // idsOnly (a filter being issued, resolveTaskFilters) reads the ids, whether a row is a family header and the total, nothing else (P2.7): the answer is the reader's page as it is, with none of the capability reads, the
  // projection, the grouping block or the summary a screen needs. Each is JavaScript and calls an issue by filter cannot afford on Free (10 ms, 50 calls).
  if (extra.idsOnly) return { items: ((payload as { items?: unknown }).items ?? []) as ListPageAnswer['items'], total: Number((payload as { total?: unknown }).total ?? 0) }
  const lotCounts = await lotCountsOn(c)
  const capabilities = capabilitiesOf(user, fixStock, lotCounts, access.fields.stock, await submissionCaps(c, lotCounts), availableGroupings(access.fields))
  const productsPage = getActionTier(user, 'products', 'view') !== 'none'
  const projection = projectInventoryList(payload as Record<string, unknown>, user, access, productsPage)
  const { body } = projection
  // Grouped rows carry group_key and come in the grouping order: they are never the Products page's own rows.
  const projected = plan.grouping ? true : projection.projected
  const groupingBlock: GroupingBlock | undefined = plan.grouping
    ? buildGroupingBlock(plan.grouping, groups ?? [], body.items as Array<Record<string, unknown>>, (Number(productsQuery.page) - 1) * Number(productsQuery.pageSize), Number(productsQuery.pageSize)) : undefined
  // The counts are the branch-wide figures of the unfiltered list, whatever this page is filtered to (several branches: their sums); a request that names no branch has none.
  const summary = plan.branchIds.length && plan.wantSummary ? await readCheckSummary(c, plan.branchIds, fixStock, sets ? { sets, version: setsVersion } : undefined) : null
  // window_pages: how many pages (this one and the ones ahead) the page may read in one window; the ranking behind them is shared (catalog_ranked_scope), so a window costs rows, not rankings.
  return { ...body, wired: true, projected, window_pages: getPlanLimits(c.env).catalogListWindowPages, overlay_ids: getPlanLimits(c.env).inventoryOverlayMaxRows, ...(groupingBlock ? { grouping: groupingBlock } : {}), ...(summary ? { summary } : {}),
    ...(extra.task ? { task: { id: extra.task.id, status: extra.task.status, total: extra.task.productIds.length } } : {}), capabilities }
}
app.get('/list', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  singleValued(c)
  const { taskId, ...query } = c.req.query()
  if (taskId === undefined) return c.json(await readListPage(c, query))
  // A task's list: only for a viewer who may see tasks, at the task's own branch, and not beside an id list.
  const user = c.get('user')
  if (!canWorkInventoryCountTasks(user) && !canIssueInventoryCountTasks(user)) throw new InventoryCheckQueryError(403, 'inventory_check_tasks_required', 'taskId')
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId) || query.ids !== undefined) throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', query.ids !== undefined ? 'ids' : 'taskId')
  const task = await readTaskCached(c, taskId)
  if (!task) throw new InventoryCheckSessionError(404, 'inventory_check_task_not_found')
  if (query.branchId !== String(task.branchId)) throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', 'branchId')
  return c.json(await readListPage(c, query, { task: { ...task, id: taskId } }))
})
// The optional sales columns of the list (A104, A105): one read for the products of the page on screen, over the one ledger read of the old list (attachInventoryProductMetrics). Cost keys need the cost grant.
app.get('/sales-figures', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  singleValued(c)
  const access = getInventoryCheckAccess(c.get('user'))
  if (!access.canView) throw new InventoryCheckQueryError(403, 'inventory_check_view_required', '')
  if (!access.fields.sales) throw new InventoryCheckQueryError(403, 'inventory_check_field_hidden', 'sales')
  const request = parseSalesFiguresQuery(c.req.query(), getPlanLimits(c.env).inventoryCheckSalesFigureMaxIds)
  return c.json(await readSalesFigures(getDb(c.env), request, access.fields.cost))
})
app.get('/overlay', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  singleValued(c)
  const user = c.get('user')
  const access = getInventoryCheckAccess(user)
  if (!access.canView) throw new InventoryCheckQueryError(403, 'inventory_check_view_required', '')
  const branchIds = pickedBranchIds(c.req.query('branchId'))
  if (!branchIds.length) throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', 'branchId')
  const ids = parseOverlayIds(c.req.query('ids'), c.env)
  // A page whose rows come from Products' store has no /list answer, so the overlay carries the strip's counts and the Fix stock capability, computed as /list computes them (summary=0 leaves the counts out, as on /list).
  const fixStock = access.fields.stock && await fixStockOn(c)
  const wantSummary = c.req.query('summary') !== '0'
  const lotCounts = await lotCountsOn(c)
  const wantLots = c.req.query('lots') === '1' && access.fields.received
  const populationToken: { token?: string | null } = {}
  const [items, withLots] = await Promise.all([
    readInventoryOverlay(c.env, user, { branchId: branchIds, ids, pendingAvailable: fixStock, lotLines: lotCounts, ...(wantSummary ? { populationToken } : {}) }),
    // Received dates for the same ids, for a screen whose shared store does not hold them: the same reader as the list (a first read, not a second).
    wantLots ? attachLotRows(c.env, user, new Set(['lots']), { items: ids.map((id) => ({ id })) }, true) : Promise.resolve(null),
  ])
  const lots = withLots ? (withLots.items as Array<{ id: number; lots?: Array<Record<string, unknown>>; lots_more?: true }>).map((row) => ({ product_id: row.id,
    lots: (row.lots ?? []).map((lot) => access.fields.stock ? lot : { ...lot, branches: (lot.branches as Array<Record<string, unknown>>).map(({ quantity: _quantity, ...entry }) => entry) }),
    ...(row.lots_more ? { lots_more: true } : {}) })) : undefined
  const summary = wantSummary ? await readCheckSummary(c, branchIds, fixStock, undefined, populationToken.token) : null
  const capabilities = capabilitiesOf(user, fixStock, lotCounts, access.fields.stock, await submissionCaps(c, lotCounts), availableGroupings(access.fields))
  return c.json({ wired: true, ...(branchIds.length === 1 ? { branchId: branchIds[0] } : { branchIds }), version: await inventoryChecksVersion(c.env), items, ...(lots ? { lots } : {}),
    ...(summary ? { summary } : {}), capabilities })
})
// ic_lot_counts: the received dates ("batches") one product holds at one branch, read ON DEMAND when a person opens the count popover of a row (one request, one product; the page never
// lists batches for its rows). Answers 404 while the switch is OFF (the page then counts one total per product, exactly as before). No cost, supplier or price is ever selected.
const positiveWord = (word: string | undefined, parameter: string): number => {
  if (!word || !/^[0-9]+$/.test(word.trim()) || !Number.isSafeInteger(Number(word)) || Number(word) <= 0) throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', parameter)
  return Number(word)
}
app.get('/lots', async c => {
  if (!await lotCountsOn(c)) return notWired(c)
  singleValued(c)
  const user = c.get('user')
  if (!getInventoryCheckAccess(user).canView) throw new InventoryCheckQueryError(403, 'inventory_check_view_required', '')
  const productId = positiveWord(c.req.query('productId'), 'productId'), branchId = positiveWord(c.req.query('branchId'), 'branchId')
  const total = c.req.query('total')
  if (total !== undefined) {
    if (!/^[0-9]{1,12}([.][0-9]{1,9})?$/.test(total)) throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', 'total')
    return c.json(await readInventoryCheckSetLine(getDb(c.env), user, { productId, branchId, total: Number(total) }))
  }
  return c.json(await readInventoryCheckLots(getDb(c.env), user, { productId, branchId, limit: getPlanLimits(c.env).inventoryCheckLotLinesPerProduct }))
})
app.get('/sessions', async c => c.json(await listInventoryCheckSessions(getDb(c.env), await principal(c), c.req.query(), { approvals: await fixStockOn(c),
  tasks: async (branchId) => new Map((await readTaskBoard(c, branchId, 1)).rows.map((row): [string, InventoryCheckPickupTask] => [row.id, { id: row.id, title: row.title, status: row.status, total: row.total, done: row.done, ...(row.atClose ? { at_close: true as const } : {}) }])) })))
app.post('/sessions', async c => {
  boardWrites(c)
  const result = boardBranch(c, await createInventoryCheckSession(getDb(c.env), await principal(c), await c.req.json().catch(()=>null), await loadLowStockConfig(c.env), { simple: await readSwitch(c.env, 'ic_simple') }))
  return c.json(result, result.created ? 201 : 200)
})
// ---- count tasks (owner, 18 Nov 2026; lib/inventoryCheckTasks.ts, contract docs/contracts/inventory-check-tasks-20261119.md) ----------------------------------------------------------
// An admin issues products to count; an employee picks a task up and counts it on the wired list (/list?taskId=), submitting with taskId. The done rule and the auto-close are in the Worker.
// The board (a branch's open and recent tasks with their done counts) is cached on the inventory_checks version: every writer that can change a task or a count moves it, so an unchanged open reads nothing.
// Keyed on the BRANCH's board version (ic_tasks:<branch>, moved only by the writers marked with boardWrites and the Set paths) and on the products version (a deactivation, a merge or a header changes `total`, `done` and `removed`).
// Both are read ONCE per open, in one call (a single D1 read for the ones KV does not hold), and the version the key holds is the one the answer carries (P2.5).
/** What a filtered board adds to its cache address ("mine" is one person's): nothing without a filter, so the plain board's entry, which every 30 s poll reads, is the one it always was. */
const boardFilterWord = (filter: TaskBoardFilter | null, userId: number): string => !filter ? '' : `&from=${filter.startDate ?? ''}&to=${filter.endDate ?? ''}&mine=${filter.mine ? userId : ''}`
async function readTaskBoard(c: IcContext, branchId: number, closedPage: number, filter: TaskBoardFilter | null = null): Promise<{ rows: TaskRow[]; more: boolean; pageSize: number; version: string; productsVersion: string }> {
  const [version, productsVersion] = await getVersionsWithFallback(c.env, [icTasksNamespace(branchId), 'products'])
  const limits = getPlanLimits(c.env), taskLimits = getInventoryCheckTaskLimits(c.env)
  const user = c.get('user')
  const board = await cachedJsonResponse(new Request(`https://ic.invalid/__bos/ic-tasks?branchId=${branchId}&closedPage=${closedPage}&order=3${boardFilterWord(filter, user.id)}`, { method: 'GET' }), c.executionCtx, `ict2:${version}:${productsVersion}:${closedPage}`, limits.productListCacheSeconds,
    () => readTaskRows(getDb(c.env), { organization: user.organization_id ?? null, branchId, closedShown: taskLimits.tasksClosedShown, closedPage, filter, actorId: user.id }), cacheIdentity(c))
  return { ...board, pageSize: taskLimits.tasksClosedShown, version, productsVersion }
}
/** What a viewer is told of a task: names (never account ids) of who issued and who picked it up, and what they may do with it. */
const taskView = (row: TaskRow, user: SessionUser, canApprove: boolean) => {
  const mine = row.pickup_id !== null && row.picked_by === user.id, open = row.status === 'open'
  const access = getInventoryCheckAccess(user)
  // The filters an admin issued from are shown only as far as the viewer may use them (the same rule as a session's detail).
  const selection = row.selection && typeof row.selection === 'object' && (row.selection as { filters?: Record<string, unknown> }).filters
    ? { ...row.selection as object, filters: Object.fromEntries(Object.entries((row.selection as { filters: Record<string, unknown> }).filters).filter(([key]) => !(key === 'brand' && !access.fields.brand) && !(key === 'category' && !access.fields.category) && !(key === 'stockState' && !access.fields.stock))) }
    : row.selection
  return { id: row.id, branch_id: row.branch_id, title: row.title, status: row.status, revision: row.revision, issued_at: row.started_at, task_no: row.task_no, issued_by: row.issuer, closed_at: row.closed_at, total: row.total, done: row.done, removed: row.removed,
    approval_state: open ? row.approval_state : row.approval_state === 'approved' ? 'approved' : null, waiting_at: open ? row.waiting_at : null, approved_by: row.approval_state === 'approved' ? row.approved_by_name : null, approved_at: row.approval_state === 'approved' ? row.approved_at : null, ...(row.atClose ? { at_close: true } : {}), selection,
    picked_up_by: row.pickup_id ? row.picker : null, picked_up_at: row.pickup_id ? row.picked_at : null, mine, ...(mine ? { pickup_session_id: row.pickup_id } : {}),
    can_pickup: open && row.pickup_id === null && canWorkInventoryCountTasks(user), can_release: open && row.pickup_id !== null && (mine || canIssueInventoryCountTasks(user)),
    can_recount: open && row.approval_state === 'waiting' && (canApprove || canIssueInventoryCountTasks(user)), can_close: open && canIssueInventoryCountTasks(user) && (row.approval_state !== 'waiting' || canApprove), can_approve: canApprove,
    // Why Approve is off for an account that holds the permission: it counted a product of this task and another approver exists (approvableTasks already knows, so this reads nothing).
    ...(open && row.approval_state === 'waiting' && !canApprove && canApproveInventoryCountTasks(user) ? { approve_blocked: 'own_count' as const } : {}),
    // A task whose count was taken back (owner, 19 Nov) or handed back for a recount: the reason and when; who did it only for a viewer who may see staff identity, as issued_by.
    ...(open && row.reopened ? { reopened: { at: row.reopened.at, reason: row.reopened.cause === 'resumed' ? 'count_reopened' : row.reopened.cause, ...(row.reopened.note !== null ? { note: row.reopened.note } : {}), ...(row.reopened.name !== null ? { by: row.reopened.name } : {}) } } : {}) }
}
/** The waiting tasks of `rows` this viewer may approve now: they hold the approve permission and did not count the task, unless no other approver exists (the rule of the approve writer; one bounded read, only for a holder). */
async function approvableTasks(env: Env, user: SessionUser, rows: TaskRow[]): Promise<Set<string>> {
  const waiting = rows.filter((row) => row.status === 'open' && row.approval_state === 'waiting').map((row) => row.id)
  if (!waiting.length || !canApproveInventoryCountTasks(user)) return new Set()
  if (!ownCountBars(user)) return new Set(waiting)
  const db = getDb(env), counted = await tasksCountedBy(db, { organization: user.organization_id ?? null, actorId: user.id, taskIds: waiting })
  if (counted.size && await anotherTaskApproverExists(db, { id: user.id, organization_id: user.organization_id ?? null })) return new Set(waiting.filter((id) => !counted.has(id)))
  return new Set(waiting)
}
/** The board's answer, cached like the board itself (the same two versions and page, plus the viewer): a count, a take-back, an approval or a close moves the version, so the answer is read again. */
async function approvableBoardTasks(c: IcContext, branchId: number, closedPage: number, board: { rows: TaskRow[]; version: string; productsVersion: string }, filter: TaskBoardFilter | null = null): Promise<Set<string>> {
  const user = c.get('user')
  if (!board.rows.some((row) => row.status === 'open' && row.approval_state === 'waiting') || !canApproveInventoryCountTasks(user)) return new Set()
  const ids = await cachedJsonResponse(new Request(`https://ic.invalid/__bos/ic-tasks-approvable?branchId=${branchId}&closedPage=${closedPage}&user=${user.id}&order=4${boardFilterWord(filter, user.id)}`, { method: 'GET' }), c.executionCtx, `ictap:${board.version}:${board.productsVersion}:${closedPage}`,
    getPlanLimits(c.env).productListCacheSeconds, async () => [...await approvableTasks(c.env, user, board.rows)], cacheIdentity(c))
  return new Set(ids)
}
const taskCapabilities = (env: Env, user: SessionUser) => ({ issue: canIssueInventoryCountTasks(user), work: canWorkInventoryCountTasks(user), approve: canApproveInventoryCountTasks(user), maxProducts: getInventoryCheckTaskLimits(env).maxProducts, maxOpenTasks: getInventoryCheckTaskLimits(env).maxOpenTasks })
// Several branches are for looking only: each board is read and cached as one branch's, and a task is issued to exactly one.
async function readSeveralTaskBoards(c: IcContext, branchIds: number[], closedPage: number, filter: TaskBoardFilter | null) {
  const user = c.get('user')
  const boards = await Promise.all(branchIds.map(async (branchId) => {
    const board = await readTaskBoard(c, branchId, closedPage, filter)
    return { ...board, approvable: await approvableBoardTasks(c, branchId, closedPage, board, filter) }
  }))
  return { branchId: branchIds[0], branchIds, version: boards.map((board) => board.version).join('|'),
    items: boards.flatMap((board) => board.rows.map((row) => taskView(row, user, board.approvable.has(row.id)))),
    closed: { page: closedPage, pageSize: boards[0].pageSize, more: boards.some((board) => board.more) },
    capabilities: { ...taskCapabilities(c.env, user), issue: false } }
}
app.get('/tasks', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  singleValued(c)
  const user = c.get('user')
  if (!getInventoryCheckAccess(user).canView) throw new InventoryCheckQueryError(403, 'inventory_check_view_required', '')
  const word = c.req.query('branchId'), picked = word?.includes(',') ? pickedBranchIds(word, INVENTORY_CHECK_MAX_BOARD_BRANCHES) : null
  const branchId = picked?.[0] ?? positiveWord(word, 'branchId'), closedPage = c.req.query('closedPage') === undefined ? 1 : positiveWord(c.req.query('closedPage'), 'closedPage')
  const filter = taskBoardFilter(c.req.query())
  if (picked && picked.length > 1) return c.json(await readSeveralTaskBoards(c, picked, closedPage, filter))
  const { rows, more, pageSize, version, productsVersion } = await readTaskBoard(c, branchId, closedPage, filter)
  const approvable = await approvableBoardTasks(c, branchId, closedPage, { rows, version, productsVersion }, filter)
  return c.json({ branchId, version, items: rows.map((row) => taskView(row, user, approvable.has(row.id))), closed: { page: closedPage, pageSize, more },
    capabilities: taskCapabilities(c.env, user) })
})
// The filter keys a task may be issued from: the list's own (a closed set; the list's search code validates them for this viewer, as it does for /list).
const TASK_FILTER_KEYS = ['query', 'brand', 'category', 'stockState', 'checkState', 'checkedOn'] as const
async function resolveTaskFilters(c: IcContext, branchId: number, raw: unknown, limit: number): Promise<{ filters: Record<string, string>; ids: number[]; total: number; atLeast: boolean }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InventoryCheckSessionError(400, 'inventory_check_invalid_request')
  const filters: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(TASK_FILTER_KEYS as readonly string[]).includes(key) || typeof value !== 'string') throw new InventoryCheckSessionError(400, 'inventory_check_invalid_request')
    if (value.trim() !== '') filters[key] = value.trim()
  }
  // The list's own reader, read leaf-only (readListPage idsOnly: no family header is a row), page after page (a page holds at most 100 FAMILIES, each with all its countable children, so `total` counts families and a page
  // holds at least that many rows) until the reader has no more pages or the cap is passed. The cap and the answer's `total` count COUNTABLE ROWS, never families; stopped early over the cap, `total` is what was counted so
  // far and `atLeast` says so. Every family on a page holds a product, so a filter of `limit` products or fewer ends within ceil(limit / page size) pages and never meets the page bound. The bound (the pages the cap could
  // need, plus one) only keeps a request under Free's D1 calls if the reader ever returned pages that add no ids again.
  const ids = new Set<number>(), maxPages = Math.ceil(limit / LIST_MAX_PAGE_SIZE) + 1
  let atLeast = false, readAtLeast = 0
  for (let page = 1; ; page++) {
    const answer = await readListPage(c, { ...filters, branchId: String(branchId), summary: '0', pageSize: String(LIST_MAX_PAGE_SIZE), page: String(page) }, { idsOnly: true }) as { items?: Array<{ id: number; is_group?: number | boolean }>; total?: number }
    const rows = answer.items ?? []
    for (const row of rows) if (!row.is_group) ids.add(Number(row.id))
    // More families than the cap means more products than the cap (each family holds one): refuse after this page, with the least the reader knows, never ranking or reading the rest of the scope.
    readAtLeast = Math.max(readAtLeast, Number(answer.total ?? 0))
    if (readAtLeast > limit) { atLeast = true; break }
    if (!rows.length || page * LIST_MAX_PAGE_SIZE >= Number(answer.total ?? 0)) break
    if (ids.size > limit) { atLeast = true; break }
    if (page >= maxPages) throw new InventoryCheckSessionError(400, 'inventory_check_task_too_many', { total: ids.size, limit, atLeast: true })
  }
  // A filter that finds nothing countable is the contract's `inventory_check_product_not_eligible` (what the task screens show as "the filter matched nothing"), not a missing id list.
  if (!ids.size) throw new InventoryCheckSessionError(400, 'inventory_check_product_not_eligible')
  return { filters, ids: [...ids], total: atLeast ? Math.max(ids.size, readAtLeast) : ids.size, atLeast }
}
// The details of one task (never part of the cached board): who issued and picked it up, the approval, how it closed, the newest events and, for a viewer who may see stock, the products whose newest count differs from stock now.
app.get('/tasks/:id', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  singleValued(c)
  const user = c.get('user'), access = getInventoryCheckAccess(user)
  if (!access.canView) throw new InventoryCheckQueryError(403, 'inventory_check_view_required', '')
  const db = getDb(c.env), organization = user.organization_id ?? null, id = c.req.param('id'), limits = getInventoryCheckTaskLimits(c.env)
  const row = /^[A-Za-z0-9_-]{1,128}$/.test(id) ? await readTaskRow(db, { organization, id }) : null
  if (!row) throw new InventoryCheckSessionError(404, 'inventory_check_task_not_found')
  const [details, units, approvable] = await Promise.all([readTaskDetails(db, { organization, id, limit: limits.taskEventsShown }),
    readTaskCountedUnits(db, { organization, id, limit: limits.maxProducts }), approvableTasks(c.env, user, [row])])
  const seeStock = access.fields.stock, differences = unitsForViewer(units, access.fields.received)
  const view = taskView(row, user, approvable.has(id)), approved = row.approval_state === 'approved'
  return c.json({ task: view, issued: { by: view.issued_by, at: row.started_at }, picked_up: row.pickup_id ? { by: row.picker, at: row.picked_at } : null,
    approval: { state: view.approval_state, waiting_at: view.waiting_at, approved_by: view.approved_by, approved_at: view.approved_at },
    closed: row.status === 'closed' ? { at: row.closed_at, how: approved ? 'approval' : details.closedHow ?? 'unknown', by: approved ? row.approved_by_name : details.closedBy } : null,
    // counted_units: every counted product (the approve dialog lists them all, matching or not); stock_differences: the units a Set would write.
    // A viewer without the stock field gets the counted figure only (counted_figures): no stock, no difference mark.
    events: details.events, stock_differences: seeStock ? differences.filter((unit) => unit.differs).map(({ differs: _differs, ...unit }) => unit) : null, counted_units: seeStock ? differences : null,
    counted_figures: seeStock ? null : differences.map((unit) => ({ product_id: unit.product_id, name: unit.name, scope: unit.scope, received_at: unit.received_at, counted: unit.counted, counted_at: unit.counted_at })), can_approve: view.can_approve })
})
app.post('/tasks', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  const user = c.get('user')
  // The permission is checked before anything is read; the writer checks it again against the database.
  if (!canIssueInventoryCountTasks(user)) throw new InventoryCheckSessionError(403, 'inventory_check_issue_required')
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InventoryCheckSessionError(400, 'inventory_check_invalid_request')
  const limit = getInventoryCheckTaskLimits(c.env).maxProducts
  if ((body.productIds === undefined) === (body.filters === undefined)) throw new InventoryCheckSessionError(400, 'inventory_check_invalid_request')
  let productIds = body.productIds, selection: unknown = { kind: 'ids' }, dropIneligible = false
  if (body.filters !== undefined) {
    const branchWord = typeof body.branchId === 'number' ? String(body.branchId) : ''
    if (!/^[1-9][0-9]*$/.test(branchWord)) throw new InventoryCheckSessionError(400, 'inventory_check_invalid_id')
    const resolved = await resolveTaskFilters(c, Number(branchWord), body.filters, limit)
    // Over the cap the answer carries the total, so the admin can narrow the filter.
    if (resolved.total > limit) throw new InventoryCheckSessionError(400, 'inventory_check_task_too_many', { total: resolved.total, limit, ...(resolved.atLeast ? { atLeast: true } : {}) })
    productIds = resolved.ids; selection = { kind: 'filters', filters: resolved.filters }; dropIneligible = true
  }
  const { filters: _filters, ...rest } = body
  boardWrites(c)
  const result = boardBranch(c, await createInventoryCheckSession(getDb(c.env), await principal(c), { ...rest, productIds }, resolveLowStockConfig({}), { task: { selection, maxProducts: limit, maxOpenTasks: getInventoryCheckTaskLimits(c.env).maxOpenTasks, dropIneligible } }))
  return c.json(result, result.created ? 201 : 200)
})
// Picking a task up (one person per task) and handing it back; see lib/inventoryCheckSessions.ts.
app.post('/tasks/:id/pickup', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  boardWrites(c)
  const result = boardBranch(c, await pickupInventoryCheckTask(getDb(c.env), await principal(c), c.req.param('id'), await c.req.json().catch(() => null)))
  return c.json(result, result.created ? 201 : 200)
})
// Approving a task that waits: closes it with who and when, changes no stock (the screen's second step sets stock through the Set quantity path).
app.post('/tasks/:id/approve', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  boardWrites(c)
  const result = boardBranch(c, await approveInventoryCheckTask(getDb(c.env), await principal(c), c.req.param('id'), await c.req.json().catch(() => null)))
  if (!result.replayed) await announceTask(c.env, c.get('user'), 'approved', result.item.id)
  const user = c.get('user'), row = await readTaskRow(getDb(c.env), { organization: user.organization_id ?? null, id: result.item.id })
  return c.json({ ...result, item: row ? taskView(row, user, false) : result.item })
})
app.post('/tasks/:id/release', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  boardWrites(c)
  return c.json(boardBranch(c, await releaseInventoryCheckTask(getDb(c.env), await principal(c), c.req.param('id'), await c.req.json().catch(() => null))))
})
// The same for a waiting count that no task owns: it becomes an open task of the same products, held by the person who counted, who is told why.
app.post('/sessions/:id/recount', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  boardWrites(c)
  const body = await c.req.json().catch(() => null) as { reason?: unknown } | null
  const { returned, ...result } = boardBranch(c, await recountInventoryCheckCount(getDb(c.env), await principal(c), c.req.param('id'), body))
  if (returned.length) await announceCount(c.env, c.get('user'), { kind: 'rejected', sessionId: returned[0], reason: String(body?.reason ?? '').trim() })
  const user = c.get('user'), row = await readTaskRow(getDb(c.env), { organization: user.organization_id ?? null, id: result.item.id })
  return c.json({ ...result, item: row ? taskView(row, user, false) : result.item })
})
// A count that was sent and waits is handed back to be counted again: no stock is written; each person who sent a count is told why.
app.post('/tasks/:id/recount', async c => {
  if (!await readSwitch(c.env, 'ic_wired')) return notWired(c)
  boardWrites(c)
  const body = await c.req.json().catch(() => null) as { reason?: unknown } | null
  const { returned, ...result } = boardBranch(c, await recountInventoryCheckTask(getDb(c.env), await principal(c), c.req.param('id'), body))
  // One notice for the hand back, however many counts it took back.
  if (returned.length) await announceCount(c.env, c.get('user'), { kind: 'rejected', sessionId: returned[0], reason: String(body?.reason ?? '').trim() })
  const user = c.get('user'), row = await readTaskRow(getDb(c.env), { organization: user.organization_id ?? null, id: result.item.id })
  return c.json({ ...result, item: row ? taskView(row, user, false) : result.item })
})
// The owner's way to count (ic_simple): pick products, type counts in the rows, submit once. With the switch off the route does not exist.
app.post('/submissions', async c => {
  if (!await readSwitch(c.env, 'ic_simple')) throw new InventoryCheckSessionError(404, 'inventory_check_not_available')
  const input = await c.req.json().catch(()=>null)
  // A submission whose lines carry received dates (`lots`) is the ic_lot_counts writer's; with the switch off the older writer refuses the key exactly as it always did.
  const withLots = Array.isArray((input as { lines?: unknown } | null)?.lines) && ((input as { lines: unknown[] }).lines).some(line => !!line && typeof line === 'object' && Object.hasOwn(line, 'lots'))
  // While the page is wired (ic_wired) its rows show and send branch_stock, i.e. sellable units: every submission is then judged by the writer that measures exactly that, plain lines included. The older writer's baseline adds held units and would turn a held product into a false shortage or a 409 loop.
  const lotCounts = withLots ? await lotCountsOn(c) : await readSwitch(c.env, 'ic_wired') && await lotLinesAvailable(getDb(c.env), readSwitchMemoMs(c.env))
  // A tab that still holds the switch ON after it went OFF sends dates: a plain 409 with its own code, so the page re-reads its capabilities once instead of repeating a 400.
  if (withLots && !lotCounts) throw new InventoryCheckSessionError(409, 'inventory_check_lot_counts_off')
  const writer = lotCounts ? (db: ReturnType<typeof getDb>, who: Awaited<ReturnType<typeof principal>>, body: unknown, _low: Awaited<ReturnType<typeof loadLowStockConfig>>, options: Parameters<typeof createInventoryCheckSubmission>[4]) =>
    createInventoryCheckLotSubmission(db, who, body, { ...options, maxLines: getPlanLimits(c.env).inventoryCheckLotLinesPerSubmission, maxProducts: getPlanLimits(c.env).inventoryCheckProductsPerSubmission, maxLinesPerProduct: getPlanLimits(c.env).inventoryCheckLotLinesPerProduct }) : createInventoryCheckSubmission
  boardWrites(c)
  const result = boardBranch(c, await writer(getDb(c.env), await principal(c), input, await loadLowStockConfig(c.env),
    { approvals: await fixStockOn(c), onApprovalCreated: ({ sessionId }) => announceCount(c.env, c.get('user'), { kind: 'created', sessionId }),
      // Each approval the submission replaced was rejected by the system: a review decided, so it is told like one (a rejection with its reason, and no person to name).
      onApprovalsReplaced: async ({ sessionIds, byPerson }) => {
        for (const sessionId of sessionIds) await announceCount(c.env, c.get('user'), { kind: 'rejected', sessionId, reason: REPLACED_NOTE, system: true })
        // An approval the approver's own rejected lines ended (the rest was replaced): the approver's rejection, with the lines they rejected, never "replaced".
        for (const ended of byPerson ?? []) await announceCount(c.env, c.get('user'), { kind: 'rejected', sessionId: ended.sessionId, reason: null, by: ended.by, summary: { applied: 0, rejected: ended.rejectedLines } })
      } }))
  await announceWaitingTasks(c, result)
  // A submission waits for a person's approval: one request (never for a replay). A submission of a task still open is announced by the task when it completes; one that names a task that is already
  // closed is an ordinary count (the task's approval does not cover it), so it is announced like one.
  const named = (result as { task?: { ordinary?: boolean } }).task
  const coveredByTask = !!named && named.ordinary !== true
  if (result.created && !coveredByTask && !await fixStockOn(c)) await announceCount(c.env, c.get('user'), { kind: 'created', sessionId: result.item.id })
  return c.json(result, result.created ? 201 : 200)
})
app.get('/sessions/:id', async c => c.json(await getInventoryCheckSession(getDb(c.env), await principal(c), c.req.param('id'), { approvals: await fixStockOn(c), lotLines: await lotCountsOn(c) })))
// Approving a submitted count that waits (owner, 10 Dec 2026): who and when on the count's own row, no stock changes (the screen's second step sets stock through the Set quantity path).
// The units of that second step: the products of this count that are still at its figure and differ from stock now (null for a viewer without the stock field).
app.post('/sessions/:id/approve', async c => {
  // It moves no task figure, but the Tasks page lists the branch's counts beside its board and re-reads on the board's version.
  boardWrites(c)
  const result = boardBranch(c, await approveInventoryCheckCount(getDb(c.env), await principal(c), c.req.param('id'), await c.req.json().catch(() => null)))
  if (!result.replayed) await announceCount(c.env, c.get('user'), { kind: 'approved', sessionId: result.item.id })
  return c.json(result)
})
app.get('/sessions/:id/units', async c => c.json({ units: await readInventoryCheckSessionUnits(getDb(c.env), await principal(c), c.req.param('id'), getInventoryCheckTaskLimits(c.env).maxProducts, c.req.query('all') === '1') }))
// Approve, reject or close a submitted count (ic_fix_stock). Approving repeats with the same requestId until it answers done: true (one request applies the plan's lines per request).
// Closing ends an approval that cannot be finished: no stock moves, the lines applied stay applied, the rest are recorded as not applied.
/** The branch of a count whose approval a request ended, in the shape boardBranch reads. The decision's answer names none: it is the stock writer's, else it is read here, on this write only. */
async function approvalBranch(c: BoardContext, sessionId: string, written?: number): Promise<{ item: { branch_id?: number } }> {
  if (written) return { item: { branch_id: written } }
  try {
    const row = await getDb(c.env).prepare('SELECT branch_id FROM inventory_check_sessions WHERE id=@id AND organization_id IS @organization').get<{ branch_id: number }>({ id: sessionId, organization: c.get('user').organization_id ?? null })
    return { item: { branch_id: row?.branch_id } }
  } catch { return { item: {} } } // The decision is committed: an unread branch moves 'products' instead (the middleware above).
}
app.post('/sessions/:id/approval', async c => {
  if (!await fixStockOn(c)) throw new InventoryCheckSessionError(404, 'inventory_check_not_available')
  // The stock writer is the Set sessions' own commit; it is loaded only when a decision reaches stock, so every refusal and a rejection never touch it.
  let written: number | undefined
  const writeStock = async (lines: StockInCommitLine[]) => {
    written = Number((lines[0]?.body as { branchId?: unknown } | undefined)?.branchId) || written
    return (await import('./stockInCommit')).runStockInCommit(c as unknown as InventoryContext, lines)
  }
  const onDecided = approvalAnnouncer(c)
  const limits = { takeoverSeconds: getPlanLimits(c.env).inventoryCheckApprovalTakeoverSeconds }
  const result = await decideInventoryCheckApproval(getDb(c.env), await principal(c), c.req.param('id'), await c.req.json().catch(()=>null), writeStock, limits, onDecided)
  if (result.done) { boardWrites(c); boardBranch(c, await approvalBranch(c, c.req.param('id'), written)) }
  return c.json(result)
})
// One decision on one line of a waiting count (migration 0316): reject, modify or reopen it. It moves no stock; the alert is sent once, when the approval ends (see approvalAnnouncer).
app.post('/sessions/:id/approval/lines', async c => {
  if (!await fixStockOn(c)) throw new InventoryCheckSessionError(404, 'inventory_check_not_available')
  const result = await decideInventoryCheckLine(getDb(c.env), await principal(c), c.req.param('id'), await c.req.json().catch(()=>null), approvalAnnouncer(c))
  if (result.done) { boardWrites(c); boardBranch(c, await approvalBranch(c, c.req.param('id'))) }
  return c.json(result)
})
app.get('/sessions/:id/history', async c => c.json(await inventoryCheckSessionHistory(getDb(c.env), await principal(c), c.req.param('id'), c.req.query())))
app.patch('/sessions/:id/items/:productId', async c => {
  const productId = Number(c.req.param('productId'))
  if (!Number.isSafeInteger(productId) || productId<=0) throw new InventoryCheckSessionError(400,'inventory_check_invalid_id')
  return c.json(await patchInventoryCheckObservation(getDb(c.env), await principal(c), c.req.param('id'), productId, await c.req.json().catch(()=>null)))
})
app.patch('/sessions/:id', async c => {
  boardWrites(c)
  const result = boardBranch(c, await patchInventoryCheckSession(getDb(c.env), await principal(c), c.req.param('id'), await c.req.json().catch(()=>null)))
  await announceWaitingTasks(c, result)
  return c.json(result)
})
export default app
