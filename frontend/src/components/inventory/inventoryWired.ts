// Inventory Check wired to the Products data (read switch `ic_wired`; INVENTORY-REPLAN rev. 2 sections 2.1-2.5, 2.7). Inventory never re-reads or verifies stock: its rows are the Products rows for the
// scope, and it adds only the users' count entries (the overlay) for the ids on screen. The difference (counted - now) and the "Set to" figure are computed here from those two sources.
//
//   GET /api/inventory-checks/list      the Products search rows, cut to this viewer's Inventory grants (`projected`: false when nothing was cut, so the rows ARE Products' rows)
//   GET /api/inventory-checks/overlay   latest count per product at one branch, pending marks, last recorded stock change (lots=1 adds the received dates the rows lack)
//
// Both answer 404 while the switch is off; the page then keeps today's list (`not_wired`). Pure functions only, so the open sequence can be tested without a browser.
import { buildQueryString, type QueryParams } from '../../api/query.ts'
import type { InventoryCheckLotRow, InventoryCheckProduct } from '../../types/inventoryChecks.ts'
import type { PromotionRule } from '../../utils/promotionRules.ts'
import type { Grouping } from './inventoryCheckGroups.ts'
import type { CheckDay } from './inventoryCheckDays.ts'
import { COST_KEYS, PRICE_KEYS } from './inventoryPriceFacts.ts'
import { STOCK_THRESHOLD_KEYS } from './inventoryStockFacts.ts'
import { patchProductFromStockAnswer, patchProductFromStockConflict, type StockConflictAnswer, type StockWriteAnswer } from './stockAnswerPatch.ts'

export type Branch = { id: number; name: string }
type Row = Record<string, unknown> & { lots_more?: boolean; id: number | string; branch_stock?: Array<{ branch_id?: number | string; branch_name?: string | null; quantity?: number | null }>; stock_quantity?: number | null; lots?: Lot[] }
export type Lot = { id: number | string; received_at?: string | null; expiry_date?: string | null; lot_code?: string | null; batch_number?: number | null; branches?: Array<{ branch_id: number | string; quantity?: number | null }> }
type Tagged = { product_id: number | string; branch_id?: number | string | null; condition_tag?: string | null; quantity?: number | null }
export type OverlayEntry = {
  product_id: number
  last_change_at: string | null
  check?: { /** With several chosen branches: the branch this latest count was made at. */ branch_id?: number; state: 'ok' | 'issue'; counted_quantity?: number; seen_quantity?: number; approval?: 'waiting' | 'approved' | null; before_quantity?: number; note: string | null; by?: string; at: string | null; session_id: string; revision: number
    lots?: Array<{ batch_id: number; scope: 'lot' | 'branch'; counted: number; seen?: number }> }
  pending?: true
  /** The session that holds the waiting request; it can differ from the latest count's session. */
  pending_session_id?: string
}
/** `days`: the Cambodia business days products at this branch were last counted on, newest first, with how many (the date chips); `tooLarge`: too many products to list them. Both ride the same summary as the status counts. */
export type WiredSummary = { ok?: number; issue?: number; pending?: number; waiting?: number; not_checked?: number; total?: number; days?: CheckDay[]; tooLarge?: boolean }
export type WiredExtras = { summary?: WiredSummary; capabilities?: { fixStock?: boolean; approveCounts?: boolean; lotCounts?: boolean; directSet?: boolean; groupings?: Array<'checked' | 'category'> } }
export type WiredList = { items: Row[]; total: number; page: number; pageSize: number; totalPages?: number; tagged_lots?: Tagged[]; /** The promotion rules behind the rows' prices (sent only to a viewer with the price grant). */ promotion_rules?: PromotionRule[]; wired?: boolean; projected?: boolean; /** Present when the read asked for a grouping (groupBy): the sections, the same shape as the check-status list's. */ grouping?: Grouping; /** The most ids one overlay read may carry (the plan's limit, echoed by the server). */ overlay_ids?: number; /** A read restricted by taskId says which task it served (contract 3.5): its state and how many products it holds, whether or not the board still lists it. */ task?: { id: string; status: 'open' | 'closed'; total: number } } & WiredExtras
export type OverlayAnswer = { items?: OverlayEntry[]; lots?: Array<{ product_id: number; lots?: Lot[]; lots_more?: boolean }> } & WiredExtras
/** The dates of one row; `more` is set when the plan's limit cut them. */
type RowLots = Lot[] & { more?: boolean }
const withMore = (lots: readonly Lot[] | undefined, more: unknown): RowLots => Object.assign([...(lots ?? [])], more ? { more: true } : {})

/** Everything one wired screen is made of, kept raw so a by-id refresh or a write's patch can rebuild the rows without asking again. */
export type WiredRaw = { list: WiredList; overlay: Map<number, OverlayEntry>; lots: Map<number, RowLots>; branches: Branch[]; branchId: number; /** Several branches chosen for looking (two or more); `branchId` is then 0. */ branchIds?: number[]; extras: WiredExtras }

/** The branch ids of a `branchId` value: one id, or a comma list of the chosen ones. */
export const chosenBranchIds = (value: unknown): number[] => String(value ?? '').split(',').map(Number).filter(id => Number.isSafeInteger(id) && id > 0)

// ---- what is on the wire ----------------------------------------------------------------------------------------------------------------------------------

/** The server accepts these and no others from the page; the older list's `sessionId` and any stray key never go to /list. */
/** `taskId`: the list restricted to one count task's products (the task view). */
const LIST_KEYS = ['query', 'page', 'pageSize', 'stockState', 'brand', 'category', 'checkState', 'checkedOn', 'taskId'] as const
const present = (value: unknown): boolean => value !== '' && value !== undefined && value !== null

/** The /list query for the page's params. A sole branch is left out of the query (every row lists every active branch), so the read is the same one Products makes. */
export function wiredListParams(params: QueryParams, options: { omitBranch?: boolean; skipSummary?: boolean } = {}): QueryParams {
  const out: QueryParams = {}
  for (const key of LIST_KEYS) if (present(params[key])) out[key] = params[key]
  if (present(params.branchId) && !options.omitBranch) out.branchId = params.branchId
  // A grouping defines the order: the server refuses it beside a sort. The page sends none while a search is typed (and a groupBy that did arrive beside a query is ignored by the Worker).
  // The date order of the checks is the grouping "Last checked", never a sort.
  if (params.groupBy) out.groupBy = params.groupBy
  else out.sortBy = params.sortBy === 'name' ? 'name' : 'created'
  if (!params.groupBy) out.sortDirection = params.sortDirection === 'asc' ? 'asc' : 'desc'
  if (options.skipSummary) out.summary = 0
  return out
}

const PRODUCTS_STOCK_WORD: Record<string, string> = { in_stock: 'in_stock', low_stock: 'low', out_of_stock: 'out' }
/** What Products' own page sends, in its key order, so the string is the key of Products' answer in the shared store (api/productReadTransport.ts). Null when the scope is not one Products can hold. */
export function canonicalProductsQuery(wire: QueryParams): string | null {
  if (present(wire.query) || present(wire.checkState) || present(wire.checkedOn) || present(wire.ids) || present(wire.taskId)) return null
  // Several choices: Products' page asks its own way, so this answer is not stored as one of its answers.
  if ([wire.branchId, wire.stockState, wire.brand, wire.category].some(value => String(value ?? '').includes(','))) return null
  return buildQueryString({
    page: wire.page, pageSize: wire.pageSize, searchMode: 'AND', category: wire.category, brand: wire.brand, branchId: wire.branchId,
    stockState: PRODUCTS_STOCK_WORD[String(wire.stockState ?? '')], sort: `${wire.sortBy}_${wire.sortDirection}`, include: 'branch_stock,images,batches,tagged_lots',
  })
}

// ---- computed on the client --------------------------------------------------------------------------------------------------------------------------------

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** counted - now, or null when either is unknown (a viewer who may not see stock has no difference to show). */
export function countDifference(counted: number | null | undefined, now: number | null | undefined): number | null {
  return finite(counted) && finite(now) ? counted - now : null
}

/** The figure a Set writes: now + (counted - seen), never below 0 (sales since the count are kept). With no seen figure it is the counted figure itself. */
export function setToAmount(counted: number | null | undefined, seen: number | null | undefined, now: number | null | undefined): number | null {
  if (!finite(counted)) return null
  if (!finite(seen)) return counted
  return finite(now) ? Math.max(0, now + counted - seen) : null
}

export function branchesOf(items: readonly Row[]): Branch[] {
  const found = new Map<number, string>()
  for (const row of items) for (const entry of Array.isArray(row.branch_stock) ? row.branch_stock : []) {
    const id = Number(entry.branch_id)
    if (Number.isSafeInteger(id) && id > 0 && !found.has(id)) found.set(id, String(entry.branch_name ?? ''))
  }
  return [...found].sort((a, b) => a[0] - b[0]).map(([id, name]) => ({ id, name }))
}

function adaptRow(row: Row, raw: Pick<WiredRaw, 'branchId' | 'branchIds' | 'overlay' | 'lots'> & { damaged: Map<string, number> }): InventoryCheckProduct {
  const id = Number(row.id)
  const { branchId, branchIds } = raw
  // A branch with no row holds none; a row without the figure (no stock permission) stays without one.
  const stockAt = (at: number) => {
    if (!Array.isArray(row.branch_stock)) return undefined
    const entry = row.branch_stock.find(candidate => Number(candidate.branch_id) === at)
    return entry ? entry.quantity : 0
  }
  // Several branches: their stock added up, and unknown as soon as one of them is.
  const across = branchIds?.map(stockAt)
  const quantity = across ? (across.includes(undefined) ? undefined : across.includes(null) ? null : across.reduce<number>((sum, value) => sum + Number(value), 0)) : branchId ? stockAt(branchId) : row.stock_quantity
  const lots: RowLots | undefined = raw.lots.get(id) ?? (row.lots ? withMore(row.lots, row.lots_more) : undefined)
  const heldHere = (lot: Lot) => (lot.branches ?? []).some(candidate => (branchIds ? branchIds.includes(Number(candidate.branch_id)) : !branchId || Number(candidate.branch_id) === branchId) && Number(candidate.quantity ?? 1) > 0)
  const received = lots?.map(lot => lot.received_at).filter((value): value is string => typeof value === 'string' && value !== '').sort().pop()
  const expiry = lots?.filter(heldHere).map(lot => lot.expiry_date).filter((value): value is string => typeof value === 'string' && value !== '').sort()[0]
  const overlay = raw.overlay.get(id)
  const check = overlay?.check
  const product: InventoryCheckProduct = {
    id, name: String(row.name ?? ''), sku: row.sku as string | null | undefined, barcode: row.barcode as string | null | undefined, image_path: row.image_path as string | null | undefined,
    unit: row.unit as string | null | undefined, brand: row.brand as string | null | undefined, category: row.category as string | null | undefined,
    parent_id: row.parent_id as number | string | null | undefined, checkable: true, matches_filters: true,
    group_key: row.group_key as string | undefined,
    ...(quantity === undefined ? {} : { quantity: quantity ?? null }),
    ...(branchIds && branchIds.some(at => raw.damaged.has(`${id}:${at}`)) ? { damaged_quantity: branchIds.reduce((sum, at) => sum + (raw.damaged.get(`${id}:${at}`) ?? 0), 0) }
      : raw.damaged.has(`${id}:${branchId}`) || raw.damaged.has(`${id}:0`) ? { damaged_quantity: raw.damaged.get(`${id}:${branchId}`) ?? raw.damaged.get(`${id}:0`) } : {}),
    ...(received ? { latest_received_at: received } : {}), ...(expiry ? { next_expiry_date: expiry } : {}),
  }
  // The prices the row already carries (the server cut them without the price grant); inventoryPriceFacts reads them.
  for (const key of PRICE_KEYS) if (Object.hasOwn(row, key)) (product as Record<string, unknown>)[key] = row[key]
  // The stock thresholds the same way (stock grant only, cut by the Worker otherwise): the row's stock figure and the detail's badge are judged on the product's own numbers, as Products judges them.
  for (const key of STOCK_THRESHOLD_KEYS) if (Object.hasOwn(row, key)) (product as Record<string, unknown>)[key] = row[key]
  // The product's own expiry window, which the Worker sends with the received facts (expiry_date's group): the detail tiers the date on it, as POS does.
  if (Object.hasOwn(row, 'expiry_alert_days')) (product as Record<string, unknown>).expiry_alert_days = row.expiry_alert_days
  // The cost keys the same way: the Worker sends them only to a viewer who may see cost, so a row either carries them or has none. The page draws them only for a viewer canViewAcquisitionCosts allows.
  for (const key of COST_KEYS) if (Object.hasOwn(row, key)) (product as Record<string, unknown>)[key] = row[key]
  // Several branches: a row shows the latest count among them (state, who, when) but none of its quantities. Those belong to one branch and the stock shown is their sum.
  const checkedAt = branchId || (branchIds ? Number(check?.branch_id) || 0 : 0)
  if (branchId || branchIds) {
    product.check_status = check ? (check.state === 'issue' ? 'issue' : 'ok') : 'not_checked'
    if (checkedAt) product.check_branch_id = checkedAt
    if (check) {
      product.check_note = check.note; product.check_at = check.at; product.check_session_id = check.session_id
      if (check.by) product.check_by = check.by
      product.check_approval = check.approval ?? null
    }
    if (check && branchId) {
      product.check_counted_quantity = check.counted_quantity ?? null
      product.check_seen_quantity = check.seen_quantity ?? null
      product.check_before = check.before_quantity ?? null
      product.check_difference = countDifference(check.counted_quantity, quantity)
      product.check_set_to = setToAmount(check.counted_quantity, check.seen_quantity, quantity)
      // A count typed on some received dates is measured on those dates only: counted - seen over its own lines, never against the whole branch (counting one of two dates is not a shortage).
      if (check.lots?.length) {
        product.check_lines = check.lots
        if (check.lots.every(line => finite(line.seen))) product.check_difference = check.lots.reduce((sum, line) => sum + line.counted - (line.seen as number), 0)
      }
    }
    if (overlay?.pending) { product.check_pending = true; if (overlay.pending_session_id) product.pending_session_id = overlay.pending_session_id }
  }
  if (overlay) product.last_change_at = overlay.last_change_at
  // The received dates this branch holds, for a count typed per date (ic_lot_counts). Nothing is read for them: the rows already carry the lots.
  if (branchId && lots?.length) {
    const held = lots.flatMap(lot => {
      const at = (lot.branches ?? []).find(candidate => Number(candidate.branch_id) === branchId)
      // Only a date that holds stock here (owner, 14 Nov: lists show only batches with stock): an empty date is never a line, so "matches stock" cannot write a zero for it.
      return at && Number(lot.id) > 0 && Number(at.quantity) > 0 ? [{ batchId: Number(lot.id), receivedAt: lot.received_at ?? null, expiry: lot.expiry_date ?? null, quantity: Number(at.quantity), lotCode: lot.lot_code ? String(lot.lot_code) : null, batchNumber: lot.batch_number ?? null }] : []
    })
    // Always set once the list carried the dates (an empty list means no batch holds stock here): the count popover draws from it at first paint and reads nothing unless lots_more.
    product.lot_rows = held
    // The dates this branch holds at 0 ride along (read from the same row, no request): a counter who finds units on one needs a way to enter them. Never part of "matches stock".
    const empty = lots.flatMap(lot => {
      const at = (lot.branches ?? []).find(candidate => Number(candidate.branch_id) === branchId)
      return at && Number(lot.id) > 0 && !(Number(at.quantity) > 0) ? [{ batchId: Number(lot.id), receivedAt: lot.received_at ?? null, expiry: lot.expiry_date ?? null, quantity: 0, lotCode: lot.lot_code ? String(lot.lot_code) : null, batchNumber: lot.batch_number ?? null }] : []
    })
    if (empty.length) product.empty_lot_rows = empty
    if (lots.more) product.lots_more = true
    // Units no received date holds, read-only: the branch total minus the dates (only when every date is known).
    const unlotted = !lots.more && finite(quantity) ? quantity - held.reduce((sum, row) => sum + row.quantity, 0) : 0
    if (unlotted > 0) product.unlotted_quantity = unlotted
  }
  if (row.is_group) { product.is_group = true; product.checkable = false }
  return product
}

type WholeSummary = { tooLarge: true } | { tooLarge?: false; ok: number; issue: number; not_checked: number; total: number; pending?: number; waiting?: number; days?: CheckDay[] }
/** The summary as one whole answer, or undefined when it lacks a count: a partial summary (an older Worker's) must not be completed with figures from elsewhere. */
function wholeSummary(summary: WiredSummary | undefined): WholeSummary | undefined {
  if (!summary) return undefined
  if (summary.tooLarge === true) return { tooLarge: true }
  const { ok, issue, not_checked, total, pending, waiting, days } = summary
  return [ok, issue, not_checked, total].every(finite) ? { ok: ok as number, issue: issue as number, not_checked: not_checked as number, total: total as number, ...(finite(pending) ? { pending } : {}), ...(finite(waiting) ? { waiting } : {}), ...(days ? { days } : {}) } : undefined
}

/** The page's own result shape (the check-status list's), built from the raw wired answers: the rest of the page reads it as it read the older list. */
export function wiredResult(raw: WiredRaw, previous?: { summary?: Record<string, unknown> } | null) {
  const { list } = raw
  const damaged = new Map<string, number>()
  for (const group of list.tagged_lots ?? []) {
    // Every held tag counts (broken, expired, opened, damaged ...): they all left sellable stock, as the older reader summed them.
    for (const key of [`${Number(group.product_id)}:${Number(group.branch_id)}`, `${Number(group.product_id)}:0`]) damaged.set(key, (damaged.get(key) ?? 0) + Number(group.quantity ?? 0))
  }
  // The cards show ONE answer's figures: the one this load brought (the overlay's, or a list that named the branch), else the whole summary the screen already holds (a page step asks for none).
  // An answer is whole (every count, and the days that go with them) or it says tooLarge; anything else carries no figure and the cards stay unknown, never 0 and never half old, half new.
  const incoming = wholeSummary(raw.extras.summary), last = wholeSummary(previous?.summary as WiredSummary | undefined)
  const answer = raw.extras.summary === undefined ? last : incoming
  const summary = !answer ? undefined : answer.tooLarge === true ? { tooLarge: true as const }
    : { not_checked: answer.not_checked, in_check: 0, ok: answer.ok, issue: answer.issue, total: answer.total, ...(answer.pending !== undefined ? { pending: answer.pending } : {}), ...(answer.waiting !== undefined ? { waiting: answer.waiting } : {}), ...(answer.days ? { days: answer.days } : {}) }
  return {
    wired: true as const, simple: true as const, items: list.items.map(row => adaptRow(row, { ...raw, damaged })), total: list.total, page: list.page, pageSize: list.pageSize, totalPages: list.totalPages, grouping: list.grouping,
    branches: raw.branches, promotionRules: Array.isArray(list.promotion_rules) ? list.promotion_rules : [], ...(summary ? { summary } : {}), ...(raw.extras.capabilities ? { capabilities: raw.extras.capabilities } : {}),
  }
}

// ---- loading -----------------------------------------------------------------------------------------------------------------------------------------------

export type WiredDeps = {
  readList: (params: QueryParams, signal?: AbortSignal) => Promise<WiredList>
  readOverlay: (params: { branchId: number | string; ids: number[]; lots?: boolean; summary?: boolean }, signal?: AbortSignal) => Promise<OverlayAnswer>
  /** The Products answer held in tab memory for this query string, or null. */
  peek: (query: string) => unknown
  prime: (query: string, payload: unknown, versions?: Record<string, number | string | null>) => void
  /** The device search index's ranked ids for typed text (best first), or null while the index cannot answer. */
  rank: (text: string) => { ids: number[]; total: number } | null
}
export type WiredAccess = { stock: boolean; barcode: boolean; received: boolean }
export type WiredLoadArgs = {
  params: QueryParams
  /** What the screen already learned: the branches (a sole branch is left out of the query) and extras a Products-held answer cannot carry. */
  known?: { branches?: Branch[]; extras?: WiredExtras } | null
  /** A list answer already in hand (the open request, passed through a remount): no second list request. */
  seed?: WiredList | null
  skipSummary: boolean
  /** After a write or a Refresh: ask the server (its own cache is shared and cheap) instead of reading the Products answer held in this tab. */
  bypassStore?: boolean
  access: WiredAccess
  deps: WiredDeps
  signal?: AbortSignal
}
export type WiredLoad = { raw: WiredRaw; fromStore: boolean; listRequests: number }

/** Used only until the server says how many ids an overlay read may carry (list.overlay_ids, the plan's limit). */
const OVERLAY_CHUNK_UNTIL_TOLD = 100
const isList = (value: unknown): value is WiredList => !!value && typeof value === 'object' && Array.isArray((value as WiredList).items)
/** A 404 with no code, or with the generic `not_found`: the route itself is absent (ic_wired is OFF). Any other code is a real answer about a missing thing. */
export function isSwitchOff404(cause: unknown): boolean {
  const { status, code } = (cause ?? {}) as { status?: unknown; code?: unknown }
  return status === 404 && (code === undefined || code === null || code === 'not_found')
}
export class NotWired extends Error { constructor() { super('ic_wired is off'); this.name = 'NotWired' } }

const ids = (items: readonly Row[]): number[] => items.map(row => Number(row.id)).filter(id => Number.isSafeInteger(id) && id > 0)

/** The by-id read of a few rows (a refresh of changed ones): their Products rows and their overlay, nothing else. */
export async function readWiredRows(rowIds: number[], branchId: number | string, deps: WiredDeps, access: WiredAccess, signal?: AbortSignal, options: { summary?: boolean } = {}):Promise<{ ids: number[]; items: Row[]; tagged: Tagged[]; overlay: OverlayEntry[]; lots: Array<{ product_id: number; lots?: Lot[] }>; summary?: WiredSummary }> {
  // summary=0 on both reads: the page keeps the figures it holds, and a list that names the branch would otherwise build them (a count, a seek and the sets) only to be thrown away.
  const list = await deps.readList({ ids: rowIds.join(','), ...(branchId ? { branchId } : {}), summary: 0 }, signal)
  const overlay = branchId ? await deps.readOverlay({ branchId, ids: rowIds, lots: access.received && list.items.some(row => !('lots' in row)), ...(options.summary ? {} : { summary: false }) }, signal) : {}
  return { ids: rowIds, items: list.items, tagged: list.tagged_lots ?? [], overlay: overlay.items ?? [], lots: overlay.lots ?? [], ...(overlay.summary ? { summary: overlay.summary } : {}) }
}

export async function loadWired(args: WiredLoadArgs): Promise<WiredLoad> {
  const { params, deps, access, signal } = args
  const sole = args.known?.branches?.length === 1 ? args.known.branches[0].id : 0
  // A sole branch is left out of the query unless the read is restricted by a check (status or date) or to a task: those are per branch, so the server must be told which (a task's own branch is required).
  const wire = wiredListParams(params, { omitBranch: !!sole && !present(params.checkState) && !present(params.checkedOn) && !present(params.taskId), skipSummary: args.skipSummary })
  const page = Number(wire.page) || 1, pageSize = Number(wire.pageSize) || 20
  const filtered = present(wire.stockState) || present(wire.brand) || present(wire.category) || present(wire.checkState) || present(wire.checkedOn) || present(wire.taskId)

  // Typed text goes through the device search index, as the pickers do: the ranked ids of the page are read by id. A viewer who may not see barcodes is searched by the server
  // (exact codes only, so a partial code can never be rebuilt from the index), and so is any scope with a filter or a check state.
  let ranked: { ids: number[]; total: number } | null = null
  if (present(wire.query) && access.barcode && !filtered && !wire.groupBy) ranked = deps.rank(String(wire.query))

  let list: WiredList | null = args.seed ?? null
  let fromStore = false
  let listRequests = 0
  if (!list && ranked) {
    if (!ranked.total) list = { items: [], total: 0, page, pageSize, totalPages: 1 }
    else {
      const pageIds = ranked.ids.slice((page - 1) * pageSize, page * pageSize)
      const found = pageIds.length ? await deps.readList({ ids: pageIds.join(','), ...(wire.branchId ? { branchId: wire.branchId } : {}) }, signal) : { items: [] as Row[] } as WiredList
      listRequests += pageIds.length ? 1 : 0
      const order = new Map(pageIds.map((id, index) => [id, index]))
      list = { ...found, items: [...found.items].sort((a, b) => (order.get(Number(a.id)) ?? 0) - (order.get(Number(b.id)) ?? 0)), total: ranked.total, page, pageSize, totalPages: Math.max(1, Math.ceil(ranked.total / pageSize)) }
    }
  }
  const canonical = ranked || wire.groupBy ? null : canonicalProductsQuery(wire)
  // The shared store holds the Products answer for this very query: no list request. A viewer who may not see stock never reads stock from it (the server cuts it from the IC answer).
  if (!list && canonical && access.stock && !args.bypassStore) {
    const held = deps.peek(canonical)
    if (isList(held)) { list = held; fromStore = true }
  }
  if (!list) {
    try { list = await deps.readList(wire, signal) } catch (cause) {
      // Only the route being absent says "not wired": a 404 that carries another code is the server answering about something it found missing (a task that no longer exists), and the tab stays wired.
      if (isSwitchOff404(cause)) throw new NotWired()
      throw cause
    }
    listRequests += 1
    if (!isList(list) || list.wired !== true) throw new NotWired()
    // An answer that is exactly Products' answer goes to Products' store; a projected one stays here.
    if (canonical && list.projected === false) {
      const { wired: _wired, projected: _projected, summary: _summary, capabilities: _capabilities, ...asProducts } = list
      deps.prime(canonical, asProducts, {})
    }
  }

  const branches = branchesOf(list.items).length ? branchesOf(list.items) : args.known?.branches ?? []
  // Counts are per branch, so the overlay waits for a chosen branch. A shop with one branch gets it chosen by the page from `branches` (a remount that takes this answer along):
  // the overlay is then asked once, on that remount, and never twice.
  const chosen = chosenBranchIds(params.branchId)
  const branchId = chosen.length === 1 ? chosen[0] : 0, branchIds = chosen.length > 1 ? chosen : undefined
  const overlayBranch = branchIds ? branchIds.join(',') : branchId
  const overlay = new Map<number, OverlayEntry>(), lots = new Map<number, RowLots>()
  let extras: WiredExtras = { summary: list.summary, capabilities: list.capabilities }
  if (overlayBranch) {
    const wanted = ids(list.items)
    const needLots = access.received && list.items.some(row => !('lots' in row))
    const chunk = Number.isSafeInteger(list.overlay_ids) && (list.overlay_ids as number) > 0 ? (list.overlay_ids as number) : OVERLAY_CHUNK_UNTIL_TOLD
    for (let start = 0; start < wanted.length; start += chunk) {
      // A step inside a scope whose figures the page holds asks for none (the list skipped them too): the held whole summary stays, as one answer.
      const answer = await deps.readOverlay({ branchId: overlayBranch, ids: wanted.slice(start, start + chunk), lots: needLots, ...(args.skipSummary ? { summary: false } : {}) }, signal)
      for (const entry of answer.items ?? []) overlay.set(Number(entry.product_id), entry)
      for (const entry of answer.lots ?? []) lots.set(Number(entry.product_id), withMore(entry.lots, entry.lots_more))
      // The overlay's summary replaces the list's as a whole (never key by key); one that is not a whole answer leaves the list's in place.
      if (answer.summary || answer.capabilities) extras = { summary: wholeSummary(answer.summary) ? answer.summary : extras.summary, capabilities: answer.capabilities ?? extras.capabilities }
    }
  }
  // A Products-held answer carries neither the check counts nor the capabilities: what the screen already learned stands in until an answer brings them.
  if (fromStore) extras = { summary: extras.summary, capabilities: extras.capabilities ?? args.known?.extras?.capabilities }
  return { raw: { list, overlay, lots, branches, branchId, ...(branchIds ? { branchIds } : {}), extras }, fromStore, listRequests }
}

/** Put refreshed rows (by id) into the raw screen: the page keeps its order and everything else. */
export function mergeWiredRows(raw: WiredRaw, fresh: Awaited<ReturnType<typeof readWiredRows>>): WiredRaw {
  const byId = new Map(fresh.items.map(row => [Number(row.id), row]))
  const taggedIds = new Set(fresh.ids)
  const overlay = new Map(raw.overlay), lots = new Map(raw.lots)
  for (const id of fresh.ids) { overlay.delete(id); lots.delete(id) }
  for (const entry of fresh.overlay) overlay.set(Number(entry.product_id), entry)
  for (const entry of fresh.lots) lots.set(Number(entry.product_id), withMore(entry.lots, (entry as { lots_more?: boolean }).lots_more))
  return { ...raw, overlay, lots, ...(wholeSummary(fresh.summary) ? { extras: { ...raw.extras, summary: fresh.summary } } : {}), list: { ...raw.list, items: raw.list.items.map(row => byId.get(Number(row.id)) ?? row),
    tagged_lots: [...(raw.list.tagged_lots ?? []).filter(group => !taggedIds.has(Number(group.product_id))), ...fresh.tagged] } }
}

/**
 * The raw answers after a Set from the row: the row and its received dates take the writer's own figures (an answer, or the figures a stale-quantity refusal carries),
 * so the page shows them with no read at all. The same patch the Products page applies; the row is rebuilt from the patched raw, never re-asked.
 */
export function patchWiredRaw(raw: WiredRaw, answer: StockWriteAnswer | StockConflictAnswer): WiredRaw {
  const apply = <T extends Parameters<typeof patchProductFromStockAnswer>[0]>(row: T): T => 'after' in answer ? patchProductFromStockAnswer(row, answer) : patchProductFromStockConflict(row, answer)
  const lots = new Map(raw.lots)
  const held = lots.get(answer.productId)
  if (held) lots.set(answer.productId, withMore(apply({ id: answer.productId, lots: held }).lots as Lot[] | undefined ?? held, held.more))
  return { ...raw, lots, list: { ...raw.list, items: raw.list.items.map(row => Number(row.id) === answer.productId ? apply(row) : row) } }
}

/**
 * A row's received dates replaced by the server's word of NOW (GET /lots for one product, or the dates a refused incomplete count answers): the dates that hold stock are exactly those listed, in the
 * order listed; a date the row carried that is not listed holds nothing here any more (kept at 0, so it moves to the empty dates). The branch quantity moves by what the stocked dates moved, as a
 * refused stale figure does (staleLotFigures), so units no date holds stay the same. `more` (the answer was cut at the plan's limit) only adds and updates: a date it does not list may still hold stock.
 * Never reads anything; the row is rebuilt from the patched raw like every other patch.
 */
export function patchWiredLots(raw: WiredRaw, productId: number, answer: { lots: readonly InventoryCheckLotRow[]; more?: boolean }): WiredRaw {
  const branchId = raw.branchId
  const row = raw.list.items.find(candidate => Number(candidate.id) === productId)
  if (!row || !branchId) return raw
  const held: readonly Lot[] = raw.lots.get(productId) ?? row.lots ?? []
  const heldById = new Map(held.map(lot => [Number(lot.id), lot]))
  const listed = new Map(answer.lots.map(lot => [lot.batchId, lot]))
  const quantityHere = (lot: Lot | undefined) => Math.max(0, Number(lot?.branches?.find(candidate => Number(candidate.branch_id) === branchId)?.quantity ?? 0))
  const withQuantity = (lot: Lot, quantity: number): Lot => ({ ...lot, branches: [...(lot.branches ?? []).filter(candidate => Number(candidate.branch_id) !== branchId), { branch_id: branchId, quantity }] })
  const stocked: Lot[] = answer.lots.map(lot => withQuantity(heldById.get(lot.batchId) ?? { id: lot.batchId, received_at: lot.receivedAt, expiry_date: lot.expiry, lot_code: lot.lotCode ?? null, batch_number: lot.batchNumber ?? null }, lot.quantity))
  const others = held.filter(lot => !listed.has(Number(lot.id)))
  // What the stocked dates moved, when both lists are whole: each listed date by its new figure, every date no longer listed by what it held. A cut list (the row's or the answer's), or a row that carried
  // no dates at all, cannot say what the branch total did, so it is left as it is.
  const carried = raw.lots.has(productId) || Array.isArray(row.lots)
  const whole = carried && !answer.more && !(held as RowLots).more
  let moved = 0
  if (whole) moved = answer.lots.reduce((sum, lot) => sum + lot.quantity - quantityHere(heldById.get(lot.batchId)), 0) - others.reduce((sum, lot) => sum + quantityHere(lot), 0)
  // A date the server no longer lists holds nothing here: it stays on the row at 0 (a date this branch never held stays as it is).
  const emptied = (lot: Lot) => answer.more || !(lot.branches ?? []).some(candidate => Number(candidate.branch_id) === branchId) ? lot : withQuantity(lot, 0)
  const lots = withMore([...stocked, ...others.map(emptied)], answer.more)
  const items = raw.list.items.map(candidate => Number(candidate.id) !== productId || !Array.isArray(candidate.branch_stock) ? candidate
    : { ...candidate, branch_stock: candidate.branch_stock.map(entry => Number(entry.branch_id) === branchId ? { ...entry, quantity: Math.max(0, Number(entry.quantity ?? 0) + moved) } : entry) })
  return { ...raw, lots: new Map(raw.lots).set(productId, lots), list: { ...raw.list, items } }
}

// ---- which server this is ----------------------------------------------------------------------------------------------------------------------------------

export type WiredMode = 'unknown' | 'wired' | 'old'
const MODE_TTL_MS = 5 * 60_000
let mode: WiredMode = 'unknown'
let modeAt = 0
/** What this tab last learned about the server (a 404 from /list means the switch is off). It expires, so a switch turned on is found without a reload. */
export const wiredMode = (now: number = Date.now()): WiredMode => (now - modeAt > MODE_TTL_MS ? 'unknown' : mode)
export function rememberWiredMode(next: WiredMode, now: number = Date.now()): void { mode = next; modeAt = now }
