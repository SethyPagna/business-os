import { readFileSync } from 'node:fs'
import { createHarness } from './mountedComponentHarness.ts'
import { APP_NAVIGATION_EVENT } from '../src/app/pathRouting.ts'
import * as dirtyWork from '../src/utils/dirtyWork.ts'
import { reasonsDouble } from './stockReasonPick.ts'

// One world for the count-task page tests: the real Inventory page mounted on the harness, a Worker double that answers the task routes the way
// docs/contracts/inventory-check-tasks-20261119.md says, and every request recorded in order. The page itself, the hook, the drafts and the store are real.
export const pack = (language: 'en' | 'km') => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
const FIELDS = { inventory_check_show_price: true, inventory_check_show_barcode: true, inventory_check_show_category: true, inventory_check_show_brand: true, inventory_check_show_stock: true, inventory_check_show_received: true }
export type Viewer = 'admin' | 'employee' | 'issuer' | 'neither'
export const viewerUser = (viewer: Viewer) => viewer === 'admin' ? { id: 1, username: 'boss', role_code: 'admin', permissions: { inventory: true, inventory_checks: true, ...FIELDS } }
  : viewer === 'employee' ? { id: 7, username: 'sok', role_code: 'employee', permissions: { inventory: true, inventory_checks: true, ...FIELDS } }
    : viewer === 'issuer' ? { id: 8, username: 'dara', role_code: 'employee', permissions: { inventory: true, inventory_checks: true, inventory_check_issue: true, 'inventory_checks:tasks': false, ...FIELDS } }
      : { id: 9, username: 'vann', role_code: 'employee', permissions: { inventory: true, inventory_checks: true, 'inventory_checks:tasks': false, ...FIELDS } }

export type BoardTask = { id: string; branch_id: number; title: string; status: 'open' | 'closed'; revision: number; issued_at: string; issued_by?: string; closed_at: string | null; total: number; done: number; at_close?: true; removed: number
  selection: { kind: 'ids' } | { kind: 'filters'; filters: Record<string, string> } | null; picked_up_by: string | null; picked_up_at: string | null; mine: boolean; pickup_session_id?: string; can_pickup: boolean; can_release: boolean; can_close: boolean
  task_no?: number; approval_state?: 'waiting' | 'approved' | null; waiting_at?: string | null; can_approve?: boolean; approve_blocked?: 'own_count'; can_recount?: boolean }
export const task = (id: string, over: Partial<BoardTask> = {}): BoardTask => ({ id, branch_id: 1, title: '', status: 'open', revision: 0, issued_at: '2026-11-18T03:00:00.000Z', issued_by: 'boss', closed_at: null, total: 4, done: 0, removed: 0, selection: { kind: 'ids' },
  picked_up_by: null, picked_up_at: null, mine: false, can_pickup: true, can_release: false, can_close: false, ...over })

const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
const docListeners = new Map<string, Set<EventListener>>()
const applyLocation = (url: string) => { const next = new URL(url, 'https://admin.example.test/'); Object.assign(window.location, { href: next.href, pathname: next.pathname, search: next.search, hash: next.hash }) }
function installWindow() {
  listeners.clear()
  window.addEventListener = (type: string, listener: unknown) => { if (listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(listener as EventListenerOrEventListenerObject) } }
  window.removeEventListener = (type: string, listener: unknown) => { if (listener) listeners.get(type)?.delete(listener as EventListenerOrEventListenerObject) }
  window.dispatchEvent = event => { for (const listener of [...listeners.get(event.type) ?? []]) { if (typeof listener === 'function') listener.call(window, event); else listener.handleEvent(event) }; return true }
  // The harness document keeps no listeners: the page's foreground listener needs a real one.
  docListeners.clear()
  document.addEventListener = (type: string, listener: unknown) => { if (listener) { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type)!.add(listener as EventListener) } }
  document.removeEventListener = (type: string, listener: unknown) => { if (listener) docListeners.get(type)?.delete(listener as EventListener) }
  document.dispatchEvent = (event: Event) => { for (const listener of [...docListeners.get(event.type) ?? []]) listener.call(document, event); return true }
  // As in a browser: pushState without a url keeps the address (the bottom sheet pushes one so that Back closes it).
  window.history.pushState = (_s, _u, url) => { if (url != null) applyLocation(String(url)) }
  window.history.replaceState = (_s, _u, url) => { if (url != null) applyLocation(String(url)) }
}
export const open = (section: string) => applyLocation(`https://admin.example.test/inventory#hub:inventory:${section}`)

export type Call = { route: string; params: Record<string, unknown> }
export async function createTasksWorld(options: { branches?: Array<{ id: number; name: string }>; products?: number; /** Rewrites a source module as it loads (a planted defect for a test that must catch it). */ mutateSource?: (key: string, code: string) => string } = {}) {
  const harness = await createHarness({ observe: ['api/actorReadScope.ts', 'utils/dirtyWork.ts'], ...(options.mutateSource ? { mutateSource: options.mutateSource } : {}) })
  installWindow()
  open('products')
  const branches = options.branches ?? [{ id: 1, name: 'Main' }]
  const world = {
    harness, calls: [] as Call[], branches,
    board: [] as BoardTask[], capabilities: { issue: true, work: true, maxProducts: 300, maxOpenTasks: 30 },
    boardStatus: 200,
    productCount: options.products ?? 25,
    /** The products of each task, by task id. */
    taskProducts: new Map<string, number[]>(),
    /** What the server knows of each product's latest count: its time. */
    checks: new Map<number, { at: string; state: 'done' | 'issue'; counted_quantity: number; /** A count waiting for approval, and the branch it was made at (the server names it when several branches are asked). */ approval?: 'waiting'; branch_id?: number }>(),
    failures: {} as Record<string, unknown>,
    /** The counts made outside a task (`GET /sessions?view=outside`): the waiting and open ones, then the rest. */
    outside: { active: [] as Array<Record<string, unknown>>, done: [] as Array<Record<string, unknown>> },
    /** Set: the read of those counts waits for it. */
    holdOutside: null as Promise<void> | null,
    /** Holds the next list reads until it resolves: the page is then loading. */
    holdList: null as Promise<void> | null,
    /** True: that read fails, every time. */
    outsideDown: false,
    outsideMore: false,
    /** Set: a read of one branch answers that branch's tasks and counts only, as the server does. */
    oneBranchRows: false,
    /** Extra counts the list and overlay summaries carry (an approver's `waiting`). */
    summaryExtra: {} as Record<string, number>,
    /** What a details read answers beyond the board row, by task id: the units that differ, the history, how it closed. */
    details: new Map<string, { stock_differences?: Array<Record<string, unknown>> | null; events?: Array<Record<string, unknown>>; closed?: Record<string, unknown> | null }>(),
    notices: [] as Array<{ text: string; tone: string }>,
    /** What a count's history read answers. */
    history: [] as Array<Record<string, unknown>>,
    guard: null as null | ReturnType<typeof dirtyWork.getDirtyWork>,
    user: viewerUser('employee') as ReturnType<typeof viewerUser>,
    language: 'en' as 'en' | 'km',
    closeTaskOnSubmit: true,
    /** False: the device is offline (the app's canWriteToServer), so every write is refused before it is sent. */
    online: true,
    /** The state the list reports for a task the board does not list (an old one). */
    offBoardStatus: 'closed' as 'open' | 'closed',
    /** True: the list answers a task view without the task's total (an older Worker), so the page must draw no "Products:" figure. */
    omitTaskTotal: false,
    /** A viewer who may not see staff identity gets no issued_by key at all (contract 3.1). */
    hideIssuer: false,
    /** The answer of a submission says the task closed even when part of it is left (a closed-elsewhere race). */
    forceClosed: false,
    /** A fixed board version (the Worker's cheap-refresh key); null = a new one per request. */
    fixedVersion: null as string | null,
    versionSeq: 0,
    /** How many pages of closed tasks the Worker has. */
    closedPages: 1,
    productsPerSubmission: 40,
    /** While set, GET /tasks waits for it (a first open shows its skeleton until the answer arrives). */
    hold: null as Promise<void> | null,
    /** The write identity of the signed-in account: a mounted page freezes it when it opens, and an account or server switch moves it on (the real one only ever goes up). */
    identityEpoch: 1,
    count: (route: string) => world.calls.filter(call => call.route === route).length,
    ofRoute: (route: string) => world.calls.filter(call => call.route === route),
    reset: () => { world.calls.length = 0 },
    mount: async () => {
      const words = pack(world.language)
      const app = {
        user: world.user, page: 'inventory', authReady: true, canWriteToServer: world.online, language: world.language, settings: { navigation_mode: 'sections' }, AccessDenied: () => 'Access denied',
        t: (key: string) => words[key] ?? key, notify: (text: string, tone: string) => { world.notices.push({ text, tone }) },
        // The app's guard in miniature: a hub switch or a page leave with dirty work raises the three-option guard (it is recorded here) and goes nowhere.
        navigateTo: (page: string, anchor?: string) => {
          const dirty = dirtyWork.getDirtyWork()
          if (dirty.length) { world.guard = dirty; return }
          window.history.pushState(null, '', `/inventory#${anchor || ''}`)
          window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, { detail: { page, path: '/inventory', anchor } }))
        },
        navigate: (anchor: string) => { window.history.pushState(null, '', `/inventory#${anchor}`); window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, { detail: { page: 'inventory', path: '/inventory', anchor } })) },
      }
      return harness.mount({ component: 'components/inventory/InventoryChecksPage.tsx', app, doubles: doubles(), props: {} })
    },
  }
  const record = (route: string, params: Record<string, unknown> = {}) => { world.calls.push({ route, params: { ...params } }) }
  const rowOf = (id: number) => ({ id, name: `Product ${id}`, unit: 'pcs', barcode: `BC${1000 + id}`, stock_quantity: 8, branch_stock: world.branches.map(branch => ({ branch_id: branch.id, branch_name: branch.name, quantity: 8 })) })
  const overlayEntry = (id: number) => { const check = world.checks.get(id); return { product_id: id, last_change_at: null, ...(check ? { check: { state: check.state, counted_quantity: check.counted_quantity, seen_quantity: 8, note: null, at: check.at, session_id: 's-x', by: 'alice', ...(check.approval ? { approval: check.approval, before_quantity: 8 } : {}), ...(check.branch_id ? { branch_id: check.branch_id } : {}) } } : {}) } }
  const fail = (key: string) => { const failure = world.failures[key]; if (failure) { delete world.failures[key]; throw failure } }
  const mark = (id: string, patch: Partial<BoardTask>) => { const row = world.board.find(candidate => candidate.id === id); if (row) Object.assign(row, patch) }
  const doubles = () => ({
    ...reasonsDouble,
    'utils/dirtyWork.ts': dirtyWork,
    'api/actorReadScope.ts': { captureActorReadScope: () => ({ authority: 'test', channel: 'inventoryChecks', revision: '1' }), captureActorWriteIdentity: () => ({ owner: 'test', epoch: world.identityEpoch }), isActorReadScopeCurrent: () => true, isActorWriteIdentityCurrent: (identity?: { owner?: string; epoch?: number }) => identity?.owner !== 'test' || identity.epoch === world.identityEpoch },
    'api/productReadTransport.ts': { peekProductSearch: () => null, primeProductSearch: () => {}, getProductFilters: async () => ({ brands: ['Dior', 'Lancome'], categories: [] }) },
    'api/branchTransport.ts': { getBranches: async () => { record('branches'); fail('branches'); return world.branches.map(branch => ({ is_active: 1, ...branch })) } },
    'api/inventoryChecksTransport.ts': {
      captureInventoryCheckWriteScope: (context: unknown, isCurrent: unknown) => ({ context, readScope: {}, writeIdentity: {}, isCurrent }),
      readInventoryCheckProducts: async (params: Record<string, unknown>) => { record('products-old', params); if (world.failures.olderList) return { items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 }; throw Object.assign(new Error('the older list must not be read'), { status: 500 }) },
      readInventoryCheckList: async (params: Record<string, unknown>) => {
        record('list', params); fail('list')
        if (world.holdList) await world.holdList
        const ids = params.taskId ? world.taskProducts.get(String(params.taskId)) ?? [] : Array.from({ length: world.productCount }, (_v, index) => index + 1)
        const page = Number(params.page) || 1, pageSize = Number(params.pageSize) || 20
        return { wired: true, projected: false, items: ids.slice((page - 1) * pageSize, page * pageSize).map(rowOf), total: ids.length, page, pageSize, totalPages: Math.max(1, Math.ceil(ids.length / pageSize)), overlay_ids: 150,
          ...(params.summary === 0 ? {} : { summary: { ok: 0, issue: 0, not_checked: ids.length, total: ids.length, days: [{ day: '2026-11-18', count: 3 }], ...world.summaryExtra } }), capabilities: { productsPerSubmission: world.productsPerSubmission },
          ...(params.taskId ? { task: { id: String(params.taskId), status: world.board.find(row => row.id === params.taskId)?.status ?? world.offBoardStatus, ...(world.omitTaskTotal ? {} : { total: ids.length }) } } : {}) }
      },
      readInventoryCheckOverlay: async (params: { ids: number[]; branchId?: number | string; summary?: boolean }) => { record('overlay', { ids: params.ids.join(','), branchId: params.branchId, summary: params.summary }); return { items: params.ids.map(overlayEntry), ...(params.summary === false ? {} : { summary: { ok: 0, issue: 0, not_checked: 1, total: 1, days: [{ day: '2026-11-18', count: 3 }], ...world.summaryExtra } }) } },
      readInventoryCheckLots: async () => ({ lots: [] }),
      readInventoryCheckSessions: async (params: Record<string, unknown>) => { record('sessions', params); return { items: (world.failures.sessionItems as unknown[]) ?? [], total: ((world.failures.sessionItems as unknown[]) ?? []).length, page: 1, pageSize: 20 } },
      readInventoryCheckOutsideCounts: async (params: { branchId: string; page: number; pageSize: number }) => {
        record('outside', params)
        if (world.holdOutside) await world.holdOutside
        if (world.outsideDown) throw new Error('offline')
        const active = world.oneBranchRows && params.branchId ? world.outside.active.filter(count => String(count.branch_id) === String(params.branchId)) : world.outside.active
        return JSON.parse(JSON.stringify({ view: 'outside', ...(world.outsideMore ? { activeMore: true } : {}), active, items: world.outside.done, total: world.outside.done.length, page: params.page, pageSize: params.pageSize }))
      },
      readInventoryCheckSession: async (id: string) => {
        record('session', { id }); fail('session')
        const item = [...world.outside.active, ...world.outside.done].find(count => count.id === id)
        if (!item) throw Object.assign(new Error('gone'), { status: 404, code: 'inventory_check_session_not_found' })
        return JSON.parse(JSON.stringify({ item, items: [] }))
      },
      readInventoryCheckSessionUnitsAll: async () => ({ units: [] }),
      readInventoryCheckHistory: async (id: string) => { record('history', { id }); return { items: world.history, total: world.history.length, page: 1, pageSize: 20 } },
      readInventoryCheckTasks: async (branchId: string | number, _signal?: AbortSignal, closedPage = 1, filters: Record<string, unknown> = {}) => {
        record('tasks', { branchId, closedPage, ...filters })
        if (world.boardStatus === 404) throw Object.assign(new Error('Not found'), { status: 404, code: 'not_found' })
        fail('board')
        if (world.hold) await world.hold
        const strip = ({ issued_by: _issuer, ...rest }: BoardTask) => rest
        // Several branches (a comma list): their rows together, and nothing can be issued across them.
        const asked = String(branchId).split(',').map(Number), several = asked.length > 1
        const rows = several || world.oneBranchRows ? world.board.filter(row => asked.includes(row.branch_id)) : world.board
        return JSON.parse(JSON.stringify({ branchId: asked[0], ...(several ? { branchIds: asked } : {}), version: world.fixedVersion ?? `k${++world.versionSeq}`, items: rows.map(row => world.hideIssuer ? strip(row) : row), closed: { page: closedPage, pageSize: 5, more: closedPage < world.closedPages }, capabilities: several ? { ...world.capabilities, issue: false } : world.capabilities }))
      },
      issueInventoryCheckTask: async (_scope: unknown, input: Record<string, unknown>) => {
        record('issue', input as Record<string, unknown>); fail('issue')
        const ids = (input.scope as { productIds?: number[] }).productIds
        const id = `task-${world.board.length + 1}`
        world.board.unshift(task(id, { total: ids?.length ?? 6, can_close: true }))
        return { item: { id, progress: { total: ids?.length ?? 6 } }, receipt: {}, created: true }
      },
      pickupInventoryCheckTask: async (_scope: unknown, id: string, requestId: string) => {
        record('pickup', { id, requestId }); fail('pickup')
        mark(id, { picked_up_by: world.user.username, mine: true, can_pickup: false, can_release: true, pickup_session_id: 'pickup-1' })
        return { item: { id: 'pickup-1' }, receipt: {}, created: true }
      },
      recountInventoryCheckTask: async (_scope: unknown, id: string, requestId: string, reason: string) => {
        record('recount', { id, requestId, reason }); fail('recount')
        mark(id, { approval_state: null, done: 0, can_approve: false, can_recount: false })
        return { item: { id } }
      },
      recountInventoryCheckCount: async (_scope: unknown, sessionId: string, requestId: string, reason: string) => {
        record('recount-count', { sessionId, requestId, reason }); fail('recount-count')
        // The Worker's answer: the count leaves the list and an open task of the counter stands for it.
        world.outside.active = world.outside.active.filter(count => count.id !== sessionId)
        world.board.unshift(task('back', { task_no: 9, picked_up_by: 'dara', can_pickup: false, can_release: true, reopened: { at: '2027-01-01T02:00:00.000Z', reason: 'recount', note: reason } } as never))
        return { item: { id: 'back' } }
      },
      readInventoryCheckSessionUnits: async (id: string) => { record('units', { id }); return { units: (world.details.get(id)?.stock_differences ?? []) } },
      releaseInventoryCheckTask: async (_scope: unknown, id: string, requestId: string) => {
        record('release', { id, requestId }); fail('release')
        mark(id, { picked_up_by: null, mine: false, can_pickup: true, can_release: false })
        return { item: { id: 'pickup-1' }, receipt: {}, released: true }
      },
      readInventoryCheckTaskDetails: async (id: string) => {
        record('details', { id }); fail('details')
        const row = world.board.find(candidate => candidate.id === id)
        if (!row) throw Object.assign(new Error('gone'), { status: 404, code: 'inventory_check_task_not_found' })
        const extra = world.details.get(id) ?? {}
        return JSON.parse(JSON.stringify({ task: row, issued: { by: row.issued_by ?? null, at: row.issued_at }, picked_up: row.picked_up_by ? { by: row.picked_up_by, at: row.picked_up_at ?? row.issued_at } : null,
          approval: { state: row.approval_state ?? null, waiting_at: row.waiting_at ?? null, approved_by: null, approved_at: null }, closed: extra.closed ?? null, events: extra.events ?? [], stock_differences: extra.stock_differences ?? [], can_approve: row.can_approve === true }))
      },
      approveInventoryCheckTask: async (_scope: unknown, id: string, requestId: string) => {
        record('approve', { id, requestId }); fail('approve')
        mark(id, { status: 'closed', approval_state: 'approved', can_approve: false, can_pickup: false, can_release: false, can_close: false, closed_at: '2026-11-19T05:00:00.000Z' })
        return { item: { id }, approved: true }
      },
      approveInventoryCheckCount: async (_scope: unknown, sessionId: string, requestId: string, expectedRevision?: number | null) => {
        record('approve-count', { sessionId, requestId, expectedRevision }); fail('approve-count')
        return { item: { id: sessionId }, approved: true }
      },
      closeInventoryCheckTask: async (_scope: unknown, id: string, revision: number, requestId: string) => {
        record('close', { id, revision, requestId }); fail('close')
        mark(id, { status: 'closed', can_pickup: false, can_release: false, can_close: false, closed_at: '2026-11-19T05:00:00.000Z' })
        return { item: { id }, receipt: {} }
      },
      submitInventoryCheckCounts: async (_scope: unknown, input: { taskId?: string; lines: Array<{ productId: number; countedQuantity: number }> }) => {
        record('submissions', input as unknown as Record<string, unknown>); fail('submit')
        for (const line of input.lines) world.checks.set(line.productId, { at: '2026-11-19T04:00:00.000Z', state: 'done', counted_quantity: line.countedQuantity })
        let waiting = false
        for (const row of world.board) {
          const ids = world.taskProducts.get(row.id) ?? []
          row.done = ids.filter(id => world.checks.has(id)).length
          if (row.status === 'open' && ids.length && (row.done >= ids.length || world.forceClosed) && world.closeTaskOnSubmit && row.id === input.taskId) { Object.assign(row, { approval_state: 'waiting', can_pickup: false, can_release: false }); waiting = true }
        }
        return { item: { id: 'submitted' }, receipt: {}, created: true, ...(input.taskId ? { task: { id: input.taskId, closed: false, waiting } } : {}) }
      },
    },
  })
  return world
}
export type World = Awaited<ReturnType<typeof createTasksWorld>>
export type Surface = Awaited<ReturnType<World['mount']>>
export const rowOf = (surface: Surface, id: number) => surface.find(node => node.getAttribute('data-inventory-check-row') === String(id), `row ${id}`)
export const countInput = (surface: Surface, id: number) => surface.find(node => node.getAttribute('data-check-count') !== null && rowOf(surface, id).contains(node), `count of ${id}`)
export { isCauseNote, sayCauses } from './inventoryCheckCauseSteps.ts'
export const taskRowOf = (surface: Surface, id: string) => surface.find(node => node.getAttribute('data-inventory-check-task') === id, `task ${id}`)
export const actionIn = (_surface: Surface, scope: ReturnType<typeof taskRowOf>, action: string) => scope.querySelectorAll('[data-task-action]').filter(node => node.getAttribute('data-task-action') === action)[0] ?? null
/** The sheet of one task (a bottom sheet on a phone, the shared dialog on a PC). */
export const sheetOf = (surface: Surface, id: string) => surface.find(node => node.getAttribute('data-task-details') === id, `sheet of ${id}`)
export const sheetOpen = (surface: Surface) => surface.findAll(node => node.getAttribute('data-task-details') !== null).length > 0
/** A press on a row opens its sheet. */
export const openSheet = async (surface: Surface, id: string) => { await surface.click(surface.find(node => node.getAttribute('data-task-open') !== null && taskRowOf(surface, id).contains(node), `row ${id}`)); return sheetOf(surface, id) }
/** The row's sheet, then its Details button: the task's own products (what a press on the row did before). */
export const openTask = async (surface: Surface, id: string) => { const sheet = await openSheet(surface, id); await surface.click(actionIn(surface, sheet, 'details')!) }
/** The task's sheet, then one of its buttons (Hand back, Close task, ... are not on the row). */
export const sheetAction = async (surface: Surface, id: string, action: string) => { const sheet = sheetOpen(surface) ? sheetOf(surface, id) : await openSheet(surface, id); await surface.click(actionIn(surface, sheet, action)!) }
export const hasAction = (surface: Surface, id: string, action: string) => !!actionIn(surface, taskRowOf(surface, id), action)
export function resetWindow() { installWindow() }
