import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createHarness, propsOf } from './mountedComponentHarness.ts'
import type { InventoryCheckApproval, InventoryCheckApprovalDecision, InventoryCheckLineAnswer, InventoryCheckSession, InventoryCheckSessionItem } from '../src/api/inventoryChecksTransport.ts'
import type { InventoryCheckProduct } from '../src/types/inventoryChecks.ts'
import { workerState } from './inventoryApprovalStates.ts'
import { APP_NAVIGATION_EVENT } from '../src/app/pathRouting.ts'
import * as dirtyWork from '../src/utils/dirtyWork.ts'
import { fmtDateTime24 } from '../src/utils/formatters.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'
import { isCauseNote, sayCauses } from './inventoryCheckCauseSteps.ts'
import { chooseReason, reasonsDouble } from './stockReasonPick.ts'
// Counting is its own grant and so is every field it shows (owner, 21 Oct 2026): Inventory Full no longer implies them.
// Price, sales and customers are retired fields (owner, 1 Nov 2026) but roles still store those grants: the page must draw nothing for them.
const COUNT_FIELDS = { inventory_check_show_price: true, inventory_check_show_barcode: true, inventory_check_show_category: true, inventory_check_show_brand: true, inventory_check_show_stock: true, inventory_check_show_received: true, inventory_check_show_sales: true, inventory_check_show_customers: true }

const harness = await createHarness({ observe: ['api/actorReadScope.ts', 'utils/dirtyWork.ts'] })
const uuidDescriptor = Object.getOwnPropertyDescriptor(crypto, 'randomUUID')
const restoreUuid = () => { if (uuidDescriptor) Object.defineProperty(crypto, 'randomUUID', uuidDescriptor); else Reflect.deleteProperty(crypto, 'randomUUID') }
const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
window.addEventListener = (type: string, listener: unknown) => { if (listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(listener as EventListenerOrEventListenerObject) } }
window.removeEventListener = (type: string, listener: unknown) => { if (listener) listeners.get(type)?.delete(listener as EventListenerOrEventListenerObject) }
window.dispatchEvent = event => { for (const listener of [...listeners.get(event.type) ?? []]) { if (typeof listener === 'function') listener.call(window, event); else listener.handleEvent(event) }; return true }
const entries: string[] = ['https://admin.example.test/inventory#hub:inventory:products']
let entryIndex = 0
let blockNavigation = false
const applyLocation = (url: string) => {
  const next = new URL(url, window.location.href)
  Object.assign(window.location, { href: next.href, pathname: next.pathname, search: next.search, hash: next.hash })
}
const publishLocation = () => window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, { detail: { page: 'inventory', path: window.location.pathname, anchor: window.location.hash.slice(1) } }))
window.history.pushState = (_state, _unused, url) => { entries.splice(entryIndex + 1); entries.push(new URL(String(url), window.location.href).href); entryIndex += 1; applyLocation(entries[entryIndex]) }
window.history.replaceState = (_state, _unused, url) => { entries[entryIndex] = new URL(String(url), window.location.href).href; applyLocation(entries[entryIndex]) }
window.history.back = () => { if (entryIndex > 0) { entryIndex -= 1; applyLocation(entries[entryIndex]); window.dispatchEvent(new Event('popstate')); publishLocation() } }
window.history.forward = () => { if (entryIndex < entries.length - 1) { entryIndex += 1; applyLocation(entries[entryIndex]); window.dispatchEvent(new Event('popstate')); publishLocation() } }
applyLocation(entries[0])
// Sort is a section of the Filters menu: its choices are {field}-templated, so these four read with their field key in them.
const SORT_WORDS: Record<string, string> = { sort_field_high_low: '{field}: high → low', sort_field_low_high: '{field}: low → high', sort_name_az: 'Name A–Z', sort_name_za: 'Name Z–A' }
// cost, price and qty_sold are wire residue an older server may still send: the list never draws them.
const product = { id: 12, name: 'Test variant', quantity: 8, unit: 'pcs', latest_received_at: '2026-10-01 09:00:00', next_expiry_date: '2027-03-15', cost_price_usd: 913.27, selling_price_usd: 17, brand: 'Test brand', qty_sold: 4 }
let selected: InventoryCheckSession = { id: 'check-1', branch_id: 1, created_by: 7, title: 'Test check', status: 'open', revision: 1, scope: {}, started_at: '2026-10-19 02:30:00', updated_at: '2026-10-19 02:30:00', progress: { total: 1, done: 0, issue: 0, unstarted: 1 }, branch_name: 'Test branch', creator_name: 'alice' }
let observation: InventoryCheckSessionItem = { product_id: 12, state: 'unstarted', revision: 0, counted_quantity: null, reason: null, baseline_quantity: 9, current_quantity: 8, stock_changed: true, product_snapshot: product }
const productRequests: Array<Record<string, unknown>> = []
const saves: unknown[][] = []
const sessionReads: Array<Record<string, unknown>> = []
const creates: unknown[][] = []
const submissions: Array<{ scope: unknown; input: { branchId: number; requestId: string; lines: Array<Record<string, unknown>> } }> = []
let submitFailure: 'none' | 'known' | 'unknown' | 'stale' | 'staleNamed' | 'pending' = 'none'
// Counts approval (ic_fix_stock): what the server says about the open submission, what this viewer may do, and the scripted answers to a decision.
let sessionApproval: InventoryCheckApproval | null = null
let capabilities: { fixStock?: boolean; approveCounts?: boolean } | null = null
const decisions: Array<{ scope: unknown; input: { decision: string; requestId: string; productIds?: number[] } }> = []
let decideScript: Array<InventoryCheckApprovalDecision | Error> = []
// One decision on one line (reject, modify, reopen), and how many times the session was read.
const lineCalls: Array<{ scope: unknown; input: Record<string, unknown> }> = []
let lineScript: Array<InventoryCheckLineAnswer | Error> = []
let sessionLoads = 0
const notices: Array<[string, string]> = []
let saveFailure: 'none' | 'known' | 'unknown' = 'none'
let failRead = false
let historyTimestamp: string | number = '2026-10-19 18:05:00'
let productTotal = 1
let emptyPastLastPage = false
let oldServer = false
let productOverride: InventoryCheckProduct[] | null = null
let memberOverride: InventoryCheckSessionItem[] | null = null
let readRevision = '1'
let delayedProducts: ((value: unknown) => void) | null = null
let delayBootstrap = false
const bootstrapReads: Array<{ params: Record<string, unknown>; resolve: (value: unknown) => void }> = []
// What the ic_simple server answers: rows with check facts, and the check counts and filter options only with page 1 or a changed scope (a page step asks for summary=0).
const issueFacts = { check_status: 'issue', check_counted_quantity: 37, check_note: 'All-session issue reason', check_by: 'alice', check_at: '2026-10-19 02:30:00', check_session_id: 'check-1', check_branch_id: 1 }
const summary = { not_checked: 17, in_check: 2, ok: 5, issue: 1, total: 25 }
let branchList = [{ id: 1, name: 'Test branch' }]
const response = (params: Record<string, unknown> = {}) => oldServer
  ? { items: [product], total: 1, page: 1, pageSize: 20, branches: [{ id: 1, name: 'Test branch' }], facets: { brands: ['Off-page brand'], categories: ['Off-page category'], reasons: ['Off-page reason'] }, facetsLimited: { brands: true, categories: false, reasons: false }, stats: { total_products: 1, stock_quantity: 8, qty_sold: 4, unique_customer_count: 2 }, issues: [] }
  : { items: [params.checkState === 'issue' ? { ...product, ...issueFacts } : product], total: 1, page: 1, pageSize: 20, simple: true, branches: branchList,
    ...(params.summary === 0 ? {} : { summary, facets: { brands: ['Off-page brand'], categories: ['Off-page category'] }, facetsLimited: { brands: true, categories: false } }), ...(capabilities ? { capabilities } : {}) }
const app = {
  user: { id: 7, role_code: 'employee', permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS, inventory_check_show_cost: false } as Record<string, boolean> },
  page: 'inventory', authReady: true, canWriteToServer: true, t: (key: string) => SORT_WORDS[key] ?? key,
  // what Products' detail modal (the Inventory detail since 17 Nov) reads from the app
  getPermissionTier: () => 'none', can: () => false, fmtUSD: (value: unknown) => '$' + Number(value).toFixed(2), fmtKHR: (value: unknown) => Number(value).toFixed(0) + '៛',
  notify: (message: string, kind?: string) => { notices.push([message, kind ?? '']) },
  settings: { navigation_mode: 'sections' }, language: 'en', AccessDenied: () => 'Access denied',
  navigateTo: (page: string, anchor?: string) => {
    if (blockNavigation || dirtyWork.hasDirtyWork()) return
    window.history.pushState(null, '', `/inventory${window.location.search}#${anchor || ''}`)
    window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, { detail: { page, path: '/inventory', anchor } }))
  },
}
const doubles = {
  ...reasonsDouble,
  // The Tasks board has no list to learn the branches from, so it reads the branch list itself; this shop has two, so a cold open must ask for one. (A failed read has its own test: inventoryCheckTasksRefusedMounted.)
  'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'Main', is_active: 1 }, { id: 2, name: 'Second', is_active: 1 }] },
  'utils/dirtyWork.ts': dirtyWork,
  'api/actorReadScope.ts': {
    captureActorReadScope: () => ({ authority: 'test', channel: 'inventoryChecks', revision: readRevision }),
    captureActorWriteIdentity: () => ({ owner: 'test', epoch: 1 }),
    isActorReadScopeCurrent: () => true,
    isActorWriteIdentityCurrent: () => true,
  },
  'api/inventoryChecksTransport.ts': {
    captureInventoryCheckWriteScope: (context: unknown, isCurrent: unknown) => ({ context, readScope: {}, writeIdentity: {}, isCurrent }),
    readInventoryCheckList: async () => { throw Object.assign(new Error('Not found'), { status: 404, code: 'not_found' }) }, // ic_wired is off here: the older list is what this test is about
    readInventoryCheckProducts: async (params: Record<string, unknown>) => {
      productRequests.push(params)
      if (failRead) throw new Error('test read failure')
      if (delayBootstrap) return new Promise(resolve => { bootstrapReads.push({ params, resolve }) })
      if (delayedProducts) return new Promise(resolve => { delayedProducts = resolve })
      return { ...response(params), items: productOverride ?? (emptyPastLastPage && Number(params.page) > Math.ceil(productTotal / Number(params.pageSize)) ? [] : response(params).items), total: productOverride?.length ?? productTotal }
    },
    readInventoryCheckTasks: async (asked: string | number) => { const ids = String(asked).split(',').map(Number); return { branchId: ids[0], ...(ids.length > 1 ? { branchIds: ids } : {}), version: 'k1:1', items: [], capabilities: { issue: false, work: true, maxProducts: 300, maxOpenTasks: 30 } } },
    readInventoryCheckOutsideCounts: async () => ({ view: 'outside', active: [], items: [], total: 0, page: 1, pageSize: 20 }),
    readInventoryCheckSessions: async (params: Record<string, unknown>) => { sessionReads.push(params); return { items: [selected], total: 1, page: 1, pageSize: 20 } },
    readInventoryCheckSession: async () => (sessionLoads++, { item: selected, items: memberOverride ?? [observation], ...(sessionApproval ? { approval: sessionApproval } : {}) }),
    decideInventoryCheckLine: async (scope: unknown, input: Record<string, unknown>) => {
      lineCalls.push({ scope, input })
      const next = lineScript.shift()
      if (!next) throw new Error('no scripted line answer')
      if (next instanceof Error) throw next
      sessionApproval = next.approval
      return next
    },
    decideInventoryCheckApproval: async (scope: unknown, input: { decision: string; requestId: string }) => {
      decisions.push({ scope, input })
      const next = decideScript.shift()
      if (!next) throw new Error('no scripted answer')
      if (next instanceof Error) throw next
      sessionApproval = next.approval
      return next
    },
    readInventoryCheckHistory: async () => ({ items: [{ id: 2, session_id: 'check-1', product_id: null, product_name: null, actor_id: 7, actor_name: 'alice', action: 'create', created_at: historyTimestamp, before: null, after: { status: 'open' } }, { id: 1, session_id: 'check-1', product_id: 12, product_name: 'Test variant', actor_id: 7, actor_name: 'alice', action: 'observe', created_at: historyTimestamp, before: { state: 'unstarted' }, after: { state: 'issue', reason: 'History reason' } }], total: 2, page: 1, pageSize: 20 }),
    createInventoryCheckSession: async (...args: unknown[]) => { creates.push(args); return { item: selected, receipt: {} } },
    submitInventoryCheckCounts: async (scope: unknown, input: { branchId: number; requestId: string; lines: Array<Record<string, unknown>> }) => {
      submissions.push({ scope, input })
      if (submitFailure === 'unknown') throw Object.assign(new Error('answer lost'), { outcome: 'unknown' })
      if (submitFailure === 'stale') throw Object.assign(new Error('stock changed'), { status: 409, code: 'inventory_check_stock_changed', outcome: 'not_dispatched' })
      if (submitFailure === 'pending') throw Object.assign(new Error('count in progress'), { status: 409, code: 'inventory_check_count_in_progress', productIds: [13], outcome: 'not_dispatched' })
      if (submitFailure === 'staleNamed') throw Object.assign(new Error('stock changed'), { status: 409, code: 'inventory_check_stock_changed', productIds: [13], outcome: 'not_dispatched' })
      if (submitFailure === 'known') throw Object.assign(new Error('note too long'), { status: 400, code: 'inventory_check_invalid_note', outcome: 'not_dispatched' })
      return { item: { ...selected, id: 'check-submitted', status: 'closed' }, receipt: {}, created: true }
    },
    saveInventoryCheckObservation: async (...args: unknown[]) => {
      saves.push(args)
      if (saveFailure !== 'none') throw Object.assign(new Error('test save failure'), { outcome: saveFailure === 'unknown' ? 'unknown' : 'not_dispatched' })
      const patch = args[2] as Partial<InventoryCheckSessionItem>
      observation = { ...observation, ...patch, revision: observation.revision + 1 }
      return { item: observation, session: selected, receipt: {} }
    },
    changeInventoryCheckSession: async () => { selected = { ...selected, status: selected.status === 'open' ? 'closed' : 'open', revision: selected.revision + 1 }; return { item: selected, receipt: {} } },
  },
}
const mount = () => { forgetDeviceDrafts(); return harness.mount({ component: 'components/inventory/InventoryChecksPage.tsx', app, doubles, props: {} }) }
type Surface = Awaited<ReturnType<typeof mount>>
// A session is opened from its row (found by id: the list names sessions by start and branch, never a stored title).
const clickSessionRow = async (surface: Surface) => { await surface.click(surface.button(/./, surface.find(node => node.getAttribute('data-inventory-check-session') === 'check-1', 'session row'))) }
const openSession = async (surface: Surface, tab = 'sessions') => { await surface.click(surface.button(tab)); await clickSessionRow(surface) }
// Buttons by exact visible text: 'Count' is a prefix of the 'Count sessions' chip, and a dialog's Confirm repeats its action's label.
const exactButtons = (surface: Surface, text: string) => surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === text)
// The page's own Count button carries a pill with how many products it counts, so it is found by its "Count (n)" name.
const countButton = (surface: Surface) => surface.find(node => node.tagName === 'BUTTON' && (node.getAttribute('aria-label') ?? '').startsWith('Count ('), 'page Count button')
const reopenSession = async (surface: Surface) => { await surface.click(surface.button('Leave session')); await openSession(surface) }
const confirmInDialog = async (surface: Surface, text: string) => { await surface.click(exactButtons(surface, text).at(-1)!) }
// The Filters menu (FilterMenu): open it once, expand a section, tick an option.
const chooseFilter = async (surface: Surface, section: string, option: string) => {
  if (!surface.findAll(node => node.getAttribute('data-filter-menu-section') !== null).length) await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'filters', 'Filters trigger'))
  const header = surface.find(node => node.getAttribute('data-filter-menu-section') === section, section + ' section')
  if (header.querySelectorAll('[role="option"]').length === 0) await surface.click(surface.button(/./, header))
  await surface.click(surface.find(node => node.getAttribute('role') === 'option' && header.contains(node) && node.textContent === option, option + ' in ' + section))
}
try {
  delayBootstrap = true
  const bootstrap = await mount()
  await bootstrap.type(bootstrap.field('inventory-check-search'), 'Typed before branch discovery')
  await chooseFilter(bootstrap, 'sort', 'stock: high → low')
  const newestBootstrap = bootstrapReads.at(-1)!
  delayBootstrap = false
  await act(async () => { newestBootstrap.resolve(response()) })
  await bootstrap.settle()
  assert.equal(propsOf(bootstrap.field('inventory-check-search')).value, 'Typed before branch discovery', 'sole-branch discovery preserves controls typed while its request was pending')
  assert.equal(productRequests.at(-1)?.branchId, '1')
  assert.equal(productRequests.at(-1)?.query, newestBootstrap.params.query)
  assert.equal(productRequests.at(-1)?.sortBy, 'stock')
  assert.equal(productRequests.at(-1)?.sortDirection, 'desc')
  for (const older of bootstrapReads.slice(0, -1)) older.resolve({ ...response(), items: [{ ...product, name: 'Stale bootstrap result' }] })
  await bootstrap.settle()
  assert.ok(!bootstrap.text().includes('Stale bootstrap result'), 'older bootstrap requests remain fenced after branch discovery')
  await bootstrap.unmount()
  const filtering = await mount()
  assert.ok(filtering.find(node => node.getAttribute('data-inventory-check-page') !== null, 'Inventory page root').className.split(' ').includes('page-scroll'))
  const retainedFilters: Record<string, string> = { branchId: '1' }
  for (const [section, label, value, key] of [
    ['brand', 'Off-page brand', 'Off-page brand', 'brand'], ['category', 'Off-page category', 'Off-page category', 'category'],
    ['stockState', 'low_stock', 'low_stock', 'stockState'],
    ['checkState', 'inventory_check_status_differs', 'issue', 'checkState'], ['sort', 'stock: high → low', 'stock', 'sortBy'],
  ]) {
    const beforeFilter = productRequests.length
    await chooseFilter(filtering, section, label)
    retainedFilters[key] = value
    assert.ok(productRequests.length > beforeFilter, `${key} changes the request key and dispatches a fresh query`)
    for (const [field, expected] of Object.entries(retainedFilters)) assert.equal(productRequests.at(-1)?.[field], expected, `${field} survives the next filter change`)
  }
  assert.equal(productRequests.at(-1)?.sortDirection, 'desc', 'a Sort choice sends its field and its direction together')
  await chooseFilter(filtering, 'sort', 'stock: low → high')
  assert.deepEqual([productRequests.at(-1)?.sortBy, productRequests.at(-1)?.sortDirection], ['stock', 'asc'], 'the other direction of the same field is one more choice in the same section')
  assert.equal(filtering.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'filters', 'Filters trigger').getAttribute('title'), 'filters (5)', 'the Filters trigger counts the four chosen filters and the non-default Sort')
  await filtering.unmount()
  const surface = await mount()
  assert.ok(surface.text().includes('Test variant'))
  assert.ok(!surface.text().includes('inventory_check_filter_options_limited'), 'the capped-facet note is not a line of prose in the toolbar')
  assert.equal(surface.findAll(node => node.getAttribute('aria-label') === 'inventory_check_filter_options_limited').length, 0, 'and it is no hint button beside Filters any more')
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'filters', 'Filters trigger'))
  await surface.click(surface.button(/./, surface.find(node => node.getAttribute('data-filter-menu-section') === 'category', 'category section')))
  assert.ok(!surface.find(node => node.getAttribute('data-filter-menu-section') === 'category', 'category section').textContent.includes('inventory_check_filter_options_limited'), 'a list the server did not cap carries no note')
  await chooseFilter(surface, 'brand', 'Off-page brand')
  assert.ok(surface.find(node => node.getAttribute('data-filter-menu-section') === 'brand', 'brand section').textContent.includes('inventory_check_filter_options_limited'), 'a capped list says so inside its own Filters section, where the person is choosing')
  assert.ok(surface.text().includes('Off-page brand'), 'filter options come from the complete cohort facet response, never the visible products')
  await surface.click(surface.find(node => node.getAttribute('role') === 'option' && node.textContent === 'all' && surface.find(n => n.getAttribute('data-filter-menu-section') === 'brand', 'brand section').contains(node), 'brand All row'))
  assert.ok(!surface.text().includes('913.27') && !surface.text().includes('Sold') && !surface.text().includes('Cust'), 'no cost, price or sales figure on the list, though the role still stores those grants and the answer carries them')
  assert.equal(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent.trim() === 'Today').length, 0, 'the list has no sales date range')
  await openSession(surface)
  assert.ok(surface.text().includes('19/10/2026 09:30') && surface.text().includes('Test branch') && surface.text().includes('@alice'), 'the session bar names the session by start, branch and creator')
  await surface.click(surface.button('Report difference'))
  await surface.type(surface.field('inventory-check-count-12'), '0')
  await surface.type(surface.field('inventory-check-reason-12'), 'Shelf differs')
  saveFailure = 'unknown'
  await surface.click(surface.button('Save difference'))
  assert.ok(surface.text().includes('Save result unknown'))
  assert.ok(!surface.text().includes('Counted 0'), 'unknown acknowledgement never becomes optimistic saved state')
  const first = saves.at(-1)!
  saveFailure = 'none'
  await surface.click(surface.button('Retry'))
  const second = saves.at(-1)!
  assert.deepEqual(second.slice(1), first.slice(1), 'unknown retry retains product, patch, both revisions and request ID')
  assert.ok(surface.text().includes('Counted 0'), 'confirmed zero survives resumed server observations')
  assert.ok(surface.text().includes('Shelf differs'))
  readRevision = '2'
  await surface.render({})
  assert.ok(surface.text().includes('@alice') && surface.text().includes('Shelf differs'), 'ordinary own-write channel invalidation preserves the selected session')
  await surface.click(surface.button('Test variant'))
  const detailText = surface.find(node => node.getAttribute('data-inventory-check-detail') !== null, 'detail list').textContent
  // 17 Nov: the detail is Products' own modal (name as the title, brand and barcode in its header, stock with its unit, expiry) with Inventory's check facts in its slot
  assert.ok(detailText.includes('Starting stock9') && detailText.includes('Difference−1'), 'the check facts show the fixed baseline and the drift: ' + detailText)
  assert.ok(detailText.includes('Received date01/10/2026'), 'and the latest received date: ' + detailText)
  assert.ok(detailText.includes('Counted0 (−8)') && detailText.includes('Check statusDiffers · Shelf differs'), 'and the count against stock and the check status with its reason: ' + detailText)
  const modalText = surface.text().replace(/\s+/g, ' ')
  assert.ok(modalText.includes('Stock') && modalText.includes('8') && modalText.includes('pcs') && /Expiry15\/03\/2027 \d+d/.test(modalText) && !modalText.includes('2027-03-15'), 'the product rows show the stock with its unit and the next expiry as dd/mm/yyyy with a days-left suffix: ' + modalText)
  assert.equal(surface.find(node => node.getAttribute('data-detail-meta-row') !== null, 'brand and category line').textContent, 'Test brand', 'the brand sits in the header, as on Products')
  assert.ok(!modalText.includes('Product Test variant') && surface.findAll(node => node.tagName === 'H2' && node.textContent.trim() === 'Product').length === 0, 'the name is the title: no Product heading')
  assert.ok(!/Cost|Price|Sold|Customers/.test(detailText) && modalText.includes('Selling$17.00') && !modalText.includes('913.27') && !/Cost|Margin/.test(modalText), 'an employee with the price grant sees the selling price but never the cost or the margin: ' + modalText)
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Close', 'detail close'))
  await surface.click(surface.button('Close session'))
  assert.ok(surface.text().includes('Close this count?'), 'Close first shows the shared review')
  const closeReview = surface.find(node => node.tagName === 'DL', 'close review').textContent
  assert.ok(closeReview.includes('products1') && closeReview.includes('Done0') && closeReview.includes('Differs0') && closeReview.includes('Not started1'), 'the review lists total / done / issue / not started counts: ' + closeReview)
  assert.ok(surface.text().includes('19/10/2026 · Test branch'), 'the review names the session by its start date and branch, not by a stored title')
  await confirmInDialog(surface, 'Close session')
  assert.equal(surface.findAll(node => node.getAttribute('data-check-action') === 'done').length, 0, 'closed session cannot edit')
  await surface.click(surface.button('Resume session'))
  assert.equal(surface.findAll(node => node.getAttribute('data-check-action') === 'done').length, 1)
  await openSession(surface)
  assert.equal(surface.findAll(node => node.getAttribute('data-check-action') === 'done').length, 1, 'reselecting the current session returns to its editable product list')
  await surface.click(surface.button('history'))
  assert.ok(surface.text().includes('History reason'), 'session immutable action history is read through the dedicated endpoint')
  assert.ok(surface.text().includes('20/10/2026 01:05'), 'SQLite UTC history timestamps use dd/mm/yyyy and 24-hour business time across midnight')
  const historyText = surface.find(node => node.getAttribute('data-inventory-check-history') === '1', 'observe event').textContent
  assert.equal(historyText, '20/10/2026 01:05 · @alice · Test variant · Not started → Differs · History reason', 'a history row reads date · user · product · state change · reason, with no ids')
  assert.ok(surface.find(node => node.getAttribute('data-inventory-check-history') === '2', 'create event').textContent.endsWith('Session created'), 'a session-level event names its action')
  const allHistory = surface.findAll(node => node.getAttribute('data-inventory-check-history') !== null).map(node => node.textContent).join('|')
  assert.ok(!allHistory.includes('inventory_check_') && !allHistory.split(/[^a-z_]+/i).some(word => ['observe', 'create', 'close', 'resume', 'unstarted'].includes(word)) && !allHistory.includes('#'), 'no raw action key or product id reaches the screen: ' + allHistory)
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Close', 'history close'))
  await surface.unmount()

  app.user = { ...app.user, id: 8 }
  const other = await mount()
  await openSession(other)
  assert.ok(other.text().includes('Shelf differs'), 'permitted staff can view another account session')
  assert.equal(other.findAll(node => node.getAttribute('data-check-action') === 'done').length, 0, 'another employee cannot edit the creator session')
  await other.unmount()

  app.user = { ...app.user, id: 7 }
  oldServer = true
  const creation = await mount()
  Object.defineProperty(crypto, 'randomUUID', { configurable: true, writable: true, value: undefined })
  await openSession(creation)
  await creation.click(creation.button('Leave session'))
  await creation.click(countButton(creation))
  const reviewRows = creation.find(node => node.tagName === 'DL', 'count review').textContent
  assert.ok(creation.text().includes('Start a count?') && reviewRows.includes('products1') && reviewRows.includes('Test branch'), 'Count reviews the product count and branch before anything is created: ' + reviewRows)
  assert.equal(creates.length, 0, 'nothing is created until the review is confirmed')
  await creation.click(creation.button('Cancel', creation.find(node => node.tagName === 'DL', 'review').parentNode!.parentNode!))
  assert.equal(creates.length, 0, 'Cancel creates nothing')
  await creation.click(countButton(creation))
  await confirmInDialog(creation, 'Count')
  const input = creates.at(-1)?.[1] as { productIds: number[]; scope: Record<string, unknown>; requestId: string }
  assert.deepEqual(input.productIds, [12])
  assert.equal(input.scope.membership, 'visible_page', 'creation records its actual bounded membership')
  assert.deepEqual(Object.keys(input.scope).sort(), ['branchId', 'membership', 'page', 'pageSize', 'sortBy', 'sortDirection'], 'the session scope holds chosen values only: no empty filter, no summary flag, no date')
  assert.match(input.requestId, /^inventory_check_\d+_[a-z0-9]+$/, 'session creation uses the shared supported-browser fallback without randomUUID')
  restoreUuid()
  await creation.unmount()
  oldServer = false

  failRead = true
  const failed = await mount()
  assert.ok(failed.text().includes('Inventory not loaded'))
  assert.ok(!failed.text().includes('Test variant'), 'failed read never substitutes cached catalog rows')
  failRead = false
  const beforeRetry = productRequests.length
  await failed.click(failed.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'retry', 'load Retry'))
  assert.ok(productRequests.length > beforeRetry && failed.text().includes('Test variant') && !failed.text().includes('Inventory not loaded'), 'the load error offers Retry, which re-reads and brings the rows back')
  await failed.unmount()

  const switching = await mount()
  await openSession(switching)
  await switching.click(switching.button('Edit difference'))
  await switching.type(switching.field('inventory-check-reason-12'), 'Private A draft')
  app.user = { ...app.user, id: 8 }
  await switching.render({})
  assert.equal(switching.findAll(node => node.getAttribute('id') === 'inventory-check-reason-12').length, 0)
  assert.equal(dirtyWork.getDirtyWork().filter(entry => entry.pageId === 'inventory').length, 0, 'actor transitions detach actual row dirty entries without allowing a stale guard to retain protected input')
  app.user = { ...app.user, id: 7 }
  await switching.render({})
  assert.ok(!switching.text().includes('Private A draft'), 'A→B→A remount never restores private in-memory drafts')
  assert.equal(switching.findAll(node => node.getAttribute('data-check-action') === 'done').length, 0, 'account transition returns to unselected Products')
  await switching.unmount()

  const raced = await mount()
  delayedProducts = () => {}
  await raced.type(raced.field('inventory-check-search'), 'older query')
  const oldResponse = delayedProducts as (value: unknown) => void
  delayedProducts = null
  await raced.type(raced.field('inventory-check-search'), 'newer query')
  assert.equal(productRequests.at(-1)?.query, 'newer query')
  oldResponse({ ...response(), items: [{ ...product, name: 'STALE PRIVATE RESULT' }] })
  await raced.settle()
  assert.ok(!raced.text().includes('STALE PRIVATE RESULT'), 'late query completion cannot publish under a different query')
  await openSession(raced)
  await raced.click(raced.button('Edit difference'))
  await raced.type(raced.field('inventory-check-reason-12'), 'Known refusal draft')
  saveFailure = 'known'
  await raced.click(raced.button('Save difference'))
  assert.ok(raced.text().includes('Check not saved'))
  assert.equal((raced.field('inventory-check-reason-12') as unknown as { value: string }).value, 'Known refusal draft')
  saveFailure = 'none'
  const previous = saves.at(-1)!
  await raced.click(raced.button('Retry'))
  assert.deepEqual(saves.at(-1)?.slice(1), previous.slice(1), 'known-refusal retry also keeps frozen expected revisions')
  app.user = { ...app.user, permissions: { ...app.user.permissions, inventory_check_show_cost: false, inventory_check_show_stock: false, inventory_check_show_sales: false } }
  await raced.render({})
  assert.ok(!raced.text().includes('Now 8'), 'same-account field revocation synchronously detaches protected row values')
  assert.ok(!raced.text().includes('Counted 0'), 'stock denial also removes the saved count')
  assert.equal(raced.findAll(node => node.getAttribute('id') === 'inventory-check-reason-12').length, 0)
  await raced.unmount()

  const blindOwner = await mount()
  await openSession(blindOwner)
  assert.ok(blindOwner.text().includes('Counted 0'), 'a creator keeps their own entered count while system stock stays hidden')
  assert.ok(!blindOwner.text().includes('Now 8'))
  await blindOwner.click(blindOwner.button('Edit difference'))
  await blindOwner.type(blindOwner.field('inventory-check-count-12'), '37')
  await blindOwner.click(blindOwner.button('Save difference'))
  assert.equal((saves.at(-1)?.[2] as { counted_quantity: number }).counted_quantity, 37)
  assert.ok(blindOwner.text().includes('Counted 37'))
  await blindOwner.unmount()
  app.user = { ...app.user, id: 8 }
  const blindOther = await mount()
  // The Issues section is gone (Differs is a status chip on the list, and the third section is Tasks): the session is opened from Count sessions.
  assert.equal(blindOther.findAll(node => node.tagName === 'BUTTON' && node.textContent === 'issues').length, 0, 'no Issues section chip any more')
  await openSession(blindOther)
  assert.equal(productRequests.at(-1)?.sessionId, 'check-1')
  assert.equal(productRequests.at(-1)?.branchId, '1', 'a session opened from the list resumes its actual branch/session identity')
  assert.ok(!blindOther.text().includes('37'), 'the page draws no count for a viewer without stock, even if the answer carried one')
  assert.ok(!blindOther.text().includes('Counted 37'), 'stock-blind staff cannot see another creator entered count')
  assert.equal(blindOther.findAll(node => node.getAttribute('data-check-action') === 'issue').length, 0)
  await blindOther.unmount()
  app.user = { ...app.user, role_code: 'admin' }
  const admin = await mount()
  await openSession(admin)
  assert.equal(admin.findAll(node => node.getAttribute('data-check-action') === 'done').length, 1, 'administrator authority can edit another creator session')
  await admin.click(admin.button('Test variant'))
  const adminDetail = admin.find(node => node.getAttribute('data-inventory-check-detail') !== null, 'detail list').textContent
  assert.ok(!/Cost|Price|Sold|Customers/.test(adminDetail), 'the check-fact list itself carries no money row')
  const adminModal = admin.text().replace(/\s+/g, ' ')
  assert.ok(adminModal.includes('$913.27') && adminModal.includes('$17.00'), 'an administrator sees the cost and the selling price on the detail (owner, 17 Nov): ' + adminModal)
  await admin.unmount()

  // The old Issues link opens Tasks (the section was renamed): the cold URL is mapped through the shared hook and republished under its new name.
  window.history.replaceState(null, '', '/inventory?retained=1#hub:inventory:issues')
  productTotal = 41
  const cold = await mount()
  assert.equal(cold.button('inventory_check_tasks').getAttribute('aria-pressed'), 'true', 'cold Inventory URL selects Tasks through the actual shared hook')
  assert.ok(cold.text().includes('All Branches'), 'with two branches the board looks at both until one is chosen (A240)')
  assert.equal(window.location.hash, '#hub:inventory:tasks', 'the old anchor is republished under the new section name')
  assert.equal(window.location.search, '?retained=1', 'initial section publication preserves query state')
  await cold.click(cold.button('inventory'))
  assert.equal(window.location.hash, '#hub:inventory:products')
  await cold.click(cold.button('sessions'))
  assert.equal(window.location.hash, '#hub:inventory:sessions')
  await act(async () => { window.history.back() }); await cold.settle()
  assert.equal(cold.button('inventory').getAttribute('aria-pressed'), 'true', 'Back restores the previously committed Products section')
  await act(async () => { window.history.back() }); await cold.settle()
  assert.equal(cold.button('inventory_check_tasks').getAttribute('aria-pressed'), 'true', 'Back restores the cold Tasks section')
  await act(async () => { window.history.forward() }); await cold.settle()
  assert.equal(cold.button('inventory').getAttribute('aria-pressed'), 'true', 'Forward restores the committed Products section')
  blockNavigation = true
  const blockedHash = window.location.hash
  await cold.click(cold.button('sessions'))
  assert.equal(window.location.hash, blockedHash)
  assert.equal(cold.button('inventory').getAttribute('aria-pressed'), 'true', 'page body defers to the app navigation guard instead of switching eagerly')
  blockNavigation = false
  await cold.click(cold.button('sessions'))
  await clickSessionRow(cold)
  await cold.click(cold.button('next'))
  assert.equal(productRequests.at(-1)?.page, 2)
  await cold.click(cold.button('Edit difference'))
  await cold.type(cold.field('inventory-check-reason-12'), 'Guarded local draft')
  assert.ok(dirtyWork.getDirtyWork().some(entry => entry.pageId === 'inventory'), 'the actual row registers its entered count/reason in the actual shared dirty-work registry')
  assert.equal(propsOf(cold.button('Leave session')).disabled, true)
  assert.equal(propsOf(cold.button('Close session')).disabled, true)
  assert.equal(cold.findAll(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'refresh').length, 0, 'the page has no refresh button: it reads again when something changes')
  assert.equal(propsOf(cold.find(node => node.getAttribute('data-inventory-check-query-lock') !== null, 'query controls')).disabled, true)
  assert.equal(propsOf(cold.find(node => node.getAttribute('data-inventory-check-pager-lock') !== null, 'paging controls')).disabled, true)
  const beforeBlockedInput = productRequests.length
  await cold.type(cold.field('inventory-check-search'), 'must not change scope')
  assert.equal(productRequests.length, beforeBlockedInput)
  await cold.click(cold.button('inventory_check_tasks'))
  assert.equal(productRequests.at(-1)?.page, 2, 'a rejected section request cannot eagerly reset pagination and remount a dirty row')
  assert.equal((cold.field('inventory-check-reason-12') as unknown as { value: string }).value, 'Guarded local draft', 'rejected section navigation preserves the mounted local editor')
  assert.equal(cold.button('inventory').getAttribute('aria-pressed'), 'true')
  await cold.click(cold.button('Cancel'))
  assert.equal(dirtyWork.getDirtyWork().filter(entry => entry.pageId === 'inventory').length, 0, 'actual row Cancel releases navigation protection')
  assert.equal(propsOf(cold.button('Leave session')).disabled, false)
  await cold.click(cold.button('sessions'))
  assert.equal(cold.button('sessions').getAttribute('aria-pressed'), 'true')
  await cold.unmount()
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  const shrinking = await mount()
  await shrinking.click(shrinking.button('next'))
  await shrinking.click(shrinking.button('next'))
  assert.equal(productRequests.at(-1)?.page, 3)
  productTotal = 1
  emptyPastLastPage = true
  const beforeShrink = productRequests.length
  // The list is read again after a submission; a total that has shrunk sends it back to the last valid page.
  const shrinkRow = shrinking.find(node => node.getAttribute('data-inventory-check-row') === '12', 'row 12')
  await shrinking.type(shrinking.find(node => node.getAttribute('data-check-count') !== null && shrinkRow.contains(node), 'row count'), '8')
  await shrinking.click(shrinking.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
  await confirmInDialog(shrinking, 'Submit')
  assert.deepEqual(productRequests.slice(beforeShrink).map(request => request.page), [3, 1], 'a smaller authoritative total re-requests the valid page through the shared pager')
  assert.ok(shrinking.text().includes('Test variant'), 'the re-request restores rows after the former last page is empty')
  await shrinking.unmount()
  emptyPastLastPage = false
  productTotal = 1

  // Back / Next / rows-per-page contract (owner ask, 1 Nov 2026). 45 families at the fixed 20 per page = 3 pages.
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  productTotal = 45
  const paging = await mount()
  const pager = () => paging.find(node => node.getAttribute('data-inventory-check-pager-lock') !== null, 'paging controls')
  const arrow = (name: 'back' | 'next') => paging.button(name, pager())
  const lastPage = () => productRequests.at(-1)?.page
  assert.equal(lastPage(), 1, 'the list opens on page 1')
  assert.equal(propsOf(arrow('back')).disabled, true, 'Back is disabled on the first page')
  assert.equal(propsOf(arrow('next')).disabled, false)
  assert.equal(productRequests.at(-1)?.summary, undefined, 'page 1 asks for the check counts and filter options')
  // The page controls are drawn above the list AND below it (14 Nov), from one state: stepping from either sends ONE request and both show the same page.
  const pagerAt = (position: 'top' | 'bottom') => paging.find(node => node.getAttribute('data-inventory-check-pager') === position, `${position} pager`)
  const topPager = pagerAt('top'), bottomPager = pagerAt('bottom')
  const seen = (node: typeof topPager) => node.querySelectorAll('[aria-live]').reduce((text, live) => text.replace(live.textContent, ''), node.textContent) // the bottom mount alone carries the polite live region
  assert.ok(topPager !== bottomPager && topPager.textContent.length > 0 && seen(topPager) === seen(bottomPager), 'the top and bottom pagers read the same')
  const beforeBottom = productRequests.length
  await paging.click(paging.button('next', bottomPager)); assert.equal(lastPage(), 2)
  assert.equal(productRequests.length, beforeBottom + 1, 'one request per page step, whichever pager was used')
  assert.ok(pagerAt('top').textContent.includes('page 2 of 3') && pagerAt('bottom').textContent.includes('page 2 of 3'), 'both pagers moved to page 2 with the true total')
  const beforeTop = productRequests.length
  await paging.click(paging.button('back', pagerAt('top'))); assert.equal(lastPage(), 1)
  assert.equal(productRequests.length, beforeTop + 1, 'stepping from the top is one request too')
  await paging.click(arrow('next')); assert.equal(lastPage(), 2)
  assert.equal(productRequests.at(-1)?.summary, 0, 'a page step inside the same scope asks the server to skip them')
  await paging.click(paging.button('Stats'))
  assert.ok(paging.text().includes('Not checked17') && !paging.text().includes('Checked OK'), 'and the page keeps the counts it already had')
  await paging.click(arrow('next')); assert.equal(lastPage(), 3)
  assert.equal(propsOf(arrow('next')).disabled, true, 'Next is disabled on the last page')
  assert.equal(propsOf(arrow('back')).disabled, false)
  await paging.click(arrow('back')); assert.equal(lastPage(), 2, 'Back from page 3 requests page 2')
  await paging.click(arrow('back')); assert.equal(lastPage(), 1, 'Back from page 2 requests page 1')
  assert.equal(propsOf(arrow('back')).disabled, true)
  await paging.click(arrow('next')); await paging.click(arrow('next'))
  await chooseFilter(paging, 'brand', 'Off-page brand')
  assert.equal(lastPage(), 1, 'a filter change returns to page 1')
  assert.equal(productRequests.at(-1)?.summary, undefined, 'a changed scope asks for fresh counts again')
  assert.equal(productRequests.at(-1)?.brand, 'Off-page brand')
  await paging.click(arrow('next'))
  await chooseFilter(paging, 'sort', 'stock: high → low')
  assert.equal(lastPage(), 1, 'a sort change returns to page 1')
  assert.equal(productRequests.at(-1)?.sortBy, 'stock')
  await paging.click(arrow('next'))
  await paging.type(paging.field('inventory-check-search'), 'serum')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)) }); await paging.settle()
  assert.equal(productRequests.at(-1)?.query, 'serum')
  assert.equal(lastPage(), 1, 'a new search returns to page 1')
  // P10-20 removed the rows-per-page chooser from every shared pager, so Inventory Check always asks for 20.
  assert.equal(paging.findAll(node => node.tagName === 'SELECT' && pager().contains(node)).length, 0, 'no rows-per-page chooser is offered')
  assert.ok(productRequests.slice(-12).every(request => Number(request.pageSize) === 20), 'every paged request uses the default 20 rows')
  await paging.unmount()
  productTotal = 1

  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  app.user = { ...app.user, role_code: 'employee', permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS, contacts: true } }
  const beforeSummary = productRequests.length
  const strip = await mount()
  assert.ok(productRequests.slice(beforeSummary).every(request => request.customerRanking === undefined && request.startDate === undefined && request.endDate === undefined), 'no ranking opt-in and no date range is requested, even for a role with Contacts access')
  assert.equal(strip.findAll(node => node.tagName === 'BUTTON' && /top_products|top_customers/.test(`${node.getAttribute('aria-label') ?? ''}${node.textContent}`)).length, 0, 'there are no ranking controls')
  await strip.click(strip.button('Stats'))
  const stripText = strip.text()
  assert.ok(stripText.includes('In check2') && stripText.includes('Not checked17') && !stripText.includes('Checked OK') && !stripText.includes('Differs'), 'the summary is the check counts: in this check, not yet checked (no Checked OK or Differs card)')
  assert.ok(!/Sold|Customers|Top products|Total products|Stock quantity/.test(stripText), 'and nothing about sales')
  await strip.unmount()

  productOverride = [
    { ...product, check_status: 'ok', check_counted_quantity: 8, check_by: 'amy', check_at: '2026-10-30 08:15:00' },
    { ...product, id: 13, name: 'Second product', check_status: 'issue', check_approval: 'waiting', check_counted_quantity: 3, check_note: 'Two boxes crushed', check_by: 'ben', check_at: '2026-10-31 09:00:00' },
    { ...product, id: 14, name: 'Third product', check_status: 'not_checked' },
  ]
  const listed = await mount()
  const rowText = (id: number) => listed.find(node => node.getAttribute('data-inventory-check-row') === String(id), `row ${id}`).textContent
  assert.ok(!rowText(12).includes('Checked OK') && !rowText(12).includes('Counted') && rowText(12).replace(/\u00a0/g, ' ').includes(`@amy · ${fmtDateTime24('2026-10-30 08:15:00')}`), 'a checked product shows who checked it when, and no status word or Counted: ' + rowText(12))
  assert.ok(rowText(13).includes('Attention!') && rowText(13).includes('Counted 3') && rowText(13).includes('Two boxes crushed') && rowText(13).includes('@ben') && !rowText(13).includes('Differs'), 'a waiting count shows Counted and its note: ' + rowText(13))
  assert.ok(!rowText(14).includes('Counted') && !rowText(14).includes('@'), 'a product nobody checked has no count and no checker: ' + rowText(14))
  assert.ok(listed.text().includes('Last checked') && listed.text().includes('Counted') && !listed.text().includes('Status'), 'the pinned header names the columns, with no Status column')
  await listed.unmount()
  productOverride = null

  // ---- 6.0.1044: the list counts by itself. Pick products, type counts in the rows, Submit once. Nothing here writes stock. ----
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  app.user = { ...app.user, id: 7, role_code: 'employee', permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS } }
  productOverride = [{ ...product }, { ...product, id: 13, name: 'Second product', quantity: 5 }, { ...product, id: 14, name: 'Third product', quantity: 9 }]
  const counting = await mount()
  const rowOf = (id: number) => counting.find(node => node.getAttribute('data-inventory-check-row') === String(id), `row ${id}`)
  const inside = (id: number, attribute: string) => counting.find(node => node.getAttribute(attribute) !== null && rowOf(id).contains(node), `${attribute} of ${id}`)
  const barAction = (name: string) => counting.find(node => node.getAttribute('data-selection-action') === name, name)
  const selectedText = () => counting.find(node => node.getAttribute('data-selected-count') !== null, 'selected count').textContent
  // 14 Nov: no check box. A row is picked by typing its count; 24 Dec: the popover has no matches / does-not-match buttons, so a picked row with no number is a count typed and erased again.
  const typeThenErase = async (id: number) => { await counting.type(inside(id, 'data-check-count'), '1'); await counting.type(inside(id, 'data-check-count'), '') }
  const noWork = () => dirtyWork.getDirtyWork().filter(entry => entry.pageId === 'inventory').length
  const buttonsLabelled = (label: string) => counting.findAll(node => node.tagName === 'BUTTON' && (node.getAttribute('aria-label') ?? '').startsWith(label))
  assert.equal(buttonsLabelled('Count (').length, 0, 'no Count (n) button: the rows count themselves')
  assert.equal(buttonsLabelled('refresh').length, 0, 'and no refresh button')
  assert.equal(counting.findAll(node => node.getAttribute('data-check-select') !== null || node.getAttribute('type') === 'checkbox').length, 0, 'no check box: nothing is ticked by default')
  assert.equal(counting.findAll(node => node.getAttribute('data-count-box') !== null).length, 3, 'a count box on each product')
  assert.equal(barAction('submit').getAttribute('aria-disabled'), 'true', 'Submit waits for an answer')
  await counting.type(inside(12, 'data-check-count'), '8')
  await typeThenErase(13); await typeThenErase(14)
  assert.equal(selectedText(), '3 counted', 'typing a count picks the row, and it stays picked when the number is erased')
  assert.equal(barAction('submit').getAttribute('title'), 'Enter a count for every selected product.', 'Submit says why it cannot go yet')
  await counting.type(inside(13, 'data-check-count'), '4')
  await counting.type(inside(14, 'data-check-count'), '9')
  assert.equal((inside(14, 'data-check-count') as unknown as { value: string }).value, '9', 'the figure typed is the stock the person saw')
  assert.equal(barAction('submit').getAttribute('aria-disabled'), null, 'every picked row has a count: Submit is ready')
  assert.equal(rowOf(12).querySelectorAll('[data-check-draft-note]').length, 0, 'a count that matches asks for no note')
  const noteOf13 = () => counting.find(node => isCauseNote(node) && rowOf(13).contains(node), 'note of 13')
  const gapsOf13 = () => rowOf(13).querySelectorAll('[data-stock-gap]').length
  assert.deepEqual([noteOf13().getAttribute('aria-required'), noteOf13().getAttribute('aria-invalid'), gapsOf13()], ['true', null, 0], 'needed, and not red before anything')
  const before13 = submissions.length
  await counting.click(barAction('submit'))
  assert.equal(gapsOf13(), 2, 'a row below stock with no reason and no note wears the red rectangles')
  assert.ok(!counting.text().includes('Submit these counts?') && counting.text().includes('Choose a reason.'), 'no question and the sentence: ' + counting.text().slice(0, 300))
  assert.equal(submissions.length, before13, 'nothing is sent')
  await counting.type(noteOf13(), 'Two missing')
  await chooseReason(counting, 'Missing', rowOf(13))
  assert.equal(gapsOf13(), 0)
  assert.equal(noWork(), 1, 'counts in progress register with the shared guard, so leaving the page asks first')
  const beforeGuard = window.location.hash
  await counting.click(counting.button('sessions'))
  assert.equal(window.location.hash, beforeGuard, 'a section change is held while counts are not submitted')
  const savesBefore = saves.length, createsBefore = creates.length, sentBefore = submissions.length
  await counting.click(barAction('submit'))
  assert.ok(counting.text().includes('Submit these counts?'), 'Submit first shows the shared review')
  const submitReview = counting.find(node => node.tagName === 'DL', 'submit review').textContent
  assert.ok(submitReview.includes('products3') && submitReview.includes('Test branch') && submitReview.includes('Differences1'), 'products, branch and how many differ: ' + submitReview)
  assert.equal(submissions.length, sentBefore, 'nothing is sent until the review is confirmed')
  await counting.click(counting.button('Cancel', counting.find(node => node.tagName === 'DL', 'review').parentNode!.parentNode!))
  assert.equal(submissions.length, sentBefore, 'Cancel sends nothing')
  assert.equal(selectedText(), '3 counted', 'and keeps every pick and count')
  await counting.click(barAction('submit'))
  await confirmInDialog(counting, 'Submit')
  assert.equal(submissions.length, sentBefore + 1)
  const firstSubmission = submissions[sentBefore].input
  assert.equal(firstSubmission.branchId, 1)
  assert.match(firstSubmission.requestId, /^inventory_check_/, 'one request id per attempt')
  assert.deepEqual(firstSubmission.lines, [
    { productId: 12, countedQuantity: 8, seenQuantity: 8, checked: false },
    { productId: 13, countedQuantity: 4, seenQuantity: 5, checked: false, note: 'Two missing', stock_reason: 'Missing' },
    { productId: 14, countedQuantity: 9, seenQuantity: 9, checked: false },
  ], 'every picked product with its count, the stock the person saw, whether it was marked checked, and the reason and note of a shortage')
  assert.deepEqual([saves.length, creates.length], [savesBefore, createsBefore], 'no session is opened and no observation saved: the list submits once')
  assert.deepEqual(notices.at(-1), ['Counts submitted. Waiting for approval.', 'success'])
  assert.equal(selectedText(), '', 'the counts that were sent are cleared')
  assert.equal(noWork(), 0, 'and the guard is released')

  assert.equal(counting.findAll(node => node.getAttribute('data-selected') !== null).length, 0, 'nothing is picked once the counts were sent')

  // an answer that never came: the same request is sent again, the same lines, and the rows stay as they were
  await counting.type(inside(12, 'data-check-count'), '6')
  await sayCauses(counting, 'Two short')
  submitFailure = 'unknown'
  await counting.click(barAction('submit')); await confirmInDialog(counting, 'Submit')
  assert.ok(counting.text().includes('Save result unknown'), 'an unconfirmed submit says so')
  assert.equal(barAction('submit').textContent.trim().replace(/\d+$/, ''), 'retry', 'and the main action becomes Retry')
  assert.equal(propsOf(inside(12, 'data-check-count')).readOnly, true, 'the rows are frozen while it is unconfirmed')
  submitFailure = 'none'
  await counting.click(barAction('submit'))
  assert.equal(submissions.length, sentBefore + 3, 'Retry sends again without a second review')
  assert.deepEqual(submissions[sentBefore + 2].input, submissions[sentBefore + 1].input, 'with the same request id and the same lines')
  assert.equal(selectedText(), '')

  // a product marked checked while stock moved: the server refuses the whole submission, the marks are cleared
  await counting.type(inside(14, 'data-check-count'), '9')
  await counting.type(inside(13, 'data-check-count'), '5')
  submitFailure = 'stale'
  await counting.click(barAction('submit')); await confirmInDialog(counting, 'Submit')
  assert.ok(counting.text().includes('Stock changed after you counted'), 'the person is told why')
  // Owner rule of 4 Dec (D7) replaced "the mark is withdrawn": the figure stays and the new stock is shown beside it for the counter to confirm.
  assert.equal((inside(14, 'data-check-count') as unknown as { value: string }).value, '9', 'the typed figure stays; nothing is blanked')
  assert.equal((inside(13, 'data-check-count') as unknown as { value: string }).value, '5', 'an ordinary count is kept')
  assert.equal(selectedText(), '2 counted', 'both rows stay picked')
  submitFailure = 'known'
  await counting.type(inside(14, 'data-check-count'), '9')
  await counting.click(barAction('submit')); await confirmInDialog(counting, 'Submit')
  assert.ok(counting.text().includes('A reason is too long'), 'a refusal is said in words')
  assert.equal(propsOf(inside(13, 'data-check-count')).readOnly, false, 'and the rows are editable again')
  // a product whose earlier count is being applied right now: said in words with the product named, and the counts are kept (nothing about them is stale)
  submitFailure = 'pending'
  await counting.click(barAction('submit')); await confirmInDialog(counting, 'Submit')
  assert.ok(counting.text().includes('is being applied right now'), 'the person is told why')
  assert.ok(counting.text().includes('Second product'), 'and which product it is, so a blind counter is never left guessing')
  assert.equal((inside(13, 'data-check-count') as unknown as { value: string }).value, '5', 'the counts are kept')
  assert.equal(propsOf(inside(13, 'data-check-count')).readOnly, false, 'and the rows are editable again')
  // a count made against a screen that is out of date: the server names the product, and only its count is withdrawn so it is counted again against the stock now shown
  submitFailure = 'staleNamed'
  await counting.click(barAction('submit')); await confirmInDialog(counting, 'Submit')
  assert.ok(counting.text().includes('Stock changed after you counted'), 'the named stale count is explained')
  // Owner rule of 4 Dec (D7): the named figure stays, flagged with the stock now beside it; Submit is blocked until the counter confirms or changes it.
  assert.equal((inside(13, 'data-check-count') as unknown as { value: string }).value, '5', 'the figure of the product the server named stays')
  assert.ok(counting.text().includes('Stock now'), 'the stock now is shown beside the named figure')
  assert.equal((inside(14, 'data-check-count') as unknown as { value: string }).value, '9', 'a product the server did not name keeps its count')
  assert.equal(selectedText(), '2 counted', 'both rows stay picked')
  submitFailure = 'none'
  await counting.click(barAction('clear'))
  assert.equal(selectedText(), '', 'Clear selection drops every draft')
  assert.equal(noWork(), 0)
  await counting.click(counting.button('sessions'))
  assert.equal(counting.button('sessions').getAttribute('aria-pressed'), 'true', 'with nothing pending the section changes')
  await counting.unmount()

  // changing the branch with counts not submitted asks nothing: the counts are kept on this device per branch, so the switch loses none of them
  branchList = [{ id: 1, name: 'Test branch' }, { id: 2, name: 'Second branch' }]
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  const branchSwitching = await mount()
  await chooseFilter(branchSwitching, 'branchId', 'Test branch')
  assert.ok(!branchSwitching.text().includes('Discard counts not submitted?') && productRequests.at(-1)?.branchId === '1', 'with nothing picked the branch changes at once, without asking')
  const switchRow = () => branchSwitching.find(node => node.getAttribute('data-inventory-check-row') === '12', 'row 12')
  const switchInput = () => branchSwitching.find(node => node.getAttribute('data-check-count') !== null && switchRow().contains(node), 'count 12')
  await branchSwitching.type(switchInput(), '6')
  await chooseFilter(branchSwitching, 'branchId', 'Second branch')
  assert.ok(!branchSwitching.text().includes('Discard counts not submitted?'), 'a branch change with counts typed no longer asks')
  assert.equal(productRequests.at(-1)?.branchId, '2', 'the other branch is read at once'); assert.equal(noWork(), 0, 'and it starts with no counts of its own')
  await chooseFilter(branchSwitching, 'branchId', 'Test branch')
  assert.equal((switchInput() as unknown as { value: string }).value, '6', 'coming back to the first branch finds the typed count again')
  assert.equal(noWork(), 1, 'and it is counted as unsaved work again')
  await branchSwitching.unmount()
  branchList = [{ id: 1, name: 'Test branch' }]

  // a viewer who may not see stock counts blind: no check button, no stock seen, nothing inferred
  app.user = { ...app.user, id: 9, permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS, inventory_check_show_stock: false } }
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  const blindCounting = await mount()
  const blindRow = blindCounting.find(node => node.getAttribute('data-inventory-check-row') === '12', 'blind row 12')
  await blindCounting.click(blindCounting.find(node => node.getAttribute('data-count-box') !== null && blindRow.contains(node), 'blind count box'))
  assert.equal(blindCounting.find(node => node.getAttribute('data-popover-single') !== null, 'count line').textContent.replace(/[^0-9]/g, ''), '', 'blind: no stock figure in the window')
  await blindCounting.click(blindCounting.find(node => node.className.split(/\s+/).includes('window-close'), 'close'))
  assert.equal(blindCounting.findAll(node => node.getAttribute('data-selection-action') === 'mark').length, 0)
  await blindCounting.type(blindCounting.find(node => node.getAttribute('data-check-count') !== null && blindRow.contains(node), 'blind count'), '5')
  await blindCounting.click(blindCounting.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit'))
  await confirmInDialog(blindCounting, 'Submit')
  assert.deepEqual(submissions.at(-1)?.input.lines, [{ productId: 12, countedQuantity: 5, seenQuantity: null, checked: false }], 'blind: no seen quantity is sent')
  assert.ok(!blindCounting.text().includes('Differences'), 'and the review has no difference count to give away')
  await blindCounting.unmount()

  // a viewer who may not count sees the same columns and no controls to count with
  app.user = { ...app.user, id: 10, permissions: { inventory: true, inventory_checks: true, 'inventory_checks:check': false, ...COUNT_FIELDS } }
  const reader = await mount()
  assert.equal(reader.findAll(node => node.getAttribute('data-check-select') !== null || node.getAttribute('data-check-count') !== null || node.getAttribute('data-selection-action') !== null || node.getAttribute('data-check-select-all') !== null).length, 0, 'no check boxes, count inputs or Submit without the right to count')
  assert.ok(reader.text().includes('Test variant') && reader.text().includes('Last checked'), 'the list itself is still there: ' + reader.text().slice(0, 300))
  await reader.unmount()
  productOverride = null
  app.user = { ...app.user, id: 7, permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS } }

  // Counts approval (ic_fix_stock): the panel on a submitted count, and approving, repeating, confirming moved stock and rejecting it.
  const pendingApproval: InventoryCheckApproval = { status: 'pending', lines: 2, applied: 0, submitted_at: '2026-10-19T02:30:00Z', can_approve: true, applied_lines: {} }
  const answerOf = (applied: number, remaining: number, over: Partial<InventoryCheckApproval> = {}): InventoryCheckApprovalDecision =>
    ({ approval: { ...pendingApproval, status: remaining === 0 ? 'approved' : 'pending', applied: 2 - remaining, ...(remaining === 0 ? { decided_at: '2026-10-19T03:00:00Z', decided_by_name: 'boss' } : {}), ...over }, applied, remaining, done: remaining === 0 })
  const submittedItems: InventoryCheckSessionItem[] = [
    { product_id: 12, state: 'issue', revision: 1, counted_quantity: 12, reason: 'Broken box', note: 'Broken box', found_batch_id: 7, baseline_quantity: 7, current_quantity: 7, current_stock: { recorded_damaged_quantity: 2 }, product_snapshot: { ...product, id: 12, name: 'Serum A' } },
    { product_id: 13, state: 'issue', revision: 1, counted_quantity: 3, reason: 'Broken: Box torn', stock_reason: 'Broken', note: 'Box torn', baseline_quantity: 5, current_quantity: 5, product_snapshot: { ...product, id: 13, name: 'Cream B' } },
    { product_id: 14, state: 'done', revision: 1, counted_quantity: 5, reason: null, baseline_quantity: 5, current_quantity: 5, product_snapshot: { ...product, id: 14, name: 'Soap C' } },
  ]
  const savedSession = selected
  selected = { ...selected, status: 'closed', scope: { membership: 'submission' }, created_by: 7, progress: { total: 3, done: 1, issue: 2, unstarted: 0 } }
  memberOverride = submittedItems; sessionApproval = pendingApproval; capabilities = { fixStock: true, approveCounts: true }
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  app.user = { ...app.user, id: 7, role_code: 'admin', permissions: { all: true } as unknown as Record<string, boolean> }
  selected = { ...selected, approval: pendingApproval }
  const approving = await mount()
  await approving.click(approving.button('sessions'))
  const sessionRow = approving.find(node => node.getAttribute('data-inventory-check-session') === 'check-1', 'submitted session row')
  const rowChip = sessionRow.querySelectorAll('[data-approval-status]')
  assert.equal(rowChip.length, 1, 'the Count sessions list tags a submitted count with its approval state')
  assert.equal(rowChip[0].getAttribute('data-approval-status'), 'pending'); assert.ok(rowChip[0].textContent.includes('Attention!'))
  selected = { ...selected, approval: { ...pendingApproval, status: 'approved' } }
  await approving.click(approving.button('inventory')); await approving.click(approving.button('sessions'))
  assert.equal(approving.find(node => node.getAttribute('data-inventory-check-session') === 'check-1', 'row again').querySelectorAll('[data-approval-status="approved"]').length, 1, 'and shows it once decided')
  selected = { ...selected, approval: undefined }
  await approving.click(approving.button('inventory')); await approving.click(approving.button('sessions'))
  assert.equal(approving.find(node => node.getAttribute('data-inventory-check-session') === 'check-1', 'row without approval').querySelectorAll('[data-approval-status]').length, 0, 'a session with no approval carries no tag')
  await clickSessionRow(approving)
  await approving.waitFor(() => approving.findAll(node => node.getAttribute('data-inventory-check-approval') !== null).length === 1, 'the approval panel, its own chunk')
  const panelOf = () => approving.find(node => node.getAttribute('data-inventory-check-approval') !== null, 'approval panel')
  const approvalAction = (name: string) => approving.findAll(node => node.getAttribute('data-approval-action') === name)[0]
  assert.equal(panelOf().getAttribute('data-inventory-check-approval'), 'pending')
  assert.ok(approving.text().includes('Attention!'), 'the submitted count is tagged pending')
  assert.ok(panelOf().textContent.includes('Set to 10'), 'count 12 with 2 damaged units is Set to 10')
  assert.ok(approvalAction('approve') && approvalAction('reject'), 'someone who may decide sees both actions')
  const decidedBefore = decisions.length

  // Cancel in the review sends nothing; confirming sends one request per stock line with the SAME request id until the server says done
  await approving.click(approvalAction('approve'))
  assert.ok(approving.text().includes('Approve these counts?'), 'approving shows the shared review first')
  await approving.click(approving.button('Cancel', approving.find(node => node.tagName === 'DL', 'review').parentNode!.parentNode!))
  assert.equal(decisions.length, decidedBefore, 'Cancel sends nothing')
  decideScript = [answerOf(1, 1), answerOf(1, 0)]
  await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
  assert.equal(decisions.length, decidedBefore + 2, 'the Free plan writes one line per request, so approving took two requests')
  assert.deepEqual(decisions.slice(decidedBefore).map(call => call.input.decision), ['approve', 'approve'])
  assert.equal(decisions[decidedBefore].input.requestId, decisions[decidedBefore + 1].input.requestId, 'every repeat of one approval carries the same request id')
  assert.match(decisions[decidedBefore].input.requestId, /^inventory_check_approval_/)
  assert.deepEqual(notices.at(-1), ['Counts approved. Stock updated.', 'success'])
  assert.equal(panelOf().getAttribute('data-inventory-check-approval'), 'approved', 'the panel shows the decision after the reload')
  assert.equal(approvalAction('approve'), undefined, 'a decided count has no actions')

  // Stock moved since the count is no question: the count is applied as a variance. There is no "Apply anyway" any more.
  sessionApproval = pendingApproval; await approving.click(approving.button('Leave session')); await openSession(approving)
  assert.ok(!approving.text().includes('Apply anyway') && !approving.text().includes('Stock changed since the count'), 'no drift dialog is left')
  // An approval this approver already started continues under the request id that started it, and cannot be rejected; another approver's claim leaves no buttons
  sessionApproval = { ...pendingApproval, applying: true, applying_request_id: 'inventory_check_approval_claimed01' }; await approving.click(approving.button('Leave session')); await openSession(approving)
  assert.equal(approvalAction('reject'), undefined, 'a claimed approval has no Reject')
  const claimedBefore = decisions.length
  decideScript = [answerOf(2, 0)]
  await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
  assert.equal(decisions[claimedBefore].input.requestId, 'inventory_check_approval_claimed01', 'the repeat carries the claimed id, not a new one')
  sessionApproval = { ...pendingApproval, applying: true }; await approving.click(approving.button('Leave session')); await openSession(approving)
  assert.ok(approvalAction('approve'), 'another approver may try: the server takes the approval over when its approver is gone'); assert.equal(approvalAction('reject'), undefined); assert.ok(approvalAction('close'), 'or close it')
  assert.ok(approving.text().includes('Being applied by another approver'))
  // A takeover moves no stock by design: the flow goes on with the repeat, under one request id, and finishes.
  const takeBefore = decisions.length
  decideScript = [{ ...answerOf(0, 2, { applying: true, applying_request_id: 'inventory_check_approval_take0001' }), takeover: true }, answerOf(2, 0)]
  await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
  assert.equal(decisions.length, takeBefore + 2, 'the takeover request and the repeat'); assert.equal(decisions[takeBefore].input.requestId, decisions[takeBefore + 1].input.requestId)
  assert.deepEqual(notices.at(-1), ['Counts approved. Stock updated.', 'success'])
  // While the other approver is still active the server refuses, and the person is told what to do.
  sessionApproval = { ...pendingApproval, applying: true }; await approving.click(approving.button('Leave session')); await openSession(approving)
  decideScript = [Object.assign(new Error('busy'), { status: 409, code: 'inventory_check_approval_in_progress', outcome: 'not_dispatched' })]
  await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
  assert.ok(approving.text().includes('Another approver is applying this count right now. Try again in a few minutes.'), 'and what to do: try again shortly')

  // An answer that never came keeps the request id: the next Approve repeats it without a second review
  sessionApproval = pendingApproval; await approving.click(approving.button('Leave session')); await openSession(approving)
  const lostBefore = decisions.length
  decideScript = [Object.assign(new Error('answer lost'), { outcome: 'unknown' })]
  await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
  assert.ok(approving.text().includes('Save result unknown'), 'an unconfirmed decision says so')
  decideScript = [answerOf(2, 0)]
  await approving.click(approvalAction('approve'))
  assert.equal(decisions.length, lostBefore + 2, 'the retry needs no second review')
  assert.equal(decisions[lostBefore + 1].input.requestId, decisions[lostBefore].input.requestId, 'and carries the same request id')

  // A definite refusal is said in words and drops the request id
  sessionApproval = pendingApproval; await approving.click(approving.button('Leave session')); await openSession(approving)
  decideScript = [Object.assign(new Error('records'), { status: 409, code: 'inventory_check_stock_inconsistent', outcome: 'not_dispatched' })]
  await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
  assert.ok(approving.text().includes('stock records do not add up'), 'a known refusal has its own sentence')

  // A count that cannot be finished: the lines that can be applied are, the refused one is named on its row, and Close ends the rest without moving stock under its own request id
  const started = { applying: true, applying_request_id: 'inventory_check_approval_claimed01' }
  sessionApproval = { ...pendingApproval, ...started, applied: 1, applied_lines: { 12: { before: 7, target: 10, after: 10, at: '2026-10-19T02:40:00Z' } } }; await approving.click(approving.button('Leave session')); await openSession(approving)
  const refusedBefore = decisions.length
  decideScript = [{ ...answerOf(1, 1, started), refused: [{ productId: 13, code: 'inventory_check_count_below_damaged' }] }]
  await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
  assert.equal(decisions.length, refusedBefore + 1, 'nothing but refused lines is left, so the flow stops instead of asking again')
  assert.ok(approving.text().includes('Some lines cannot be applied'), 'said once'); assert.ok(approving.text().includes('close the remaining lines instead'), 'and the way out, because part of it was already applied')
  assert.ok(approving.findAll(node => node.getAttribute('data-approval-refused') === '13')[0]?.textContent.includes('Cannot apply: Count below damaged units'), 'the reason is on the line it belongs to')
  decideScript = [Object.assign(new Error('refused'), { status: 409, code: 'inventory_check_count_below_damaged', outcome: 'not_dispatched', refused: [{ productId: 13, code: 'inventory_check_count_below_damaged' }] })]
  await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
  assert.ok(approving.text().includes('less than the product') && approving.text().includes('close the remaining lines instead'), 'the same refusal as an answer carries the hint too')
  assert.ok(approving.findAll(node => node.getAttribute('data-approval-refused') === '13').length === 1, 'and the line is named again')
  const closeBefore = decisions.length
  decideScript = [{ ...answerOf(0, 0, { closed: { lines: { 13: 'inventory_check_count_below_damaged' } }, applied: 1 }), done: true }]
  await approving.click(approvalAction('close'))
  assert.ok(approving.text().includes('Close the remaining lines?'), 'closing shows the shared review first')
  assert.equal(decisions.length, closeBefore, 'nothing is sent before it is confirmed')
  await confirmInDialog(approving, 'Close')
  assert.equal(decisions.length, closeBefore + 1); assert.equal(decisions[closeBefore].input.decision, 'close'); assert.notEqual(decisions[closeBefore].input.requestId, 'inventory_check_approval_claimed01', 'a close is its own decision with its own request id')
  assert.deepEqual(notices.at(-1), ['Count closed. Closing did not change stock.', 'success'])
  assert.equal(approving.find(node => node.getAttribute('data-approval-status') !== null, 'closed tag').getAttribute('data-approval-status'), 'closed')
  assert.ok(approving.findAll(node => node.getAttribute('data-approval-not-applied') === '13')[0]?.textContent.includes('Not applied: Count below damaged units'), 'the closed count says what was not applied and why')
  assert.equal(approvalAction('approve'), undefined, 'a closed count has no actions'); assert.equal(approvalAction('close'), undefined)

  // Per-line decisions (slice C2): modify, reject, reopen and accept ONE line from the panel, through the page's own hook. Each is one request, the answer replaces the panel's state, and the
  // session is not read again; a refusal says why on the line and reads it once to show it as it is.
  sessionApproval = pendingApproval; await approving.click(approving.button('Leave session')); await openSession(approving)
  const lineButton = (id: number, name: string) => approving.findAll(node => node.getAttribute('data-approval-line-action') === name && approving.find(candidate => candidate.getAttribute('data-approval-line') === String(id), 'line ' + id).contains(node))[0]
  const lineChip = (id: number) => approving.findAll(node => node.getAttribute('data-approval-decision') === String(id))[0]
  const withDecisions = (decided: Record<string, { decision: 'reject' | 'modify'; counted?: number; at: string; by_name?: string }>): InventoryCheckApproval => ({ ...pendingApproval, line_decisions: decided })
  const loadsBefore = sessionLoads, linesBefore = lineCalls.length
  lineScript = [{ approval: withDecisions({ 12: { decision: 'modify', counted: 9, at: '2026-10-19T02:50:00Z', by_name: 'boss' } }), applied: 0, remaining: 2, done: false, line: { productId: 12, action: 'modify' } }]
  await approving.click(lineButton(12, 'modify'))
  await approving.type(approving.find(node => node.getAttribute('data-approval-figure') === '12', 'figure box'), '9')
  assert.equal(approving.find(node => node.getAttribute('data-approval-preview') === '12', 'live Set to').textContent, 'Set to 7', 'ordinary now 7 - 2 damaged = 5, + 9 - seen 7')
  await approving.click(approving.findAll(node => node.getAttribute('data-approval-line-action') === 'confirm')[0])
  assert.equal(lineCalls.length, linesBefore + 1, 'one request'); assert.deepEqual({ ...lineCalls.at(-1)!.input, requestId: undefined }, { productId: 12, action: 'modify', counted: 9, requestId: undefined })
  assert.match(String(lineCalls.at(-1)!.input.requestId), /^inventory_check_line_/); assert.ok(lineChip(12).textContent.includes('Modified to 9'), 'the answer is on the panel')
  assert.equal(sessionLoads, loadsBefore, 'a line decision reads nothing again')
  lineScript = [{ approval: withDecisions({ 12: { decision: 'modify', counted: 9, at: '2026-10-19T02:50:00Z', by_name: 'boss' }, 13: { decision: 'reject', at: '2026-10-19T02:55:00Z', by_name: 'boss' } }), applied: 0, remaining: 1, done: false, line: { productId: 13, action: 'reject' } }]
  await approving.click(lineButton(13, 'reject'))
  assert.ok(approving.text().includes('Reject this line?'), 'rejecting a line shows the shared review first'); assert.ok(approving.text().includes('Open → Rejected'), 'with the line before and after')
  await approving.click(approving.button('Cancel', approving.find(node => node.tagName === 'DL', 'review').parentNode!.parentNode!))
  assert.equal(lineCalls.length, linesBefore + 1, 'Cancel sends nothing')
  await approving.click(lineButton(13, 'reject')); await confirmInDialog(approving, 'Reject')
  assert.equal(lineCalls.length, linesBefore + 2); assert.equal(lineCalls.at(-1)!.input.action, 'reject'); assert.ok(lineChip(13).textContent.includes('Rejected'))
  assert.equal(sessionLoads, loadsBefore, 'still nothing read again')
  lineScript = [{ approval: withDecisions({ 12: { decision: 'modify', counted: 9, at: '2026-10-19T02:50:00Z', by_name: 'boss' } }), applied: 0, remaining: 2, done: false, line: { productId: 13, action: 'reopen' } }]
  await approving.click(lineButton(13, 'reopen'))
  assert.deepEqual({ ...lineCalls.at(-1)!.input, requestId: undefined }, { productId: 13, action: 'reopen', requestId: undefined }); assert.equal(lineChip(13), undefined, 'reopened: the chip is gone')
  const acceptBefore = decisions.length
  decideScript = [{ ...answerOf(1, 1, { line_decisions: { 12: { decision: 'modify', counted: 9, at: '2026-10-19T02:50:00Z', by_name: 'boss' } } }), done: true }] // what was asked for is applied; the approval stays pending
  const reloadsBeforeAccept = sessionLoads
  await approving.click(lineButton(13, 'accept'))
  await confirmInDialog(approving, 'Approve'); assert.equal(decisions.length, acceptBefore + 1, 'accepting a line is one request, after its review'); assert.deepEqual(decisions.at(-1)!.input.productIds, [13]); assert.equal(decisions.at(-1)!.input.decision, 'approve')
  assert.equal(sessionLoads, reloadsBeforeAccept, 'accepting a line while the count stays pending reads nothing again')
  lineScript = [Object.assign(new Error('applied'), { status: 409, code: 'inventory_check_line_applied', outcome: 'not_dispatched' })]
  const reloadsBeforeRefusal = sessionLoads
  await approving.click(lineButton(13, 'reject')); await confirmInDialog(approving, 'Reject')
  assert.ok(approving.findAll(node => node.getAttribute('data-approval-line-error') === '13')[0]?.textContent.includes('This line was already applied'), 'a refusal says why, on the line')
  assert.equal(sessionLoads, reloadsBeforeRefusal + 1, 'and the count is read once to show the line as it is')
  sessionApproval = pendingApproval; await approving.click(approving.button('Leave session')); await openSession(approving)

  // C2 review (findings 2, 3 and 10) through the page, over the Worker's own states: the answer to accepting one line is what the Worker sent (the claim stays, planned_lines is empty, line 1 is
  // applied), the other lines keep their buttons (mutant M8b: a page that calls them "Being applied"), the accepted line's stock is the figure it wrote on the panel and on the session's items
  // without a second read, and accepting asks first.
  {
    const pendingState = workerState('pending'), acceptedState = workerState('accepted_one')
    // Its counter could not see stock, so no line says why; here each does, and what an unexplained line asks is in inventoryCheckApprovalCause.test.ts.
    memberOverride = pendingState.items.map(item => ({ ...item, reason: 'Broken: Box torn', stock_reason: 'Broken', note: 'Box torn' })); sessionApproval = pendingState.approval
    productOverride = [{ ...product, id: 1, name: 'Serum', quantity: 9 }, { ...product, id: 2, name: 'Toner', quantity: 5 }, { ...product, id: 3, name: 'Cream', quantity: 7, damaged_quantity: 2 }]
    await approving.click(approving.button('Leave session')); await openSession(approving)
    const rowText = (id: number) => (approving.findAll(node => node.getAttribute('data-inventory-check-row') === String(id))[0]?.textContent ?? '<no row ' + id + '>').replace(/\s+/g, ' ')
    assert.match(rowText(1), /Now 9/, 'before: the session row of line 1 reads 9'); assert.match(rowText(3), /Now 7/, 'before: the row of line 3 counts its 2 damaged units in the 7')
    const lineNames = (id: number) => approving.findAll(node => node.getAttribute('data-approval-line-action') !== null && approving.find(candidate => candidate.getAttribute('data-approval-line') === String(id), 'line ' + id).contains(node)).map(node => node.getAttribute('data-approval-line-action'))
    const lineText = (id: number) => (approving.find(node => node.getAttribute('data-approval-line') === String(id), 'line ' + id).textContent ?? '').replace(/\s+/g, ' ')
    assert.match(lineText(1), /Now 9/, 'before: the stock of line 1 is 9')
    const beforeAccept = decisions.length, loadsAtAccept = sessionLoads
    decideScript = [{ approval: acceptedState.approval, ...acceptedState.answer! }]
    await approving.click(lineButton(1, 'accept'))
    assert.ok(approving.text().includes('Approve this line?'), 'accepting moves stock, so the shared review comes first')
    assert.equal(decisions.length, beforeAccept, 'and nothing is sent before the answer')
    await approving.click(approving.button('Cancel', approving.find(node => node.tagName === 'DL', 'review').parentNode!.parentNode!)); assert.equal(decisions.length, beforeAccept, 'Cancel sends nothing')
    await approving.click(lineButton(1, 'accept')); await confirmInDialog(approving, 'Approve')
    assert.equal(decisions.length, beforeAccept + 1); assert.deepEqual(decisions.at(-1)!.input.productIds, [1])
    assert.equal(sessionLoads, loadsAtAccept, 'no read follows')
    assert.deepEqual([2, 3].map(lineNames), [['accept', 'modify', 'reject'], ['accept', 'modify', 'reject']], 'the Worker keeps the claim, and lines 2 and 3 can still be decided')
    assert.ok(!approving.text().includes('Being applied'), 'no line says it is being applied')
    assert.match(lineText(1), /Applied/); assert.match(lineText(1), /Now 7/, 'the accepted line shows the stock it wrote (7), not the stock from before (9)')
    assert.match(rowText(1), /Now 7/, 'and so does its row in the session list, a dated line: the branch total the answer wrote (7), not 9'); assert.match(rowText(2), /Now 5/, 'a line not accepted keeps its stock')
    // a line counted as one figure: accepting it puts its own stock on its row
    const plainAccepted: InventoryCheckApproval = { ...acceptedState.approval, applied: 2, applied_lines: { ...acceptedState.approval.applied_lines, 3: { before: 5, target: 2, after: 2, at: '2026-11-18T00:00:00.000Z' } } }
    decideScript = [{ approval: plainAccepted, applied: 1, remaining: 0, done: true }]
    await approving.click(lineButton(3, 'accept')); await confirmInDialog(approving, 'Approve')
    assert.match(rowText(3), /Now 4/, 'a line counted as one figure: its row shows the ordinary stock the answer wrote (2) plus the 2 damaged units the list sums (4), not 7'); assert.match(rowText(1), /Now 7/, 'the row accepted before keeps its figure'); assert.equal(sessionLoads, loadsAtAccept, 'no read')
    assert.equal(approving.findAll(node => node.getAttribute('data-approval-line-action') === 'accept' && node.getAttribute('disabled') !== null).length, 0, 'and its buttons are live')
    // line 2 can be rejected at once (the Worker's own test does exactly this under the claim)
    lineScript = [{ approval: { ...acceptedState.approval, line_decisions: { 2: { decision: 'reject', at: '2026-11-18T00:00:00.000Z', by_name: 'stock-user' } } }, applied: 0, remaining: 1, done: false, line: { productId: 2, action: 'reject' } }]
    await approving.click(lineButton(2, 'reject')); await confirmInDialog(approving, 'Reject')
    assert.equal(lineCalls.at(-1)!.input.productId, 2); assert.ok(lineChip(2).textContent.includes('Rejected'), 'rejected under the claim')
    assert.equal(sessionLoads, loadsAtAccept, 'still no read')
    // Approve all: every request of the flow puts the stock it wrote on the rows, before the closing read of the session answers.
    sessionApproval = pendingState.approval
    await approving.click(approving.button('Leave session')); await openSession(approving)
    assert.match(rowText(1), /Now 9/); assert.match(rowText(2), /Now 5/)
    const stepOne: InventoryCheckApproval = { ...acceptedState.approval, applying_request_id: undefined, applying: undefined }
    const stepTwo: InventoryCheckApproval = { ...plainAccepted, status: 'approved', applying: undefined, applying_request_id: undefined, planned_lines: undefined, applied: 3, applied_lines: { ...plainAccepted.applied_lines, 2: { before: 5, target: 3, after: 3, at: '2026-11-18T00:00:00.000Z' } } }
    decideScript = [{ approval: stepOne, applied: 1, remaining: 2, done: false }, { approval: stepTwo, applied: 2, remaining: 0, done: true }]
    delayedProducts = () => {}
    await approving.click(approvalAction('approve')); await confirmInDialog(approving, 'Approve')
    assert.match(rowText(1), /Now 7/, 'Approve all: the first request put line 1 on its row'); assert.match(rowText(2), /Now 3/, 'and the last one line 2'); assert.match(rowText(3), /Now 4/, 'and line 3 (2 written plus its 2 damaged units)')
    const release = delayedProducts as unknown as ((value: unknown) => void) | null; delayedProducts = null; release?.({ ...response({}), items: productOverride, total: 3 })
    // A page that missed an earlier accept: line 3 was accepted in another tab (stock 2), then a sale of 1 left 1 ordinary (3 with its 2 damaged units), then line 2 is accepted from this stale page. The answer
    // lists line 3 at the older figure, which no row may take: the session is read once and the rows equal that read.
    productOverride = [{ ...product, id: 1, name: 'Serum', quantity: 9 }, { ...product, id: 2, name: 'Toner', quantity: 5 }, { ...product, id: 3, name: 'Cream', quantity: 7, damaged_quantity: 2 }]
    sessionApproval = pendingState.approval
    await approving.click(approving.button('Leave session')); await openSession(approving)
    assert.match(rowText(3), /Now 7/); assert.match(rowText(2), /Now 5/)
    const line = (before: number, after: number) => ({ before, target: after, after, at: '2026-11-18T00:00:00.000Z' })
    const missed: InventoryCheckApproval = { ...acceptedState.approval, applied: 2, applied_lines: { 3: line(5, 2), 2: line(5, 3) } }
    const loadsBeforeStale = sessionLoads
    sessionApproval = missed
    productOverride = [{ ...product, id: 1, name: 'Serum', quantity: 9 }, { ...product, id: 2, name: 'Toner', quantity: 3 }, { ...product, id: 3, name: 'Cream', quantity: 3, damaged_quantity: 2 }]
    decideScript = [{ approval: missed, applied: 1, remaining: 0, done: true }]
    await approving.click(lineButton(2, 'accept')); await confirmInDialog(approving, 'Approve')
    assert.equal(sessionLoads, loadsBeforeStale + 1, 'the session is read once after an answer that lists a line this request did not apply')
    assert.match(rowText(3), /Now 3/, 'row 3 equals the fresh read (1 ordinary + 2 damaged), not the older figure of the other tab (2 + 2)'); assert.match(rowText(2), /Now 3/, 'and row 2 the fresh read')
    // The same page accepts line 1, counted on two received dates: the Paid answer says applied 2 (two stock writes) and lists line 1 with line 3's older figure. Two products, two writes: the count alone cannot
    // tell, but line 3 is not the line that was accepted.
    productOverride = [{ ...product, id: 1, name: 'Serum', quantity: 9 }, { ...product, id: 2, name: 'Toner', quantity: 5 }, { ...product, id: 3, name: 'Cream', quantity: 7, damaged_quantity: 2 }]
    sessionApproval = pendingState.approval
    await approving.click(approving.button('Leave session')); await openSession(approving)
    assert.match(rowText(3), /Now 7/); assert.match(rowText(1), /Now 9/)
    const datedAnswer: InventoryCheckApproval = { ...acceptedState.approval, applied: 2, applied_lines: { 3: line(5, 2), 1: line(9, 5) } }
    const loadsBeforeDated = sessionLoads
    sessionApproval = datedAnswer
    productOverride = [{ ...product, id: 1, name: 'Serum', quantity: 5 }, { ...product, id: 2, name: 'Toner', quantity: 5 }, { ...product, id: 3, name: 'Cream', quantity: 3, damaged_quantity: 2 }]
    decideScript = [{ approval: datedAnswer, applied: 2, remaining: 0, done: true }]
    await approving.click(lineButton(1, 'accept')); await confirmInDialog(approving, 'Approve')
    assert.equal(sessionLoads, loadsBeforeDated + 1, 'a two-date line: two writes and two new products, one of them another tab\'s, still read the session once')
    assert.match(rowText(3), /Now 3/, 'row 3 equals the fresh read (1 ordinary + 2 damaged), not the older 2 + 2'); assert.match(rowText(1), /Now 5/, 'and row 1 the fresh read')
    productOverride = null; memberOverride = submittedItems; sessionApproval = pendingApproval
    await approving.click(approving.button('Leave session')); await openSession(approving)
  }

  // Reject
  sessionApproval = pendingApproval; await approving.click(approving.button('Leave session')); await openSession(approving)
  const rejectBefore = decisions.length
  decideScript = [{ ...answerOf(0, 0), approval: { ...pendingApproval, status: 'rejected', decided_at: '2026-10-19T03:00:00Z', decided_by_name: 'boss' } }]
  await approving.click(approvalAction('reject'))
  assert.ok(approving.text().includes('Reject these counts?'))
  await confirmInDialog(approving, 'Reject')
  assert.equal(decisions[rejectBefore].input.decision, 'reject'); assert.equal(decisions.length, rejectBefore + 1)
  assert.equal(panelOf().getAttribute('data-inventory-check-approval'), 'rejected')
  assert.deepEqual(notices.at(-1), ['Counts rejected. Stock unchanged.', 'success'])
  await approving.unmount()

  // Someone without the right (or without the server's go-ahead) sees the decision and its figures, and no way to make it
  for (const [label, approval, caps] of [['no extra', { ...pendingApproval, can_approve: false }, { fixStock: true, approveCounts: false }], ['no capability', pendingApproval, { fixStock: true }],
    ['the approval says no even though the list capability says yes', { ...pendingApproval, can_approve: false }, { fixStock: true, approveCounts: true }]] as const) {
    sessionApproval = approval; capabilities = caps
    window.history.replaceState(null, '', '/inventory#hub:inventory:products')
    const watcher = await mount()
    await openSession(watcher)
    assert.equal(watcher.find(node => node.getAttribute('data-inventory-check-approval') !== null, 'panel').getAttribute('data-inventory-check-approval'), 'pending', label)
    // The Worker asks only for the right to approve to reject a whole count (and a line), so a viewer who holds it but not the stock-adjusting capability keeps Reject and loses Approve.
    assert.deepEqual(watcher.findAll(node => node.getAttribute('data-approval-action') !== null).map(node => node.getAttribute('data-approval-action')), label === 'no capability' ? ['reject'] : [], label + ': no Approve' + (label === 'no capability' ? '; Reject stays' : ' or Reject'))
    await watcher.unmount()
  }
  // A viewer the server tells nothing about (no stock field) sees no panel at all
  sessionApproval = null; capabilities = null
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  const unaware = await mount()
  await openSession(unaware)
  assert.equal(unaware.findAll(node => node.getAttribute('data-inventory-check-approval') !== null).length, 0, 'no approval in the answer, no panel')
  await unaware.unmount()
  // R2: an old open session that was closed is stored waiting and has no submission scope; its approver still gets the Approve button
  selected = { ...savedSession, status: 'closed', scope: {}, review: { state: 'waiting', can_approve: true } } as typeof selected
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  const oldOpen = await mount()
  await openSession(oldOpen)
  const bar = oldOpen.find(node => node.getAttribute('data-count-approval') === 'waiting', 'approval bar of a closed old open count')
  assert.ok(bar.textContent.includes('Approve'), 'R2: a waiting count with no submission scope shows Approve to the person who may approve it')
  await oldOpen.unmount()
  selected = { ...selected, review: { state: 'waiting', can_approve: false } } as typeof selected
  window.history.replaceState(null, '', '/inventory#hub:inventory:products')
  const noRight = await mount()
  await openSession(noRight)
  const noButton = noRight.find(node => node.getAttribute('data-count-approval') === 'waiting', 'bar without button')
  assert.equal(noButton.querySelectorAll('button').length, 0, 'and no button for a person who may not approve it')
  await noRight.unmount()
  selected = savedSession; memberOverride = null
  app.user = { ...app.user, id: 7, role_code: 'employee', permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS } }

  oldServer = true
  const older = await mount()
  assert.ok(older.text().includes('Test variant'), 'an answer without the check-status contract still lists its products')
  await older.click(older.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'filters', 'Filters trigger'))
  assert.equal(older.findAll(node => node.getAttribute('data-filter-menu-section') === 'checkState').length, 0, 'it offers no check-status filter the server would not understand')
  assert.equal(older.findAll(node => node.tagName === 'BUTTON' && node.textContent.trim() === 'Stats').length, 0, 'no summary strip')
  assert.equal(older.findAll(node => node.getAttribute('data-check-status-text') !== null).length, 0, 'and no status chips')
  await older.unmount()
  oldServer = false
  app.user = { ...app.user, id: 7, permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS } }
  selected = { ...selected, progress: { total: 2, done: 0, issue: 1, unstarted: 1 } }
  memberOverride = [
    { ...observation, product_id: 901, state: 'issue', reason: 'Saved original issue', counted_quantity: 37, baseline_quantity: 19283, current_quantity: null, current_product_available: false, current_product_name: null, product_snapshot: { id: 901, name: 'Removed original', cost_price_usd: 913.27, selling_price_usd: 777.13 } as unknown as InventoryCheckProduct },
    { ...observation, product_id: 902, state: 'unstarted', counted_quantity: null, baseline_quantity: 19284, current_quantity: 8, current_product_available: true, current_product_name: 'Current renamed name', product_snapshot: { id: 902, name: 'Starting original name' } },
  ]
  productOverride = [{ id: 902, name: 'Current renamed name', quantity: 8 }]
  const members = await mount()
  await openSession(members)
  assert.ok(members.text().includes('Removed original') && members.text().includes('Saved original issue'), 'removed originals remain visible from their authorized frozen session snapshots')
  assert.ok(members.text().includes('Unavailable') && members.text().includes('Renamed') && !members.text().includes('Unavailable session products'), 'unavailable and renamed originals are small row badges, not prose blocks')
  assert.ok(members.text().includes('Current renamed name') && !members.text().includes('Starting original name'), 'a renamed row shows its current name; the starting name waits behind its hint')
  await members.click(members.button('Starting name: Starting original name'))
  assert.ok(members.text().includes('Starting original name') && members.text().includes('Current renamed name'), 'renamed originals show starting and current identity under the original product ID')
  assert.equal(members.findAll(node => Boolean(node.getAttribute('data-check-action') && node.getAttribute('aria-label')?.includes('Removed original'))).length, 0, 'unavailable originals are read-only')
  assert.ok(members.findAll(node => Boolean(node.getAttribute('data-check-action') && node.getAttribute('aria-label')?.includes('Current renamed name'))).length > 0, 'a current renamed member remains independently checkable')
  assert.ok(!members.text().includes('913.27') && !members.text().includes('777.13'), 'unavailable snapshots never imply current prices or expose frozen commercial fields')
  await reopenSession(members)
  assert.equal(members.findAll(node => node.getAttribute('data-inventory-check-row') === '901').length, 1, 'repeated reads preserve one frozen original without duplication')
  productOverride = []
  await reopenSession(members)
  assert.equal(members.findAll(node => node.getAttribute('data-inventory-check-row') === '901').length, 1)
  assert.equal(members.findAll(node => node.getAttribute('data-inventory-check-row') === '902').length, 0, 'a member absent only from a filtered or paged response is not mislabeled unavailable')
  assert.ok(!members.text().includes('No matching products.'), 'empty live results do not conceal the frozen unavailable member behind a generic empty state')
  memberOverride = memberOverride.map(item => ({ ...item, current_product_available: false, current_product_name: null }))
  await reopenSession(members)
  assert.equal(members.findAll(node => node.getAttribute('data-inventory-check-row') !== null).length, 2, 'all removed originals remain visible with zero current products')
  assert.equal(members.findAll(node => node.getAttribute('data-check-action') !== null).length, 0)
  app.user = { ...app.user, id: 8, permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS, inventory_check_show_stock: false, inventory_check_show_price: false, inventory_check_show_cost: false } }
  await members.render({})
  await openSession(members)
  assert.ok(members.text().includes('Removed original'))
  assert.ok(!members.text().includes('19283') && !members.text().includes('19284') && !members.text().includes('37'), 'hidden system quantities and another creator count stay absent in the frozen fallback')
  assert.equal(members.findAll(node => node.getAttribute('data-check-action') !== null).length, 0)
  await members.unmount()
  productOverride = null
  memberOverride = null
  app.user = { ...app.user, id: 7, permissions: { inventory: true, inventory_checks: true, ...COUNT_FIELDS } }
  selected = { ...selected, started_at: '2026-10-19 18:05:00', progress: undefined, branch_name: null, creator_name: undefined }
  for (const language of ['en', 'km']) {
    const pack = JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
    app.language = language
    app.t = (key: string) => pack[key] || key
    window.history.replaceState(null, '', '/inventory#hub:inventory:products')
    const dates = await mount()
    await dates.click(dates.button(pack.inventory_check_sessions))
    assert.ok(dates.find(node => node.getAttribute('data-inventory-check-session') === 'check-1', 'session row').textContent.includes('20/10/2026 01:05'), `${language}: the session row shows its start with the same business date/time formatter`)
    await clickSessionRow(dates)
    for (const raw of ['2026-10-19 18:05:00', 0, 'not-a-date']) {
      historyTimestamp = raw
      await dates.click(dates.button(pack.history))
      const historyRow = dates.find(node => node.getAttribute('data-inventory-check-history') === '1', 'history event')
      const expected = raw === '2026-10-19 18:05:00' ? '20/10/2026 01:05' : fmtDateTime24(raw)
      assert.ok(historyRow.textContent.startsWith(`${expected} · `), `${language}: history uses the actual formatter including zero/invalid fallback`)
      assert.ok(historyRow.textContent.includes(`${pack.inventory_check_unstarted} → ${pack.inventory_check_issue}`) && !dates.text().includes('inventory_check_history_'), `${language}: history states are translated`)
      assert.ok(historyRow.textContent.includes('History reason'))
      assert.ok(!dates.text().includes('913.27'), `${language}: date formatting does not expose cost`)
      await dates.click(dates.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === pack.close, 'history close'))
    }
    await dates.unmount()
  }
  const retired = ['startDate', 'endDate', 'startTime', 'endTime', 'customerRanking', 'state', 'reason']
  assert.deepEqual(productRequests.flatMap(request => retired.filter(key => request[key] !== undefined)), [], 'no request in the whole run carried a sales date range, a ranking opt-in or the old state and reason keys')
  console.log('inventoryChecksPage mounted journeys passed')
} finally { restoreUuid(); await harness.close() }
