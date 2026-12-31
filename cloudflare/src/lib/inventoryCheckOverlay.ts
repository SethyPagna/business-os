import type { Env } from '../index'
import type { SessionUser } from './auth'
import { getDb } from './db'
import { getInventoryCheckAccess, InventoryCheckQueryError } from './inventoryCheckAccess'
import { canSeeStaffIdentity, waitingLineSql } from './inventoryCheckSessions'
import { setRecordVisibleSql } from './inventoryCheckSetRecord'
import { savedReasons, SAVED_REASONS_SQL, unlabelledCountText } from './stockReason'
import { getPlanLimits } from './planTier'
import { POPULATION_TOKEN_SQL, populationTokenOf } from './inventoryCheckList'

// The Inventory overlay (INV-A S4a, behind `ic_wired`): the only reads Inventory makes besides the shared Products list. They are scoped to the window's ids
// (at most inventoryOverlayMaxRows), run in ONE batch, and read nothing about stock itself -- no ledger, no verification, no sales:
//
//   1. the users' count entries: the latest done/issue observation per product at the branch, through index 0285 (product_id, branch_id, updated_at)
//   2. the products with a count line still waiting for approval (index inventory_check_approvals_pending)
//   3. the last recorded stock change of each product, in two index steps on idx_inventory_movements_product_created_pg (product_id, created_at DESC, id DESC):
//      the newest day, then that day's newest rows by julianday -- created_at mixes 'YYYY-MM-DD HH:MM:SS' and ISO 'YYYY-MM-DDTHH:MM:SS.sssZ', and plain text order puts
//      ISO 09:00 above 14:00 of the same day. Bounded at inventoryLastChangeMaxRows rows per product and labelled "last recorded movement".
//
// Writers that leave no movement (branch cutover, merge undo, restore, reset, integrity repair) show the previous movement; test-inventory-last-change-writers-native.cjs
// checks every write shape against that allowlist.

// updated_at is the time the product was COUNTED (the "checked at" the row shows) and updated_by the person who counted: nothing writes either but a count (the approval flip changes the state only),
// so the latest count by this column is the most recent count, an approval of an older one never makes it the newer one, and "by" agrees with "at". The same column as the date chips (lib/inventoryCheckList.ts).
export const COUNT_ENTRIES_SQL = `SELECT i.product_id AS product_id, i.state AS state, i.counted_quantity AS counted_quantity, i.baseline_quantity AS baseline_quantity, i.reason AS reason,
    i.updated_by AS updated_by, i.updated_at AS updated_at, i.session_id AS session_id, i.revision AS revision, s.created_by AS created_by, u.username AS by_name,
    CASE WHEN c.session_id IS NULL THEN s.approval_state ELSE cs.approval_state END AS approval_state,
    COALESCE(c.baseline_quantity, i.baseline_quantity) AS before_quantity
  FROM json_each(@ids) wanted
  JOIN inventory_check_items i ON i.product_id = wanted.value AND i.branch_id = @branchId AND i.session_id = (
    SELECT x.session_id FROM inventory_check_items x JOIN inventory_check_sessions sx ON sx.id = x.session_id
    WHERE x.product_id = wanted.value AND x.branch_id = @branchId AND x.state IN ('done', 'issue') AND sx.status = 'closed' AND ${setRecordVisibleSql('sx')} AND sx.organization_id IS @organization AND sx.branch_id = x.branch_id
    ORDER BY x.updated_at DESC, x.session_id DESC LIMIT 1)
  JOIN inventory_check_sessions s ON s.id = i.session_id
  LEFT JOIN users u ON u.id = i.updated_by
  LEFT JOIN inventory_check_items c ON c.session_id = COALESCE(json_extract(s.scope_json,'$.closes'), json_extract(s.scope_json,'$.reopens')) AND c.product_id = i.product_id AND c.branch_id = i.branch_id
  LEFT JOIN inventory_check_sessions cs ON cs.id = c.session_id`
// One waiting line per product (queue-first), so a product has one waiting session: the one holding its request, not necessarily the one it was counted in last.
const PENDING_LINES_SQL = `SELECT DISTINCT i.product_id AS product_id, a.session_id AS session_id FROM inventory_check_approvals a JOIN inventory_check_items i ON i.session_id = a.session_id
  WHERE a.organization_id IS @organization AND i.branch_id = @branchId AND i.product_id IN (SELECT value FROM json_each(@ids)) AND ${waitingLineSql('a', 'i')}`
// ic_lot_counts: the received-date lines of the SAME latest session, by the table's primary key (session, product, batch) through its product index -- at most the lines a count may carry.
export const LOT_LINES_SQL =`SELECT l.product_id AS product_id, l.batch_id AS batch_id, l.scope AS scope, l.counted_quantity AS counted_quantity, l.seen_quantity AS seen_quantity
  FROM json_each(@ids) wanted
  JOIN inventory_check_lot_lines l ON l.product_id = wanted.value AND l.branch_id = @branchId AND l.session_id = (
    SELECT x.session_id FROM inventory_check_items x JOIN inventory_check_sessions sx ON sx.id = x.session_id
    WHERE x.product_id = wanted.value AND x.branch_id = @branchId AND x.state IN ('done', 'issue') AND sx.status = 'closed' AND ${setRecordVisibleSql('sx')} AND sx.organization_id IS @organization AND sx.branch_id = x.branch_id
    ORDER BY x.updated_at DESC, x.session_id DESC LIMIT 1)
  ORDER BY l.product_id, l.batch_id`
export const LAST_CHANGE_SQL = `WITH newest AS (
    SELECT CAST(wanted.value AS INTEGER) AS product_id,
           (SELECT substr(m.created_at, 1, 10) FROM inventory_movements m WHERE m.product_id = wanted.value ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS day
    FROM json_each(@ids) wanted)
  SELECT newest.product_id AS product_id,
         (SELECT recent.created_at FROM (SELECT m.created_at AS created_at FROM inventory_movements m WHERE m.product_id = newest.product_id AND m.created_at >= newest.day
            ORDER BY m.created_at DESC, m.id DESC LIMIT @lastChangeRows) recent
          ORDER BY julianday(recent.created_at) DESC LIMIT 1) AS last_at
  FROM newest WHERE newest.day IS NOT NULL`

// Several chosen branches (for looking only): the same statements over @branchIds. Each row also says its branch, and a product shows the LATEST count among them.
const acrossBranches = (sql: string): string => sql.replaceAll('@branchId', 'chosen.value').replace('FROM json_each(@ids) wanted', 'FROM json_each(@ids) wanted CROSS JOIN json_each(@branchIds) chosen')
const COUNT_ENTRIES_ACROSS_SQL = acrossBranches(COUNT_ENTRIES_SQL).replace('SELECT i.product_id AS product_id,', 'SELECT i.branch_id AS branch_id, i.product_id AS product_id,')
const LOT_LINES_ACROSS_SQL = acrossBranches(LOT_LINES_SQL).replace('SELECT l.product_id AS product_id,', 'SELECT l.branch_id AS branch_id, l.product_id AS product_id,')
const PENDING_LINES_ACROSS_SQL = PENDING_LINES_SQL.replace('i.branch_id = @branchId', 'i.branch_id IN (SELECT value FROM json_each(@branchIds))')

type CountRow = { product_id: number; branch_id?: number; state: string; counted_quantity: number | null; baseline_quantity: number | null; reason: string | null; updated_by: number | null; updated_at: string | null
  session_id: string; revision: number; created_by: number; by_name: string | null; approval_state: string | null; before_quantity: number | null }
type LotRow = { product_id: number; branch_id?: number; batch_id: number; scope: string; counted_quantity: number; seen_quantity: number | null }
const countedLater = (a: CountRow, b: CountRow): boolean => (a.updated_at ?? '') === (b.updated_at ?? '') ? a.session_id > b.session_id : (a.updated_at ?? '') > (b.updated_at ?? '')

export type OverlayEntry = {
  product_id: number
  /** The latest recorded movement of the product (text as stored), or null when it has none. */
  last_change_at: string | null
  check?: { state: 'ok' | 'issue'; counted_quantity?: number; seen_quantity?: number;
    /** The approval of the latest count (looked through a Set-made record): waiting, approved, or null for an old count. */
    approval: 'waiting' | 'approved' | null
    /** The stock recorded when the count was made (of the count a Set closed or reopened, when the latest record is a Set's); stock viewers only. */
    before_quantity?: number; note: string | null; by?: string; at: string | null; session_id: string; revision: number
    /** With several chosen branches: the branch this latest count was made at. */
    branch_id?: number
    /** ic_lot_counts: what was typed per received date in that session (batch_id 0 = the branch total). */
    lots?: Array<{ batch_id: number; scope: 'lot' | 'branch'; counted: number; seen?: number }> }
  pending?: true
  /** With `pending`: the session whose approval holds the waiting line (the latest count of the product may be a later, undecided session). */
  pending_session_id?: string
}

export function parseOverlayIds(raw: string | undefined, env: Env): number[] {
  const text = (raw ?? '').trim()
  const invalid = (): never => { throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', 'ids') }
  if (!text) return invalid()
  const ids = [...new Set(text.split(',').map((part) => part.trim()))]
  if (ids.length > getPlanLimits(env).inventoryOverlayMaxRows || ids.some((id) => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) return invalid()
  return ids.map(Number)
}

export async function readInventoryOverlay(env: Env, user: SessionUser, request: { branchId: number | readonly number[]; ids: number[]; pendingAvailable: boolean; lotLines?: boolean; populationToken?: { token?: string | null } }): Promise<OverlayEntry[]> {
  const access = getInventoryCheckAccess(user)
  if (!access.canView) throw new InventoryCheckQueryError(403, 'inventory_check_view_required', '')
  const { ids } = request
  if (!ids.length) return []
  const organization = user.organization_id ?? null
  const branches = ([] as number[]).concat(request.branchId), several = branches.length > 1
  const params = { ids: JSON.stringify(ids), ...(several ? { branchIds: JSON.stringify(branches) } : { branchId: branches[0] }), organization }
  const withPending = request.pendingAvailable && access.fields.stock
  const statements = [
    { sql: several ? COUNT_ENTRIES_ACROSS_SQL : COUNT_ENTRIES_SQL, params },
    ...(withPending ? [{ sql: several ? PENDING_LINES_ACROSS_SQL : PENDING_LINES_SQL, params }] : []),
    { sql: LAST_CHANGE_SQL, params: { ids: params.ids, lastChangeRows: getPlanLimits(env).inventoryLastChangeMaxRows } },
    ...(request.lotLines ? [{ sql: several ? LOT_LINES_ACROSS_SQL : LOT_LINES_SQL, params }] : []),
    ...(access.fields.stock ? [] : [{ sql: SAVED_REASONS_SQL, params: {} }]),
  ]
  // The membership token of the status counts rides this batch (last), so a warm open is one call; a database without its table (0317) answers the batch without it and the counts are computed uncached.
  const slot = request.populationToken
  let results
  try { results = await getDb(env).batch(slot ? [...statements, { sql: POPULATION_TOKEN_SQL }] : statements) } catch (error) {
    if (!slot || !/no such table: inventory_population_token/.test(String((error as Error)?.message ?? error))) throw error
    results = await getDb(env).batch(statements)
  }
  if (slot) slot.token = populationTokenOf(results[statements.length]?.results as Array<{ token?: unknown }> | undefined)
  const rows = (results[0]?.results ?? []) as CountRow[]
  const pending = new Map(withPending ? ((results[1]?.results ?? []) as Array<{ product_id: number; session_id: string }>).map((row): [number, string] => [Number(row.product_id), String(row.session_id)]) : [])
  const lastRows = (results[withPending ? 2 : 1]?.results ?? []) as Array<{ product_id: number; last_at: string | null }>
  const lastChange = new Map(lastRows.map((row) => [Number(row.product_id), row.last_at ?? null]))
  const counts = new Map<number, CountRow>()
  for (const row of rows) {
    const held = counts.get(Number(row.product_id))
    if (!held || countedLater(row, held)) counts.set(Number(row.product_id), row)
  }
  const linesOf = new Map<number, LotRow[]>()
  if (request.lotLines) for (const line of (results[withPending ? 3 : 2]?.results ?? []) as LotRow[]) {
    if (several && line.branch_id !== counts.get(Number(line.product_id))?.branch_id) continue
    const list = linesOf.get(Number(line.product_id)) ?? []; list.push(line); linesOf.set(Number(line.product_id), list)
  }
  const viewer = { ...user, tokenHash: '' }
  const reasons = access.fields.stock ? [] : savedReasons((results[statements.length - 1]?.results?.[0] as { value?: string } | undefined)?.value)
  return ids.map((id): OverlayEntry => {
    const row = counts.get(id)
    const entry: OverlayEntry = { product_id: id, last_change_at: lastChange.get(id) ?? null }
    if (row) {
      const byId = row.updated_by == null ? null : Number(row.updated_by)
      entry.check = { state: row.state === 'issue' ? 'issue' : 'ok', approval: row.approval_state === 'waiting' ? 'waiting' : row.approval_state === 'approved' ? 'approved' : null, note: access.fields.stock ? row.reason ?? null : unlabelledCountText(reasons, row.reason ?? null),
        ...(access.fields.stock && row.before_quantity != null ? { before_quantity: Number(row.before_quantity) } : {}), at: row.updated_at ?? null, session_id: row.session_id, revision: Number(row.revision),
        // The counted figure follows the stock field or the session's creator (as the Issues list always did); the figure seen when counting is stock.
        ...(row.counted_quantity != null && (access.fields.stock || Number(row.created_by) === user.id) ? { counted_quantity: Number(row.counted_quantity) } : {}),
        ...(access.fields.stock && row.baseline_quantity != null ? { seen_quantity: Number(row.baseline_quantity) } : {}),
        ...(byId !== null && row.by_name != null && canSeeStaffIdentity(viewer, byId) ? { by: String(row.by_name) } : {}),
        // The dates are counts, so they follow the counted figure's rule; the seen figure of each is stock.
        ...(linesOf.get(id)?.length && row.counted_quantity != null && (access.fields.stock || Number(row.created_by) === user.id)
          ? { lots: linesOf.get(id)!.map((line) => ({ batch_id: Number(line.batch_id), scope: line.scope === 'branch' ? 'branch' as const : 'lot' as const, counted: Number(line.counted_quantity),
            ...(access.fields.stock && line.seen_quantity != null ? { seen: Number(line.seen_quantity) } : {}) })) } : {}), ...(several ? { branch_id: Number(row.branch_id) } : {}) }
    }
    if (pending.has(id)) { entry.pending = true; entry.pending_session_id = pending.get(id) }
    return entry
  })
}
