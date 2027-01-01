import assert from 'node:assert/strict'
import { act } from 'react'
import { createHarness, propsOf } from './mountedComponentHarness.ts'
import { isCauseNote, sayCauses } from './inventoryCheckCauseSteps.ts'
import { chooseReason, reasonsDouble, SAVED_REASONS } from './stockReasonPick.ts'
import { APP_NAVIGATION_EVENT } from '../src/app/pathRouting.ts'
import * as dirtyWork from '../src/utils/dirtyWork.ts'
import { __resetApiHealthForTests, __resetApiWriteDedupeForTests, apiFetch, setSyncServerUrl } from '../src/api/http.ts'
import { appendQuery, buildQueryString, type QueryParams } from '../src/api/query.ts'

// INV-B S5 (14 Nov: counted in the status icon's popover, batches read on demand): the mounted Inventory page with ic_lot_counts: the status choice in one scrolling row, counts typed per received date, and a Set straight from the row
// (confirm with before and after, the row patched from the answer, no page read; a stale figure is shown and nothing is written).
const FIELDS = { inventory_check_show_price: true, inventory_check_show_barcode: true, inventory_check_show_category: true, inventory_check_show_brand: true, inventory_check_show_stock: true, inventory_check_show_received: true }
const harness = await createHarness({ observe: ['api/actorReadScope.ts', 'utils/dirtyWork.ts', 'api/dataEpoch.ts', 'api/productSearchIndex.ts', 'components/inventory/inventoryCheckLotChunk.ts'] })
const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
window.addEventListener = (type: string, listener: unknown) => { if (listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(listener as EventListenerOrEventListenerObject) } }
window.removeEventListener = (type: string, listener: unknown) => { if (listener) listeners.get(type)?.delete(listener as EventListenerOrEventListenerObject) }
window.dispatchEvent = event => { for (const listener of [...listeners.get(event.type) ?? []]) { if (typeof listener === 'function') listener.call(window, event); else listener.handleEvent(event) }; return true }
const entries: string[] = []
let entryIndex = 0
const applyLocation = (url: string) => { const next = new URL(url, 'https://admin.example.test/'); Object.assign(window.location, { href: next.href, pathname: next.pathname, search: next.search, hash: next.hash }) }
const open = (hash: string) => { entries.splice(0, entries.length, `https://admin.example.test/inventory#${hash}`); entryIndex = 0; applyLocation(entries[0]) }
window.history.pushState = (_state, _unused, url) => { entries.splice(entryIndex + 1); entries.push(new URL(String(url), 'https://admin.example.test/').href); entryIndex += 1; applyLocation(entries[entryIndex]) }
window.history.replaceState = (_state, _unused, url) => { entries[entryIndex] = new URL(String(url), 'https://admin.example.test/').href; applyLocation(entries[entryIndex]) }

type Row = Record<string, unknown>
const branch = { id: 1, name: 'Only branch' }
const productRow = (id: number, name: string, quantity: number | undefined): Row => ({ id, name, unit: 'pcs', ...(quantity === undefined ? {} : { stock_quantity: quantity }), branch_stock: [{ branch_id: 1, branch_name: branch.name, ...(quantity === undefined ? {} : { quantity }) }] })
let seedOverlay: Map<number, Record<string, unknown>> | null = null
const adjusts: Array<Record<string, unknown>> = []
const setReads: unknown[][] = []
let setLine: Record<string, unknown> | null = null
const submissions: Array<Record<string, unknown>> = []
/** The on-demand batch reads the count popover made: [productId, branchId]. */
const lotReads: Array<[number, number]> = []
let lotsAnswer: ((productId: number) => Record<string, unknown>) | null = null
let submitAnswer: (input: Record<string, unknown>) => unknown = () => ({ item: { id: 'session-new' }, receipt: {}, created: true })
/** The error the page really receives for a 400: built by the real apiFetch from a stubbed network answer, not by hand (it carries the code, never the parameter name). */
async function realRefusal(body: Record<string, unknown>, status = 400): Promise<Error> {
  const saved = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch
  setSyncServerUrl('https://admin.example.test'); __resetApiHealthForTests(); __resetApiWriteDedupeForTests()
  try { await apiFetch('GET', '/api/inventory-checks/list?x=1'); throw new Error('the stub answered 400 but apiFetch did not throw') } catch (error) { return error as Error } finally { globalThis.fetch = saved }
}
let realRefusalSync: Error = new Error('unset')
const sync = (detail: Record<string, unknown>) => window.dispatchEvent(new CustomEvent('sync:update', { detail }))
let adjustAnswer: (payload: Record<string, unknown>) => unknown = () => ({})
let listAnswer: (query: URLSearchParams) => Row | Promise<Row> = () => ({})
let overlayEntries = new Map<number, Row>()
const lists: URLSearchParams[] = []
const overlays: URLSearchParams[] = []
const held = new Map<string, unknown>()
let authorityCurrent = true
let epoch = 'epoch-a'
let ranked: { hits: Array<{ id: number; tier: number }>; total: number } | null = null
const listBody = (items: Row[], extra: Row = {}) => ({ items, total: items.length, page: 1, pageSize: 20, totalPages: 1, wired: true, projected: false, summary: { ok: 0, issue: 0, not_checked: items.length, total: items.length }, ...extra })

const app = (permissions: Record<string, boolean>) => ({
  getPermissionTier: () => 'full', can: () => true,
  user: { id: 7, role_code: 'employee', permissions: { inventory: true, inventory_checks: true, ...permissions } as Record<string, boolean> },
  page: 'inventory', authReady: true, canWriteToServer: true, t: (key: string) => key, notify: () => {},
  settings: { navigation_mode: 'sections' }, language: 'en', AccessDenied: () => 'Access denied',
  navigateTo: (page: string, anchor?: string) => {
    window.history.pushState(null, '', `/inventory#${anchor || ''}`)
    window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, { detail: { page, path: '/inventory', anchor } }))
  },
})
const doubles = {
  ...reasonsDouble,
  'utils/dirtyWork.ts': dirtyWork,
  'api/actorReadScope.ts': {
    captureActorReadScope: () => ({ authority: 'test', channel: 'inventoryChecks', revision: '1' }),
    captureActorWriteIdentity: () => ({ owner: 'test', epoch: 1 }),
    isActorReadScopeCurrent: () => authorityCurrent,
    isActorWriteIdentityCurrent: () => true,
  },
  'api/dataEpoch.ts': { currentDataEpoch: () => epoch },
  'api/productSearchIndex.ts': { searchProductIndex: () => ranked },
  'api/productReadTransport.ts': {
    peekProductSearch: (query: string) => held.get(query) ?? null,
    primeProductSearch: (query: string, payload: unknown) => { held.set(query, payload) },
    getProductFilters: async () => ({ brands: [], categories: [] }),
  },
  'api/inventoryWriteTransport.ts': { adjustStock: async (payload: Record<string, unknown>) => { adjusts.push(payload); return adjustAnswer(payload) } },
  'api/inventoryChecksTransport.ts': {
    submitInventoryCheckCounts: async (_scope: unknown, input: Record<string, unknown>) => { submissions.push(input); return submitAnswer(input) },
    captureInventoryCheckWriteScope: (context: unknown, isCurrent: unknown) => ({ context, readScope: {}, writeIdentity: {}, isCurrent }),
    readInventoryCheckList: async (params: QueryParams) => {
      const query = new URL(appendQuery('/api/inventory-checks/list', buildQueryString(params)), 'https://admin.example.test').searchParams
      lists.push(query)
      return listAnswer(query)
    },
    readInventoryCheckOverlay: async (params: { branchId: number | string; ids: Array<number | string>; lots?: boolean }) => {
      overlays.push(new URL(appendQuery('/api/inventory-checks/overlay', buildQueryString({ branchId: params.branchId, ids: params.ids.join(','), ...(params.lots ? { lots: 1 } : {}) })), 'https://admin.example.test').searchParams)
      return { wired: true, branchId: Number(params.branchId), items: params.ids.map(id => overlayEntries.get(Number(id)) ?? { product_id: Number(id), last_change_at: null }) }
    },
    // The popover's one request per opened product (GET /api/inventory-checks/lots): the batches the row's list answer carries stand in for what the server would answer.
    readInventoryCheckLots: async (params: { productId: number | string; branchId: number | string; total?: number }) => {
      if (params.total !== undefined) { setReads.push([Number(params.productId), Number(params.branchId), params.total]); return { productId: Number(params.productId), branchId: Number(params.branchId), lots: [], set: setLine } }
      lotReads.push([Number(params.productId), Number(params.branchId)])
      if (lotsAnswer) return lotsAnswer(Number(params.productId))
      const lots = Number(params.productId) === 12 ? [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5 }, { batchId: 9, receivedAt: '2026-10-09', expiry: null, quantity: 3 }] : []
      return { productId: Number(params.productId), branchId: Number(params.branchId), lots }
    },
    readInventoryCheckProducts: async () => { throw new Error('the older list must not be asked while ic_wired is on') },
    readInventoryCheckSessions: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
    readInventoryCheckSession: async () => ({ item: null, items: [] }),
    readInventoryCheckHistory: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
  },
}
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'
async function mount(permissions: Record<string, boolean> = FIELDS) {
  forgetDeviceDrafts()
  lists.length = 0; overlays.length = 0; held.clear(); authorityCurrent = true; epoch = 'epoch-a'; ranked = null; overlayEntries = seedOverlay ?? new Map(); seedOverlay = null
  open('hub:inventory:products')
  return harness.mount({ component: 'components/inventory/InventoryChecksPage.tsx', app: app(permissions), doubles, props: {} })
}

const withLots = (row: Row): Row => ({ ...row, lots: [
  { id: 7, received_at: '2026-10-01', branches: [{ branch_id: 1, quantity: 5 }] }, { id: 9, received_at: '2026-10-09', branches: [{ branch_id: 1, quantity: 3 }] }] })
const capabilities = { fixStock: true, approveCounts: false, lotCounts: true, directSet: true }
const sixAndTen = (): Row => ({ ...productRow(12, 'Two dates', 16), lots: [{ id: 7, received_at: '2026-10-01', branches: [{ branch_id: 1, quantity: 6 }] }, { id: 9, received_at: '2026-10-09', branches: [{ branch_id: 1, quantity: 10 }] }] })
const answerOf = (summary = { ok: 2, issue: 1, pending: 1, waiting: 1, not_checked: 5, total: 8 }) => listBody([withLots(productRow(12, 'Dated product', 8))], { capabilities, summary })
const exact = (surface: Awaited<ReturnType<typeof mount>>, text: string) => surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === text)
const inside = (surface: Awaited<ReturnType<typeof mount>>, attribute: string) => surface.find(node => node.getAttribute(attribute) !== null, attribute)
const rowOf = (surface: Awaited<ReturnType<typeof mount>>, id: string) => surface.find(node => node.getAttribute('data-inventory-check-row') === id, 'row ' + id)
// The count box of a row opens the product's window, which reads that product's batches (one request) and holds a count box per batch.
const statusButton = (surface: Awaited<ReturnType<typeof mount>>, id: string) => surface.find(node => node.getAttribute('data-count-box') !== null && rowOf(surface, id).contains(node), 'count box ' + id)
const unfold = async (surface: Awaited<ReturnType<typeof mount>>) => { const fold = surface.findAll(node => node.getAttribute('data-popover-action') === 'toggle-dates' && node.getAttribute('aria-expanded') === 'false')[0]; if (fold) await surface.click(fold) }
const openCount = async (surface: Awaited<ReturnType<typeof mount>>, id: string) => { await surface.click(statusButton(surface, id)); await new Promise(resolve => setTimeout(resolve, 20)); await unfold(surface) }
const closeCount = async (surface: Awaited<ReturnType<typeof mount>>) => { await surface.click(surface.find(node => node.className.split(/\s+/).includes('window-close'), 'close')) }
const dateInput = (surface: Awaited<ReturnType<typeof mount>>, batch: number) => surface.find(node => node.getAttribute('data-popover-lot-count') === String(batch), `date ${batch}`)
const rowCount = (surface: Awaited<ReturnType<typeof mount>>, id: string) => surface.find(node => node.getAttribute('data-check-count') !== null && rowOf(surface, id).contains(node), 'row count ' + id) as unknown as { value: string; getAttribute: (name: string) => string | null }
const rowInput = (surface: Awaited<ReturnType<typeof mount>>, id: string) => surface.find(node => node.getAttribute('data-check-count') !== null && rowOf(surface, id).contains(node), 'row count ' + id)
/** Types the stock on screen into every empty count box, as a person does who counted each row and found it right. */
const countAll = async (surface: Awaited<ReturnType<typeof mount>>) => {
  const empty = surface.findAll(node => node.getAttribute('data-check-count') !== null && !(node as unknown as { value: string }).value)
  await act(async () => { for (const box of empty) (propsOf(box).onChange as (event: unknown) => void)({ target: { value: box.getAttribute('placeholder') } }) })
  await new Promise(resolve => setTimeout(resolve, 20))
}
const setButton = (surface: Awaited<ReturnType<typeof mount>>) => surface.find(node => node.getAttribute('data-popover-action') === 'set', 'Set button')
const setButtons = (surface: Awaited<ReturnType<typeof mount>>) => surface.findAll(node => node.getAttribute('data-popover-action') === 'set').length
const say = (surface: Awaited<ReturnType<typeof mount>>) => sayCauses(surface)
const pressSet = async (surface: Awaited<ReturnType<typeof mount>>) => { await say(surface); await surface.click(setButton(surface)); await new Promise(resolve => setTimeout(resolve, 20)); await surface.click(exact(surface, 'Set').at(-1)!); await new Promise(resolve => setTimeout(resolve, 40)) }
const totalInput = (surface: Awaited<ReturnType<typeof mount>>) => surface.find(node => node.getAttribute('data-popover-total') !== null, 'total')
// The open popover's counting, as a person does it: every stocked entry (never an empty date) takes the stock it shows; "differs" is a typed figure erased again.
const openEntries = (surface: Awaited<ReturnType<typeof mount>>) => {
  const empty = surface.findAll(node => node.getAttribute('data-popover-lot-empty') !== null)
  return surface.findAll(node => node.getAttribute('data-popover-count') !== null && !empty.some(line => line.contains(node)))
}
const typeStock = async (surface: Awaited<ReturnType<typeof mount>>) => { for (const entry of openEntries(surface)) await surface.type(entry, entry.getAttribute('placeholder') ?? '') }

try {
  // ---- N2 (review 14 Nov round 2): the per-date entries chunk fails to load. It goes first: the chunk is still unloaded, so the fault is real. The page, its rows and every unsubmitted count survive, the person is
  // offered a retry (the project's lazyRetry recovery, no reload while counts are unsubmitted), the warm-up's rejection is swallowed, and a retry brings the entries back. ----
  {
    const chunkKey = 'components/inventory/inventoryCheckLotChunk.ts'
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    let attempts = 0
    ;(doubles as Record<string, Record<string, unknown>>)[chunkKey] = { loadLotEntries: () => { attempts += 1; return Promise.reject(new Error('Failed to fetch dynamically imported module: /assets/InventoryCheckLotEntries.js')) } }
    listAnswer = () => listBody([withLots(productRow(12, 'Dated one', 8)), productRow(13, 'Plain product', 4)], { capabilities: { ...capabilities, lotLinesPerSubmission: 400 }, summary: { ok: 0, issue: 0, not_checked: 2, total: 2 } })
    const surface = await mount()
    await surface.type(rowInput(surface, '13'), '3')
    await openCount(surface, '12')
    await surface.waitFor(() => attempts >= 3 && surface.findAll(node => node.getAttribute('data-lazy-retry') !== null).length > 0, 'the import was retried quietly')
    assert.equal(surface.findAll(node => node.getAttribute('data-inventory-check-row') !== null).length, 2, 'the page and its rows are still there')
    assert.equal(rowCount(surface, '13').value, '3', 'the unsubmitted count survived')
    assert.equal(surface.findAll(node => node.getAttribute('data-inventory-check-popover') !== null).length, 1, 'the popover is still open')
    assert.equal(surface.findAll(node => node.getAttribute('data-lazy-retry') !== null).length, 1, 'a retry is offered inside it')
    delete (doubles as Record<string, unknown>)[chunkKey]
    await surface.click(surface.find(node => node.getAttribute('data-lazy-retry') !== null, 'retry'))
    await new Promise(resolve => setTimeout(resolve, 100))
    await unfold(surface)
    await surface.type(dateInput(surface, 7), '4')
    assert.equal((dateInput(surface, 7) as unknown as { value: string }).value, '4', 'after the retry the entries work')
    assert.equal(rowCount(surface, '13').value, '3', 'and the other count is untouched')
    process.off('unhandledRejection', onUnhandled)
    assert.deepEqual(unhandled, [], 'no rejection went unhandled (the warm-up swallows its own)')
    await surface.unmount()
  }
  // ---- the status choice: one row (the shared chip rail), every status with its count, a tap filters ----
  {
    listAnswer = () => answerOf()
    const surface = await mount()
    const rail = inside(surface, 'data-inventory-check-status-rail')
    const labels = rail.querySelectorAll('button').map(node => node.textContent)
    assert.deepEqual(labels, ['all', 'Not checked5', 'Attention!1'], 'every status in ONE rail, with how many are in it')
    assert.ok(String(rail.getAttribute('class') ?? '').includes('chip-rail'), 'the shared rail: it scrolls sideways and never wraps')
    const before = lists.length
    await surface.click(surface.button('Attention!', rail))
    assert.ok(lists.length > before && lists.at(-1)!.get('checkState') === 'waiting', 'a tap on a status asks the list for it')
    await surface.unmount()
  }
  // ---- review P1-2 (26 Dec): reading another list (a chip, a search, a page) keeps the typed dates, and Submit sends them ----
  {
    listAnswer = () => answerOf(); submissions.length = 0
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '7'); await surface.type(dateInput(surface, 7), '5'); await surface.type(dateInput(surface, 9), '2')
    await closeCount(surface)
    await surface.click(surface.button('Attention!', inside(surface, 'data-inventory-check-status-rail')))
    await new Promise(resolve => setTimeout(resolve, 20))
    await openCount(surface, '12')
    assert.equal((dateInput(surface, 7) as unknown as { value: string }).value, '5', 'the typed date stands after another list was read')
    await closeCount(surface)
    await sayCauses(surface, 'One gone')
    await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual((submissions.at(-1)?.lines as Array<{ lots?: unknown }>)[0].lots, [{ batchId: 7, scope: 'lot', counted: 5, seen: 5 }, { batchId: 9, scope: 'lot', counted: 2, seen: 3 }])
    await surface.unmount()
  }
  // ---- review P1-1 and P2-1: a count is acted on only while the stock the person saw is still Now ----
  {
    const at = (quantity: number) => () => listBody([withLots(productRow(12, 'Dated product', quantity))], { capabilities, summary: { ok: 0, issue: 0, waiting: 0, not_checked: 1, total: 1 } })
    const moved = (surface: Awaited<ReturnType<typeof mount>>) => surface.findAll(node => node.getAttribute('data-check-stock-moved') !== null && rowOf(surface, '12').contains(node)).length
    const reason = (surface: Awaited<ReturnType<typeof mount>>) => surface.find(isCauseNote, 'reason')
    const submit = async (surface: Awaited<ReturnType<typeof mount>>) => { await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await new Promise(resolve => setTimeout(resolve, 20)) }
    const readAgain = async (surface: Awaited<ReturnType<typeof mount>>) => { await surface.click(surface.button('Attention!', inside(surface, 'data-inventory-check-status-rail'))); await new Promise(resolve => setTimeout(resolve, 20)) }
    // the server's figure is not the one seen: no question, nothing written, the row is marked
    listAnswer = at(8); adjusts.length = 0; submissions.length = 0
    setLine = { stock_now: 7, batch_id: 7, received_at: '2026-10-01', spread: [{ batch_id: 7, received_at: '2026-10-01', expiry_date: null, from: 4, to: 3 }] }
    let surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '6'); await surface.type(reason(surface), 'One broken'); await sayCauses(surface)
    listAnswer = at(7)
    await surface.click(setButton(surface)); await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(surface.findAll(node => node.tagName === 'DL' && node.getAttribute('data-inventory-check-detail') === null).length, 0, 'a sale after the count: no question')
    assert.equal(adjusts.length, 0, 'and nothing written')
    assert.equal(moved(surface), 1, 'the row says the stock changed')
    assert.equal(inside(surface, 'data-inventory-check-popover').querySelectorAll('[data-check-confirm-moved]').length, 1, 'and so does the window over it, with the way to keep the count')
    await surface.unmount()
    // Now is not what was seen: no Set, also after the reason is typed
    listAnswer = at(8)
    surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '7'); await closeCount(surface)
    listAnswer = at(6); await readAgain(surface)
    await surface.type(reason(surface), 'One broken')
    await openCount(surface, '12')
    assert.equal(setButtons(surface), 0, 'no Set for a count typed against other stock')
    assert.equal(moved(surface), 1)
    await surface.unmount()
    // a count that now matches is not held for a reason it has no field for
    listAnswer = at(8)
    surface = await mount()
    await surface.type(rowInput(surface, '12'), '7')
    listAnswer = at(7); await readAgain(surface)
    await submit(surface)
    assert.equal(submissions.length, 0)
    assert.ok(surface.text().includes('confirm or change the count'), 'told what to do')
    await surface.click(surface.find(node => node.getAttribute('data-check-confirm-moved') !== null, 'Count is right'))
    await submit(surface); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(submissions.at(-1)?.lines, [{ productId: 12, countedQuantity: 7, seenQuantity: 7, checked: false }])
    await surface.unmount()
  }
  // ---- the page reads nothing for batches: drawing the list asks for none; opening a row asks for that one product's, in one request ----
  {
    listAnswer = () => answerOf(); lotReads.length = 0
    const surface = await mount()
    assert.deepEqual(lotReads, [], 'no batch is read for the page')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-lot') !== null).length, 0, 'and no batch line is drawn')
    assert.equal(surface.findAll(node => node.getAttribute('data-selected') !== null).length, 0, 'nothing is ticked by default')
    await openCount(surface, '12')
    assert.deepEqual(lotReads, [], 'F3: a normal open reads nothing: the entries are drawn from the batches the row already carries, at the first paint')
    assert.deepEqual(surface.findAll(node => node.getAttribute('data-popover-lot') !== null).map(node => node.getAttribute('data-popover-lot')), ['7', '9'], 'the popover shows the batches it holds')
    await surface.unmount()
  }
  // ---- a row that says lots_more (more dates than it carries) is counted as one total: nothing is read for dates it will not show ----
  {
    listAnswer = () => listBody([{ ...withLots(productRow(12, 'Dated product', 8)), lots_more: true }], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } }); lotReads.length = 0
    const surface = await mount()
    await openCount(surface, '12')
    assert.deepEqual(lotReads, [], 'no batch request')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-single') !== null).length, 1, 'one total box')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-lot') !== null).length, 0)
    await surface.unmount()
  }
  // ---- one Set per product, beside Total, only for a complete count; typed dates are written as typed, after the question; the next Submit is a match ----
  {
    listAnswer = () => answerOf(); adjusts.length = 0; lotReads.length = 0; submissions.length = 0
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '7')
    await surface.type(dateInput(surface, 7), '4')
    assert.equal(setButtons(surface), 0, 'a date is left: the count is not complete, no Set')
    await surface.type(dateInput(surface, 9), '1')
    assert.equal(setButtons(surface), 0, 'the dates do not add up to the total: no Set')
    await surface.type(dateInput(surface, 9), '3')
    assert.equal(setButtons(surface), 1, 'one Set, beside Total')
    const lists0 = lists.length, overlays0 = overlays.length
    await surface.click(setButton(surface)); await new Promise(resolve => setTimeout(resolve, 80))
    const field = () => surface.find(isCauseNote, 'reason')
    assert.ok(inside(surface, 'data-inventory-check-popover').querySelectorAll('[data-stock-gap]').length === 2, 'Set without a reason and a note: both turn red in the window')
    assert.equal(surface.findAll(node => node.tagName === 'DL' && node.getAttribute('data-inventory-check-detail') === null).length, 0, 'and no question is asked'); assert.equal(adjusts.length, 0)
    await surface.click(setButton(surface)); await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(adjusts.length, 0, 'a Set still writes nothing')
    await sayCauses(surface)
    assert.ok((field() as unknown as { value: string }).value === 'Counted again')
    await openCount(surface, '12')
    await surface.click(setButton(surface))
    assert.equal(adjusts.length, 0, 'nothing is written without its question')
    const review = surface.find(node => node.tagName === 'DL' && node.getAttribute('data-inventory-check-detail') === null, 'review').textContent
    assert.ok(review.includes('Branch total8 → 7') && review.includes('5 → 4') && review.includes('3 → 3'), 'the branch and each date: ' + review)
    await surface.click(exact(surface, 'Cancel').at(-1)!)
    assert.equal(adjusts.length, 0, 'Cancel writes nothing')
    adjustAnswer = () => ({ productId: 12, branchId: 1, after: { branchQuantity: 7 }, lines: [{ batchId: 7, after: { lotQuantity: 4, branchQuantity: 7 } }] })
    await pressSet(surface)
    assert.equal(adjusts.length, 1)
    assert.deepEqual({ ...adjusts[0], client_request_id: String(adjusts[0].client_request_id).startsWith('inventory_set') }, { type: 'set', setScope: 'lot', productId: 12, branchId: 1, lots: [{ batchId: 7, quantity: 4, expectedLotQuantity: 5 }, { batchId: 9, quantity: 3, expectedLotQuantity: 3 }], expectedBranchQuantity: 8, reason: 'Counted again', stock_reason: 'Correction', client_request_id: true })
    assert.equal(lotReads.length, 0, 'typed dates need no read'); assert.equal(lists.length, lists0, 'a Set reads no list page'); assert.equal(overlays.length, overlays0)
    assert.equal(rowCount(surface, '12').getAttribute('placeholder'), '7', 'the row shows the new Now')
    assert.equal(rowCount(surface, '12').value, '7', 'the count stays')
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual((submissions.at(-1)?.lines as unknown[]), [{ productId: 12, countedQuantity: 7, seenQuantity: 7, checked: false, lots: [{ batchId: 7, scope: 'lot', counted: 4, seen: 4 }, { batchId: 9, scope: 'lot', counted: 3, seen: 3 }] }], 'the next Submit measures against the stock the Set left')
    await surface.unmount()
  }
  // ---- a total alone: the press asks the server which dates it goes on, the question lists them, one request ----
  {
    listAnswer = () => answerOf(); adjusts.length = 0; lotReads.length = 0; submissions.length = 0; setReads.length = 0
    setLine = { stock_now: 8, batch_id: 7, received_at: '2026-10-01', spread: [{ batch_id: 7, received_at: '2026-10-01', expiry_date: null, from: 5, to: 3 }] }
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '8')
    assert.equal(setButtons(surface), 0, 'a count that matches has nothing to set')
    await surface.type(totalInput(surface), '6')
    await say(surface)
    adjustAnswer = () => ({ productId: 12, branchId: 1, after: { branchQuantity: 6 }, lines: [{ batchId: 7, after: { lotQuantity: 3, branchQuantity: 6 } }] })
    await surface.click(setButton(surface)); await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(setReads, [[12, 1, 6]], 'asked on the press, with the total')
    const review = surface.find(node => node.tagName === 'DL' && node.getAttribute('data-inventory-check-detail') === null, 'review').textContent
    assert.ok(review.includes('8 → 6') && review.includes('5 → 3'), review)
    assert.equal(adjusts.length, 0)
    await surface.click(exact(surface, 'Set').at(-1)!); await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(adjusts.length, 1)
    assert.deepEqual({ ...adjusts[0], client_request_id: undefined }, { type: 'set', setScope: 'lot', productId: 12, branchId: 1, total: 6, lots: [{ batchId: 7, quantity: 3, expectedLotQuantity: 5 }], expectedBranchQuantity: 8, reason: 'Counted again', stock_reason: 'Correction', client_request_id: undefined })
    assert.equal(rowCount(surface, '12').getAttribute('placeholder'), '6')
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(submissions.at(-1)?.lines, [{ productId: 12, countedQuantity: 6, seenQuantity: 6, checked: false }])
    await surface.unmount()
  }
  // ---- no Full right: no button ----
  {
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8))], { capabilities: { ...capabilities, directSet: false }, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '6')
    assert.equal(setButtons(surface), 0)
    await surface.unmount()
  }
  // ---- audit G1: dated and plain rows in one submission, one request ----
  {
    adjusts.length = 0; submissions.length = 0
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8)), productRow(13, 'Plain product', 4)], { capabilities, summary: { ok: 0, issue: 0, not_checked: 2, total: 2 } })
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(dateInput(surface, 7), '4'); await surface.type(dateInput(surface, 9), '3')
    await closeCount(surface)
    await surface.type(rowInput(surface, '12'), '7')
    await openCount(surface, '13')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-lot') !== null).length, 0, 'a product with no batch counts one total')
    await surface.type(surface.find(node => node.getAttribute('data-popover-total') !== null && node.tagName === 'INPUT', 'plain total'), '4')
    await closeCount(surface)
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    await surface.click(exact(surface, 'Submit').at(-1)!)
    assert.equal(submissions.length, 1, 'ONE request carries both kinds of row')
    assert.deepEqual((submissions[0].lines as Array<Record<string, unknown>>).map(line => ['lots' in line ? 'dated' : 'plain', line.productId]), [['dated', 12], ['plain', 13]])
    assert.deepEqual((submissions[0].lines as Array<{ lots: unknown }>)[0].lots, [{ batchId: 7, scope: 'lot', counted: 4, seen: 5 }, { batchId: 9, scope: 'lot', counted: 3, seen: 3 }])
    assert.deepEqual({ ...(submissions[0].lines as Array<Record<string, unknown>>)[1] }, { productId: 13, countedQuantity: 4, seenQuantity: 4, checked: false })
    await surface.unmount()
  }
  // ---- owner 24 Dec: a row a direct Set changed in this visit keeps the blue highlight until the list is read again ----
  {
    submissions.length = 0; adjusts.length = 0
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8)), productRow(13, 'Plain product', 4)], { capabilities, summary: { ok: 0, issue: 0, not_checked: 2, total: 2 } })
    const surface = await mount()
    const blue = (id: string) => (rowOf(surface, id).getAttribute('class') ?? '').includes('bg-sky-500/10')
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '7'); await surface.type(dateInput(surface, 7), '4'); await surface.type(dateInput(surface, 9), '3')
    adjustAnswer = () => ({ productId: 12, branchId: 1, after: { branchQuantity: 7 }, lines: [{ batchId: 7, after: { lotQuantity: 4, branchQuantity: 7 } }] })
    await pressSet(surface)
    await openCount(surface, '12')
    await surface.click(surface.find(node => node.getAttribute('data-popover-action') === 'clear', 'Reset'))
    await closeCount(surface)
    assert.equal(rowOf(surface, '12').getAttribute('data-unsaved'), null, 'after Reset no draft is left')
    assert.ok(blue('12') && !blue('13'), 'the row the Set changed stays highlighted')
    await surface.type(rowInput(surface, '13'), '4')
    const readsBefore = lists.length
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 60))
    assert.ok(lists.length > readsBefore, 'the list was read again')
    assert.ok(!blue('12'), 'and the highlight is gone')
    await surface.unmount()
  }
  // ---- the stock typed into every date of a batched product: one dated line per batch ----
  {
    submissions.length = 0
    listAnswer = () => answerOf()
    const surface = await mount()
    await openCount(surface, '12')
    await typeStock(surface)
    assert.equal((dateInput(surface, 7) as unknown as { value: string }).value, '5'); assert.equal((dateInput(surface, 9) as unknown as { value: string }).value, '3')
    assert.equal(rowCount(surface, '12').value, '8')
    assert.equal(statusButton(surface, '12').getAttribute('data-check-status-kind'), 'draft_ok', 'a matching count, not submitted yet')
    await closeCount(surface)
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    await surface.click(exact(surface, 'Submit').at(-1)!)
    assert.deepEqual((submissions[0].lines as Array<{ lots: unknown }>)[0].lots, [{ batchId: 7, scope: 'lot', counted: 5, seen: 5 }, { batchId: 9, scope: 'lot', counted: 3, seen: 3 }])
    await surface.unmount()
  }
  // ---- F1 (review 14 Nov): a submission over the plan's line cap is never a dead end. The cap comes in capabilities; the page sends the run of products that fits and keeps the rest as drafts;
  // a server refusal (an older page, a cap that moved) says what to do and keeps every count. ----
  {
    const three = () => listBody([withLots(productRow(12, 'Dated one', 8)), withLots(productRow(14, 'Dated two', 8)), withLots(productRow(16, 'Dated three', 8))], { capabilities: { ...capabilities, lotLinesPerSubmission: 4 }, summary: { ok: 0, issue: 0, not_checked: 3, total: 3 } })
    const matchAll = async (surface: Awaited<ReturnType<typeof mount>>) => {
      for (const id of ['12', '14', '16']) { await openCount(surface, id); await typeStock(surface); await closeCount(surface) }
    }
    const submitNow = async (surface: Awaited<ReturnType<typeof mount>>) => {
      await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
      await surface.click(exact(surface, 'Submit').at(-1)!)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    lotsAnswer = productId => ({ productId, branchId: 1, lots: [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5 }, { batchId: 9, receivedAt: '2026-10-09', expiry: null, quantity: 3 }] })
    submissions.length = 0; listAnswer = three; submitAnswer = () => ({ item: { id: 'session-new' }, receipt: {}, created: true })
    const surface = await mount()
    await matchAll(surface)
    await submitNow(surface)
    assert.equal(submissions.length, 1, 'three products of two dates each are 6 lines against a cap of 4: the first send carries what fits')
    assert.deepEqual((submissions[0].lines as Array<{ productId: number }>).map(line => line.productId), [12, 14], 'in order, whole products only')
    assert.equal(rowCount(surface, '16').value, '8', 'the product that did not fit is still a draft on the page')
    assert.equal(rowCount(surface, '12').value, '', 'the ones sent are cleared')
    await submitNow(surface)
    assert.equal(submissions.length, 2); assert.deepEqual((submissions[1].lines as Array<{ productId: number }>).map(line => line.productId), [16], 'the next Submit sends the rest')
    await surface.unmount()
    // a cap smaller than ONE product: nothing is sent, the person is told what to do
    submissions.length = 0
    listAnswer = () => listBody([withLots(productRow(12, 'Dated one', 8))], { capabilities: { ...capabilities, lotLinesPerSubmission: 1 }, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    const tight = await mount()
    await openCount(tight, '12'); await typeStock(tight); await closeCount(tight)
    await say(tight); await tight.click(tight.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    assert.equal(submissions.length, 0, 'nothing is sent that the server would refuse')
    assert.ok(tight.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes('larger than one submission can carry')), 'and the person is told in words')
    assert.equal(rowCount(tight, '12').value, '8', 'the count is kept')
    await tight.unmount()
    // the server refuses all the same (no cap known to the page): the code has its own message, the counts are kept and the same Submit is a fresh request
    submissions.length = 0
    listAnswer = () => answerOf()
    const refused = await mount()
    await openCount(refused, '12'); await typeStock(refused); await closeCount(refused)
    submitAnswer = () => { throw realRefusalSync }
    realRefusalSync = await realRefusal({ error: 'inventory_check_too_many_lines', code: 'inventory_check_too_many_lines' })
    await submitNow(refused)
    assert.ok(refused.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes('larger than one submission can carry')), 'the refusal is explained, not "Check not saved. Try again."')
    assert.equal(rowCount(refused, '12').value, '8', 'the counts are kept')
    submitAnswer = () => ({ item: { id: 'session-new' }, receipt: {}, created: true })
    await submitNow(refused)
    assert.equal(submissions.length, 2); assert.notEqual(submissions[0].requestId, submissions[1].requestId, 'a refused request is dropped: the next Submit is a new one')
    await refused.unmount()
    lotsAnswer = null
  }
  // ---- A (14 Nov round 2b): units found on a batch the system says is empty. The empty dates are carried by the row, collapsed by default, reachable with one tap, counted like any entry,
  // never part of "matches stock", and cost no request. ----
  {
    const withEmpty = (row: Row): Row => ({ ...withLots(row), lots: [...(withLots(row).lots as Row[]), { id: 11, received_at: '2026-08-01', branches: [{ branch_id: 1, quantity: 0 }] }] })
    listAnswer = () => listBody([withEmpty(productRow(12, 'Dated product', 8))], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    lotReads.length = 0; submissions.length = 0
    const surface = await mount()
    await openCount(surface, '12')
    const lotIds = () => surface.findAll(node => node.getAttribute('data-popover-lot') !== null).map(node => node.getAttribute('data-popover-lot'))
    assert.deepEqual(lotIds(), ['7', '9'], 'the empty received date is hidden by default')
    const toggle = surface.find(node => node.getAttribute('data-popover-action') === 'toggle-empty', 'empty toggle')
    assert.equal(toggle.getAttribute('aria-label'), 'Show empty received dates (1)'); assert.equal(toggle.getAttribute('title'), 'Show empty received dates (1)'); assert.ok(toggle.textContent.includes('(1)'), 'icon plus the count')
    assert.deepEqual(lotReads, [], 'collapsed: no extra read')
    await surface.click(toggle)
    assert.deepEqual(lotIds(), ['7', '9', '11'], 'one tap reaches it, as a normal count entry')
    assert.deepEqual(lotReads, [], 'expanding reads nothing: the row carried it')
    await surface.type(dateInput(surface, 7), '5'); await surface.type(dateInput(surface, 9), '3'); await surface.type(dateInput(surface, 11), '2')
    await surface.type(rowInput(surface, '12'), '10')
    assert.equal(statusButton(surface, '12').getAttribute('data-check-status-kind'), 'draft_issue', '2 found where the system had 0')
    await closeCount(surface)
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    await surface.click(exact(surface, 'Submit').at(-1)!)
    assert.deepEqual((submissions[0].lines as Array<{ lots: unknown }>)[0].lots, [{ batchId: 7, scope: 'lot', counted: 5, seen: 5 }, { batchId: 9, scope: 'lot', counted: 3, seen: 3 }, { batchId: 11, scope: 'lot', counted: 2, seen: 0 }], 'the line is written for the dates a person typed on, the empty one included')
    await surface.unmount()
    // "matches stock" never writes a line for an empty date, even with it expanded
    submissions.length = 0
    const second = await mount()
    await openCount(second, '12')
    await second.click(second.find(node => node.getAttribute('data-popover-action') === 'toggle-empty', 'empty toggle'))
    await typeStock(second)
    await closeCount(second)
    await say(second); await second.click(second.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    await second.click(exact(second, 'Submit').at(-1)!)
    assert.deepEqual((submissions[0].lines as Array<{ lots: Array<{ batchId: number }> }>)[0].lots.map(line => line.batchId), [7, 9], 'matches stock writes the stocked dates only')
    assert.deepEqual(lotReads, [], 'the whole flow read no batch')
    await second.unmount()
  }
  // ---- totals typed on every row; submit splits the lines by capabilities.lotLinesPerSubmission, one line a total. ----
  {
    listAnswer = () => listBody([withLots(productRow(12, 'Dated one', 8)), productRow(13, 'Plain product', 4), withLots(productRow(14, 'Dated two', 8)), { ...withLots(productRow(17, 'Too many dates', 8)), lots_more: true }],
      { capabilities: { ...capabilities, lotLinesPerSubmission: 3 }, summary: { ok: 0, issue: 0, not_checked: 4, total: 4 } })
    submissions.length = 0; lotReads.length = 0
    const surface = await mount()
    await countAll(surface)
    assert.deepEqual(surface.findAll(node => node.getAttribute('data-selected') !== null).map(node => node.getAttribute('data-inventory-check-row')), ['12', '13', '14', '17'], 'a product with more dates than the row carries takes its one total')
    assert.equal(rowCount(surface, '12').value, '8'); assert.equal(rowCount(surface, '13').value, '4')
    assert.equal(statusButton(surface, '12').getAttribute('data-check-status-kind'), 'draft_ok')
    const submitNow = async () => { await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20)) }
    await submitNow()
    const shape = (line: Record<string, unknown>) => 'lots' in line ? [line.productId, (line.lots as Array<{ batchId: number; counted: number; seen: number }>).map(entry => [entry.batchId, entry.counted, entry.seen])] : [line.productId, 'total', line.countedQuantity]
    assert.equal(submissions.length, 1)
    assert.deepEqual((submissions[0].lines as Array<Record<string, unknown>>).map(shape), [[12, 'total', 8], [13, 'total', 4], [14, 'total', 8]], 'cap 3: three totals fit')
    assert.equal(rowCount(surface, '17').value, '8', 'the product that did not fit is still a draft')
    await submitNow()
    assert.deepEqual((submissions[1].lines as Array<Record<string, unknown>>).map(shape), [[17, 'total', 8]], 'the next Submit sends the rest')
    assert.deepEqual(lotReads, [], 'typing totals read no batch')
    await surface.unmount()
  }
  // ---- N4 (review 14 Nov round 2): the batches a row carries can be out of date (a stock-in on another device adds a date). A row changed elsewhere reads /lots once before the popover uses
  // its batches, and a count the server refuses as incomplete (409 inventory_check_lots_incomplete) patches the rows and keeps every typed count. ----
  {
    const shape = (line: Record<string, unknown>) => 'lots' in line ? [line.productId, (line.lots as Array<{ batchId: number; counted: number; seen: number }>).map(entry => [entry.batchId, entry.counted, entry.seen])] : [line.productId, 'total', line.countedQuantity]
    const submitNow = async (surface: Awaited<ReturnType<typeof mount>>) => { await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20)) }
    const sent = () => (submissions.at(-1)?.lines as Array<Record<string, unknown>> | undefined)?.map(shape)
    const dated = () => listBody([withLots(productRow(12, 'Dated one', 8))], { capabilities: { ...capabilities, lotLinesPerSubmission: 400 }, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    const changedElsewhere = async () => { sync({ channel: 'inventory', payload: { id: 12, action: 'stock-in' } }); await new Promise(resolve => setTimeout(resolve, 20)) }
    // what the server holds now: a third received date (batch 11, 4 units) arrived on another device
    const nowLots = (productId: number) => ({ productId, branchId: 1, lots: [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5 }, { batchId: 9, receivedAt: '2026-10-09', expiry: null, quantity: 3 }, { batchId: 11, receivedAt: '2026-11-10', expiry: null, quantity: 4 }] })
    // popover: control first (a row nobody changed reads nothing), then the changed row reads once and shows the new date
    listAnswer = dated; lotsAnswer = nowLots; lotReads.length = 0; submissions.length = 0
    let surface = await mount()
    await openCount(surface, '12')
    assert.deepEqual(lotReads, [], 'control: a row nobody changed draws from the batches it carries, no read')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-lot') === '11').length, 0)
    await closeCount(surface)
    await changedElsewhere()
    await openCount(surface, '12')
    assert.deepEqual(lotReads, [[12, 1]], 'a row changed on another device reads /lots once when its popover opens')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-lot') === '11').length, 1, 'and shows the date that arrived there')
    await typeStock(surface)
    await closeCount(surface)
    await submitNow(surface)
    assert.deepEqual(sent(), [[12, [[7, 5, 5], [9, 3, 3], [11, 4, 4]]]], 'every date the server holds was counted')
    await surface.unmount()
    // the popover read is remembered: the next open of the same row reads nothing more
    listAnswer = dated; lotReads.length = 0
    surface = await mount()
    await changedElsewhere(); await openCount(surface, '12'); await closeCount(surface); await openCount(surface, '12')
    assert.equal(lotReads.length, 1, 'read once, not on every open')
    await surface.unmount()
    // a total typed on a row reads no dates, for a changed row too
    listAnswer = dated; lotReads.length = 0; submissions.length = 0
    surface = await mount()
    await changedElsewhere()
    await countAll(surface)
    assert.deepEqual(lotReads, [], 'no date read')
    await submitNow(surface)
    assert.deepEqual(sent(), [[12, 'total', 8]], 'one total')
    await surface.unmount()
    // a count that skips a stocked date the row already lists is stopped HERE (review finding 4): no confirm, no request, the row says which date, the draft stays, and typing the date clears the mark
    lotsAnswer = nowLots; listAnswer = dated; lotReads.length = 0; submissions.length = 0
    surface = await mount()
    await openCount(surface, '12'); await surface.type(dateInput(surface, 7), '4'); await closeCount(surface); await surface.type(rowInput(surface, '12'), '4')
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(submissions.length, 0, 'no request is spent on a count that skips a stocked date')
    // the page Submit button wears the count as a pill (17 Nov), so it reads Submit1; a review dialog's confirm button would be a second one
    assert.equal(surface.findAll(node => node.tagName === 'BUTTON' && /^Submit\d*$/.test(node.textContent)).length, 1, 'and no review is asked for: no confirm button beside the page Submit button')
    const marked = surface.findAll(node => node.getAttribute('data-check-refusal') !== null)
    assert.equal(marked.length, 1, 'the row is marked')
    assert.ok(marked[0].textContent.includes('09/10/2026') && !marked[0].textContent.includes('01/10/2026'), `it names the date that was not counted: ${marked[0].textContent}`)
    assert.equal(rowCount(surface, '12').value, '4', 'the draft is kept')
    assert.ok(surface.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes('Dated one')), 'the page names the product')
    await openCount(surface, '12'); await surface.type(dateInput(surface, 9), '3'); await closeCount(surface)
    assert.equal(surface.findAll(node => node.getAttribute('data-check-refusal') !== null).length, 0, 'counting the date clears the mark')
    await surface.unmount()
    // the server still refuses a count that is complete on this screen but not on the server (a date received on another device): the rows take its dates, every typed count stays, no list is read, the person is told which product
    lotsAnswer = nowLots; listAnswer = dated; lotReads.length = 0; submissions.length = 0
    surface = await mount()
    await openCount(surface, '12'); await surface.type(dateInput(surface, 7), '4'); await surface.type(dateInput(surface, 9), '3'); await closeCount(surface); await surface.type(rowInput(surface, '12'), '7')
    const listsBefore = lists.length
    const refusal409 = await realRefusal({ error: 'inventory_check_lots_incomplete', code: 'inventory_check_lots_incomplete', productIds: [12], lots: [{ productId: 12, lots: nowLots(12).lots }] }, 409)
    submitAnswer = () => { throw refusal409 }
    await submitNow(surface)
    assert.equal(submissions.length, 1)
    assert.equal(lists.length, listsBefore, 'no list was read for the refusal: the answer carried the dates')
    assert.equal(rowCount(surface, '12').value, '7', 'the count typed stays')
    assert.ok(surface.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes('another date') && node.textContent.includes('every received date') && node.textContent.includes('Dated one')), 'the person is told what to do and which product')
    await openCount(surface, '12')
    assert.deepEqual(lotReads, [], 'the rows were patched from the refusal: the popover opens with no read')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-lot') === '11').length, 1, 'the new date is there to count')
    assert.equal((dateInput(surface, 7) as unknown as { value: string }).value, '4', 'the date typed before is still typed')
    await surface.type(dateInput(surface, 9), '3'); await surface.type(dateInput(surface, 11), '4'); await closeCount(surface); await surface.type(rowInput(surface, '12'), '11')
    submitAnswer = () => ({ item: { id: 'session-new' }, receipt: {}, created: true })
    await submitNow(surface)
    assert.deepEqual(sent(), [[12, [[7, 4, 5], [9, 3, 3], [11, 4, 4]]]], 'the next Submit carries every date')
    await surface.unmount()
    lotsAnswer = null
  }
  // ---- a date Set to 0 holds no stock: it leaves the counted dates, and the next Submit writes no 0 against 0 line ----
  {
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8))], { capabilities: { ...capabilities, lotLinesPerSubmission: 400 }, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    submissions.length = 0; adjusts.length = 0
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '3'); await surface.type(dateInput(surface, 7), '0'); await surface.type(dateInput(surface, 9), '3')
    adjustAnswer = () => ({ productId: 12, branchId: 1, after: { branchQuantity: 3 }, lines: [{ batchId: 7, after: { lotQuantity: 0, branchQuantity: 3 } }] })
    await pressSet(surface)
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(submissions.at(-1)?.lines, [{ productId: 12, countedQuantity: 3, seenQuantity: 3, checked: false, lots: [{ batchId: 9, scope: 'lot', counted: 3, seen: 3 }] }])
    await surface.unmount()
  }
  // ---- N3 + N5 (review 14 Nov round 2): wired only (ic_lot_counts OFF) the server still enforces its caps on every submission, so the page is told them and splits by BOTH (lines and products), with no dates in sight.
  // 401 plain products with a line cap of 400 and a product cap of 40: 40 go, the rest wait, nothing is refused. ----
  {
    const rows = Array.from({ length: 401 }, (_, index) => productRow(1000 + index, 'Plain ' + index, 5))
    const plainOnly = (caps: Record<string, number>) => () => listBody(rows, { capabilities: { fixStock: true, approveCounts: false, ...caps }, summary: { ok: 0, issue: 0, not_checked: 401, total: 401 } })
    const markAndSubmit = async (surface: Awaited<ReturnType<typeof mount>>) => {
      await countAll(surface)
      await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20))
    }
    listAnswer = plainOnly({ lotLinesPerSubmission: 400, productsPerSubmission: 40 }); submissions.length = 0
    let surface = await mount()
    await markAndSubmit(surface)
    assert.equal(submissions.length, 1)
    assert.equal((submissions[0].lines as unknown[]).length, 40, 'both caps present, no lot counts: the product cap splits the 401 plain products')
    assert.equal(surface.findAll(node => node.getAttribute('data-selected') !== null).length, 361, 'the products that did not fit stay as drafts')
    await surface.unmount()
    // Only the line cap known (an older answer): 400 of 401 go, and the same split with 500 products (a Paid page)
    for (const [caps, expected] of [[{ lotLinesPerSubmission: 400 }, 400], [{ lotLinesPerSubmission: 1600, productsPerSubmission: 500 }, 401]] as const) {
      listAnswer = plainOnly(caps); submissions.length = 0
      surface = await mount()
      await markAndSubmit(surface)
      assert.equal((submissions[0].lines as unknown[]).length, expected, JSON.stringify(caps))
      await surface.unmount()
    }
  }
  // ---- a total typed on a row writes no date line at all, empty dates or stocked ones ----
  {
    const withEmptyDate = (row: Row): Row => ({ ...row, lots: [
      { id: 7, received_at: '2026-10-01', branches: [{ branch_id: 1, quantity: 5 }] }, { id: 9, received_at: '2026-10-09', branches: [{ branch_id: 1, quantity: 3 }] }, { id: 11, received_at: '2026-09-01', branches: [{ branch_id: 1, quantity: 0 }] }] })
    listAnswer = () => listBody([withEmptyDate(productRow(20, 'With an empty date', 8))], { capabilities: { ...capabilities, lotLinesPerSubmission: 400 }, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    submissions.length = 0
    const surface = await mount()
    await countAll(surface)
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual((submissions[0].lines as unknown[])[0], { productId: 20, countedQuantity: 8, seenQuantity: 8, checked: false })
    await surface.unmount()
  }
  // ---- audit G1b: the switch went OFF under an open tab: one re-read, then the same counts go as plain lines (no second refusal) ----
  {
    submissions.length = 0
    listAnswer = () => answerOf()
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(dateInput(surface, 7), '4'); await surface.type(dateInput(surface, 9), '3')
    await closeCount(surface)
    await surface.type(rowInput(surface, '12'), '7')
    submitAnswer = () => { throw Object.assign(new Error('off'), { status: 409, code: 'inventory_check_lot_counts_off' }) }
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8))], { capabilities: { fixStock: true, approveCounts: false }, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    const before = lists.length
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    await surface.click(exact(surface, 'Submit').at(-1)!)
    assert.equal(lists.length, before + 1, 'exactly one re-read of the list')
    assert.ok(surface.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes('turned off')), 'and the person is told why')
    submitAnswer = () => ({ item: { id: 'session-new' }, receipt: {}, created: true })
    assert.equal(rowCount(surface, '12').value, '7', 'the typed total stays; only the dates are dropped')
    assert.ok(rowCount(surface, '12').getAttribute('readonly') === null, 'with the switch off the row count is a plain input again')
    await surface.type(rowInput(surface, '12'), '8')
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    await surface.click(exact(surface, 'Submit').at(-1)!)
    assert.equal(submissions.length, 2); assert.deepEqual({ ...(submissions[1].lines as Array<Record<string, unknown>>)[0] }, { productId: 12, countedQuantity: 8, seenQuantity: 8, checked: false }, 'the second send is the typed product count, plain: no refusal loop')
    await surface.unmount()
  }
  // ---- audit G12: a status the server refuses is dropped once; G13: one status choice on the page ----
  {
    listAnswer = async query => { if (query.get('checkState') === 'pending') throw await realRefusal({ error: 'inventory_check_invalid_query', code: 'inventory_check_invalid_query', parameter: 'checkState' }); return answerOf({ ok: 2, issue: 1, pending: 1, not_checked: 5, total: 8 } as never) }
    const surface = await mount()
    await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'filters', 'Filters trigger'))
    assert.ok(surface.findAll(node => node.getAttribute('data-filter-menu-section') === 'sort').length > 0, 'the Filters menu is open (the control: its Sort section is there)')
    assert.equal(surface.findAll(node => node.getAttribute('data-filter-menu-section') === 'checkState').length, 0, 'G13: the Filters menu has no second status section')
    await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'filters', 'Filters trigger'))
    assert.equal(surface.findAll(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Stats').length + surface.findAll(node => node.getAttribute('data-stat-card') !== null).length, 0, 'G13: no stat-card selector beside the rail')
    const before = lists.length
    await surface.click(surface.button('Attention!', inside(surface, 'data-inventory-check-status-rail')))
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(lists.filter(query => query.get('checkState') === 'pending').length, 1, 'G12: the refused status was asked once and never repeated')
    assert.ok(lists.length <= before + 2, 'at most one retry (All is the page Products already holds, so it may need no read at all)')
    assert.ok(lists.every((query, index) => index < before || query.get('checkState') !== 'ok'), 'no other status was invented')
    assert.equal(surface.button('all', inside(surface, 'data-inventory-check-status-rail')).getAttribute('aria-pressed'), 'true', 'the page shows All')
    assert.equal(surface.findAll(node => node.getAttribute('role') === 'alert').length, 0, 'and shows no error')
    await surface.unmount()
  }
  // ---- audit G7 + G8 + G14: the Set from a row ----
  {
    adjusts.length = 0; submissions.length = 0
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8)), productRow(13, 'Second product', 3)], { capabilities, summary: { ok: 0, issue: 1, not_checked: 1, total: 2 } })
    seedOverlay = new Map([[12, { product_id: 12, last_change_at: null, check: { state: 'issue', counted_quantity: 4, seen_quantity: 5, note: 'short', at: '2026-11-02T01:00:00.000Z', session_id: 'sess-1', revision: 1, approval: 'waiting' } }]])
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '7'); await surface.type(dateInput(surface, 7), '4'); await surface.type(dateInput(surface, 9), '3')
    const lists0 = lists.length
    const alerts = (words: string) => surface.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes(words))
    adjustAnswer = () => { throw Object.assign(new Error('held'), { status: 409, code: 'inventory_check_count_pending' }) }
    await pressSet(surface)
    assert.ok(alerts('waiting for approval'), 'G7: a held Set says a count is waiting, not "not saved"')
    assert.equal(lists.length, lists0)
    adjustAnswer = () => { throw Object.assign(new Error('branch'), { status: 409, code: 'branch_redirect_required' }) }
    await pressSet(surface)
    assert.ok(alerts('disabled branch'), 'G7: a disabled branch has its own sentence')
    // The server's broadcast of this very Set can arrive before its answer does.
    adjustAnswer = () => { sync({ channel: 'products', payload: { id: 12, action: 'update' } }); return { productId: 12, branchId: 1, after: { branchQuantity: 7 }, lines: [{ batchId: 7, after: { lotQuantity: 4, branchQuantity: 7 } }] } }
    await pressSet(surface)
    sync({ channel: 'products', payload: { id: 12, action: 'update' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(surface.findAll(node => node.getAttribute('data-inventory-check-changed-elsewhere') !== null).length, 0, 'G8: the echo of this tab own Set is not "changed elsewhere"')
    sync({ channel: 'products', payload: { id: 13, action: 'update' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(surface.findAll(node => node.getAttribute('data-inventory-check-changed-elsewhere') !== null).length, 1, 'G8: another row changed elsewhere still shows the hint (the control)')
    assert.equal(submissions.length, 0, 'N2: the client never sends a second request after a Set')
    assert.equal(surface.findAll(node => node.getAttribute('data-differed') !== null).length, 1, 'N2: without issue_closed the row stays an Issue')
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '6'); await surface.type(dateInput(surface, 9), '2')
    adjustAnswer = () => ({ productId: 12, branchId: 1, after: { branchQuantity: 6 }, lines: [{ batchId: 9, after: { lotQuantity: 2, branchQuantity: 6 } }], issue_closed: true })
    await pressSet(surface)
    assert.equal(submissions.length, 0, 'still no second request')
    assert.equal(surface.findAll(node => node.getAttribute('data-differed') !== null).length, 0, 'N2: the row leaves Issues because the writer said issue_closed, with nothing read')
    await surface.unmount()
  }
  // ---- where dates cannot tell the whole story (more dates than one count carries, or units on no date) the window shows ONE total box and the submit sends one plain line ----
  {
    const twoDates = [{ batchId: 7, receivedAt: '2026-10-01', expiry: null, quantity: 5 }, { batchId: 9, receivedAt: '2026-10-09', expiry: null, quantity: 3 }]
    const boxes = (surface: Awaited<ReturnType<typeof mount>>) => [surface.findAll(node => node.getAttribute('data-popover-lot') !== null).length, surface.findAll(node => node.getAttribute('data-popover-single') !== null).length]
    const submitNow = async (surface: Awaited<ReturnType<typeof mount>>) => { await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20)) }
    listAnswer = () => listBody([productRow(12, 'Dated product', 11)], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    for (const [why, more] of [['more dates than one count carries', true], ['3 units on no date', false]] as const) {
      lotReads.length = 0; submissions.length = 0
      lotsAnswer = () => ({ productId: 12, branchId: 1, more, lots: twoDates })
      const surface = await mount()
      await openCount(surface, '12')
      assert.equal(lotReads.length, 1, 'one request: ' + why)
      assert.deepEqual(boxes(surface), [0, 1], why)
      await surface.type(surface.find(node => node.getAttribute('data-popover-total') !== null && node.tagName === 'INPUT', 'total'), '10')
      await closeCount(surface)
      assert.equal(rowInput(surface, '12').getAttribute('readonly'), null, 'and the row box is typed in directly: ' + why)
      await submitNow(surface)
      assert.deepEqual((submissions[0].lines as unknown[])[0], { productId: 12, countedQuantity: 10, seenQuantity: 11, checked: false, note: 'Counted again', stock_reason: 'Correction' }, why)
      await surface.unmount()
    }
    lotsAnswer = null
    // a row that carries its dates says it at once: branch 11 with dates 5 + 3, and the typed total records 11, not 8
    listAnswer = () => listBody([withLots(productRow(12, 'Loose units', 11))], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    lotReads.length = 0; submissions.length = 0
    const surface = await mount()
    await openCount(surface, '12')
    assert.deepEqual(boxes(surface), [0, 1])
    await closeCount(surface)
    await countAll(surface)
    assert.equal(rowCount(surface, '12').value, '11')
    await submitNow(surface)
    assert.deepEqual((submissions[0].lines as unknown[])[0], { productId: 12, countedQuantity: 11, seenQuantity: 11, checked: false })
    assert.deepEqual(lotReads, [])
    await surface.unmount()
  }
  // ---- figures typed by date stop being sent once the dates no longer add up to Now: nothing is sent, the product is asked for as one total ----
  {
    let branchNow = 16
    listAnswer = () => listBody([{ ...sixAndTen(), stock_quantity: branchNow, branch_stock: [{ branch_id: 1, branch_name: branch.name, quantity: branchNow }] }], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    submissions.length = 0
    const surface = await mount()
    await openCount(surface, '12'); await surface.type(dateInput(surface, 7), '6'); await surface.type(dateInput(surface, 9), '9'); await closeCount(surface); await surface.type(rowInput(surface, '12'), '15')
    branchNow = 20
    sync({ channel: 'inventory', payload: { id: 12, action: 'stock-in' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.textContent === 'refresh', 'refresh'))
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(rowCount(surface, '12').value, '15', 'the typed total stays')
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(submissions.length, 0, 'no request')
    assert.ok(surface.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes('one total')), 'the person is told')
    await surface.type(rowInput(surface, '12'), '15')
    await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!)
    assert.deepEqual((submissions[0].lines as unknown[])[0], { productId: 12, countedQuantity: 15, seenQuantity: 20, checked: false, note: 'Counted again', stock_reason: 'Correction' })
    await surface.unmount()
  }
  // ---- the server's refusal inventory_check_total_only: the named products switch to one total, their dated figures are cleared, every other figure stays, nothing is filled for the person ----
  {
    const two = () => listBody([sixAndTen(), withLots(productRow(14, 'Dated two', 8)), productRow(13, 'Plain product', 4)], { capabilities: { ...capabilities, lotLinesPerSubmission: 400 }, summary: { ok: 0, issue: 0, not_checked: 3, total: 3 } })
    listAnswer = two; submissions.length = 0
    const surface = await mount()
    const submitNow = async () => { await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20)) }
    await openCount(surface, '12'); await surface.type(dateInput(surface, 7), '6'); await surface.type(dateInput(surface, 9), '9'); await closeCount(surface); await surface.type(rowInput(surface, '12'), '15')
    await openCount(surface, '14'); await surface.type(dateInput(surface, 7), '5'); await surface.type(dateInput(surface, 9), '2'); await closeCount(surface); await surface.type(rowInput(surface, '14'), '7')
    await surface.type(rowInput(surface, '13'), '3')
    const refusal = await realRefusal({ error: 'inventory_check_total_only', code: 'inventory_check_total_only', productIds: [12] }, 409)
    submitAnswer = () => { throw refusal }
    await submitNow()
    assert.deepEqual([rowCount(surface, '12').value, rowCount(surface, '14').value, rowCount(surface, '13').value], ['15', '7', '3'], 'every typed total stays')
    assert.equal(rowInput(surface, '12').getAttribute('readonly'), null, 'the named row is typed in directly')
    assert.ok(surface.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes('one total') && node.textContent.includes('Two dates')), 'the person is told which product and what to do')
    await openCount(surface, '12')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-lot') !== null).length, 0, 'no date boxes')
    await closeCount(surface)
    submitAnswer = () => ({ item: { id: 'session-new' }, receipt: {}, created: true })
    await surface.type(rowInput(surface, '12'), '15')
    await submitNow()
    const lines = submissions.at(-1)!.lines as Array<Record<string, unknown>>
    assert.deepEqual(lines[0], { productId: 12, countedQuantity: 15, seenQuantity: 16, checked: false, note: 'Counted again', stock_reason: 'Correction' })
    assert.deepEqual(lines.map(line => [line.productId, 'lots' in line]), [[12, false], [13, false], [14, true]])
    await surface.unmount()
  }
  // ---- the date order is Group by: Last checked, never a sort: no status makes the Sort menu offer it ----
  {
    listAnswer = () => answerOf()
    const surface = await mount()
    const trigger = () => surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'filters', 'Filters trigger')
    const sortOption = () => surface.findAll(node => node.getAttribute('role') === 'option' && (node.textContent === 'Newest check first' || node.textContent === 'inventory_check_sort_checked'))
    await surface.click(trigger())
    let sortSection = surface.find(node => node.getAttribute('data-filter-menu-section') === 'sort', 'sort section')
    if (sortSection.querySelectorAll('[role="option"]').length === 0) await surface.click(surface.button(/./, sortSection))
    assert.equal(sortOption().length, 0, 'no date order while All is chosen')
    await surface.click(trigger())
    await surface.click(surface.button('Attention!', inside(surface, 'data-inventory-check-status-rail')))
    await surface.click(trigger())
    sortSection = surface.find(node => node.getAttribute('data-filter-menu-section') === 'sort', 'sort section')
    if (sortSection.querySelectorAll('[role="option"]').length === 0) await surface.click(surface.button(/./, sortSection))
    assert.equal(sortOption().length, 0, 'a checked status does not bring a date sort back: that order is the Last checked grouping')
    assert.ok(sortSection.querySelectorAll('[role="option"]').length >= 2, 'the name sorts are still offered')
    assert.ok(lists.every(list => list.get('sortBy') !== 'checked'), 'no read ever sorted by the check date')
    await surface.unmount()
  }
  // ---- stock moved since the question's figures: nothing is written, the row is read again and keeps what was typed ----
  {
    listAnswer = () => listBody([sixAndTen()], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    adjusts.length = 0
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '24'); await surface.type(dateInput(surface, 7), '15'); await surface.type(dateInput(surface, 9), '9')
    listAnswer = () => listBody([{ ...sixAndTen(), stock_quantity: 17, branch_stock: [{ branch_id: 1, branch_name: branch.name, quantity: 17 }] }], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    adjustAnswer = () => { throw Object.assign(new Error('conflict'), { status: 409, code: 'stock_conflict' }) }
    await pressSet(surface)
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(adjusts.length, 1)
    assert.ok(surface.findAll(node => node.getAttribute('role') === 'alert').some(node => node.textContent.includes('Stock changed: count again')))
    assert.equal(rowCount(surface, '12').getAttribute('placeholder'), '17', 'the row shows the stock as it is')
    assert.equal(rowCount(surface, '12').value, '24', 'the typed total stays')
    await surface.unmount()
  }
  // ---- "Count is right" on a count typed by date takes the dates' figures of now, so the next Submit is not refused again ----
  {
    listAnswer = () => listBody([sixAndTen()], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    submissions.length = 0
    const surface = await mount()
    const submitNow = async () => { await say(surface); await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20)) }
    await openCount(surface, '12'); await surface.type(dateInput(surface, 7), '6'); await surface.type(dateInput(surface, 9), '9'); await closeCount(surface); await surface.type(rowInput(surface, '12'), '15')
    const refusal = await realRefusal({ error: 'inventory_check_stock_changed', code: 'inventory_check_stock_changed', productIds: [12], current: [{ productId: 12, batchId: 7, scope: 'lot', quantity: 8 }] }, 409)
    submitAnswer = () => { throw refusal }
    listAnswer = () => listBody([{ ...sixAndTen(), stock_quantity: 18, branch_stock: [{ branch_id: 1, branch_name: branch.name, quantity: 18 }], lots: [{ id: 7, received_at: '2026-10-01', branches: [{ branch_id: 1, quantity: 8 }] }, { id: 9, received_at: '2026-10-09', branches: [{ branch_id: 1, quantity: 10 }] }] }], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    await submitNow()
    assert.equal(surface.findAll(node => node.getAttribute('data-check-stock-moved') !== null && rowOf(surface, '12').contains(node)).length, 1, 'typed against figures that moved: asked')
    await surface.click(surface.find(node => node.getAttribute('data-check-confirm-moved') !== null, 'Count is right'))
    assert.equal(surface.findAll(node => node.getAttribute('data-check-stock-moved') !== null && rowOf(surface, '12').contains(node)).length, 0, 'the row is measured against the dates of now')
    assert.equal(surface.find(node => node.getAttribute('data-check-difference') !== null, 'difference').textContent, '−3', '15 counted against Now 18')
    submitAnswer = () => ({ item: { id: 'session-new' }, receipt: {}, created: true })
    await submitNow()
    assert.deepEqual((submissions.at(-1)!.lines as Array<{ lots: unknown }>)[0].lots, [{ batchId: 7, scope: 'lot', counted: 6, seen: 8 }, { batchId: 9, scope: 'lot', counted: 9, seen: 10 }])
    await surface.unmount()
  }
  // ---- the switch off: one total per product, and no batch is ever read ----
  {
    lotReads.length = 0
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8))], { capabilities: { fixStock: true, approveCounts: false } })
    const surface = await mount()
    await openCount(surface, '12')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-lot') !== null).length, 0, 'no batch list without lotCounts')
    assert.equal(surface.findAll(node => node.getAttribute('data-popover-single') !== null).length, 1, 'one total instead')
    assert.deepEqual(lotReads, [], 'and the batches were never asked for')
    await surface.unmount()
  }
  // ---- a Set that fails after its window was closed says which product (the window named it; the page message does not) ----
  {
    adjusts.length = 0; submissions.length = 0
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8))], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    const surface = await mount()
    await openCount(surface, '12')
    await surface.type(totalInput(surface), '7'); await surface.type(dateInput(surface, 7), '4'); await surface.type(dateInput(surface, 9), '3')
    const alerts = () => surface.findAll(node => node.getAttribute('role') === 'alert').map(node => node.textContent).join(' | ')
    let refuse: (error: unknown) => void = () => {}
    adjustAnswer = () => new Promise((_resolve, reject) => { refuse = reject })
    await pressSet(surface)
    assert.equal(adjusts.length, 1, 'the Set was sent')
    await closeCount(surface)
    await act(async () => { refuse(Object.assign(new Error('held'), { status: 409, code: 'inventory_check_count_pending' })) })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(alerts().includes('Dated product'), `the message names the product (${alerts()})`)
    assert.ok(alerts().includes('waiting for approval'), 'and still says why')
    await surface.unmount()
  }
  // ---- what a count asks: below stock a saved reason and a note, above it the note alone; a reason that left the list since is asked again with the note kept ----
  {
    adjusts.length = 0; submissions.length = 0
    listAnswer = () => listBody([withLots(productRow(12, 'Dated product', 8))], { capabilities, summary: { ok: 0, issue: 0, not_checked: 1, total: 1 } })
    const surface = await mount()
    const alerts = () => surface.findAll(node => node.getAttribute('role') === 'alert').map(node => node.textContent).join(' | ')
    const gaps = () => rowOf(surface, '12').querySelectorAll('[data-stock-gap]').length
    const press = async () => { await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await new Promise(resolve => setTimeout(resolve, 20)) }
    const confirm = async () => { await surface.click(exact(surface, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20)) }
    await surface.type(rowInput(surface, '12'), '10')
    await press()
    assert.equal(gaps(), 1, 'above stock only the note is missing')
    assert.ok(alerts().includes('Enter why the count differs.') && alerts().includes('Dated product'), alerts())
    await surface.type(rowInput(surface, '12'), '6')
    await press()
    assert.equal(gaps(), 2, 'below stock the reason too')
    assert.ok(alerts().includes('Choose a reason.'), alerts())
    assert.equal(submissions.length, 0, 'nothing was sent')
    await sayCauses(surface, 'Lid split')
    const kept = SAVED_REASONS.items.splice(SAVED_REASONS.items.findIndex(entry => entry.label === 'Correction'), 1)
    const refusal = await realRefusal({ error: 'stock_reason_required', code: 'stock_reason_required', productIds: [12] }, 400)
    submitAnswer = () => { throw refusal }
    await press(); await confirm()
    assert.equal(submissions.length, 1)
    await surface.waitFor(() => gaps() === 1, 'the reason that left the list turns red')
    assert.equal((surface.find(isCauseNote, 'note') as unknown as { value: string }).value, 'Lid split', 'what was typed stays')
    assert.equal(rowCount(surface, '12').value, '6')
    submitAnswer = () => ({ item: { id: 'session-new' }, receipt: {}, created: true })
    await chooseReason(surface, 'Broken', rowOf(surface, '12'))
    await press(); await confirm()
    assert.deepEqual(submissions.at(-1)!.lines, [{ productId: 12, countedQuantity: 6, seenQuantity: 8, checked: false, note: 'Lid split', stock_reason: 'Broken' }])
    SAVED_REASONS.items.splice(1, 0, ...kept)
    await surface.unmount()
    // the same count above stock carries its note and no reason
    const more = await mount()
    await more.type(rowInput(more, '12'), '6'); await sayCauses(more, 'Found on the shelf'); await more.type(rowInput(more, '12'), '10')
    await more.click(more.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await more.click(exact(more, 'Submit').at(-1)!); await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(submissions.at(-1)!.lines, [{ productId: 12, countedQuantity: 10, seenQuantity: 8, checked: false, note: 'Found on the shelf' }], 'a reason chosen while the figure was lower does not go')
    await more.unmount()
  }
  console.log('inventoryChecksLotsPage passed: status rail, on-demand batches in the count popover, per-batch counts and sum, Set with review and no page read, stale figure, switch off')
} finally {
  await harness.close()
}
