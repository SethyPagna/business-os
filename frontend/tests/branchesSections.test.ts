// Transfer records are a section of the Branches overview. Mounted: the addresses saved before the change, the switch, the
// tool row, the old-merge line, the rights and the several-branch filters.
// Run: node tests/branchesSections.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after, afterEach } from 'node:test'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { APP_NAVIGATION_EVENT } from '../src/app/pathRouting.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>

type Sent = Record<string, unknown>
const operator = { id: 3, name: 'Dara', username: 'dara', role: 'admin' }
const harness = await createHarness({
  localStorage: { businessos_user: JSON.stringify(operator), businessos_read_session: 'read-session-of-dara' },
  observe: ['utils/minimizedWork.ts', 'utils/csv.ts'],
})
const draft = await import('../src/utils/minimizedWork.ts')
const location = window.location as unknown as { pathname: string; hash: string }
const shown: MountedSurface[] = []

// The memory window keeps no history and calls no listener: here it does both, as the app's own navigation and Back do.
const listeners = new Map<string, Set<(event: Event) => void>>()
const entries: string[] = []
const goTo = (address: string) => { const url = new URL(address, 'https://admin.example.test'); Object.assign(location, { pathname: url.pathname, hash: url.hash }) }
Object.assign(window, {
  addEventListener: (type: string, listener: (event: Event) => void) => { listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)) },
  removeEventListener: (type: string, listener: (event: Event) => void) => { listeners.get(type)?.delete(listener) },
  dispatchEvent: (event: Event) => { for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event); return true },
})
Object.assign(window.history, {
  pushState: (_state: unknown, _title: string, address: string) => { entries.push(`${location.pathname}${location.hash}`); goTo(address) },
  replaceState: (_state: unknown, _title: string, address: string) => goTo(address),
})
const announce = (anchor: string | null) => window.dispatchEvent(new CustomEvent(APP_NAVIGATION_EVENT, { detail: { page: 'branches', path: '/branches', anchor } }))
const navigate = (anchor: string) => { window.history.pushState(null, '', `/branches#${anchor}`); announce(anchor) }
const back = () => { goTo(entries.pop()!); announce(window.location.hash.slice(1) || null) }

afterEach(async () => {
  for (const surface of shown.splice(0)) await surface.unmount()
  entries.length = 0
  location.pathname = '/branches'
  location.hash = ''
  window.sessionStorage.clear()
  window.localStorage.removeItem('bos:hub:branches:active')
  window.localStorage.removeItem(draft.transferDraftKey('branch_transfer'))
})
after(() => harness.close())

const branch = (id: number, name: string, role: string) => ({ id, name, canonical_key: role, role, is_active: 1, is_default: id === 1 ? 1 : 0, successor_branch_id: null })
const store = branch(1, 'Shop', 'shop')
const warehouse = branch(2, 'Warehouse', 'warehouse')
const moved = { id: 91, created_at: '2026-10-12 02:00:00', product_id: 41, product_name: 'Jasmine tea', from_name: 'Shop', to_name: 'Warehouse', quantity: 4, note: 'restock', user_name: 'Dara' }

interface PageOptions {
  can?: (section: string, action: string) => boolean
  branches?: unknown[]
  restore?: Sent | null
  records?: (params: Sent) => Sent
}

async function openHub({ can = () => true, branches = [store, warehouse], restore = null, records }: PageOptions = {}) {
  const asked: Sent[] = []
  const saved: Array<{ name: string; rows: unknown[] }> = []
  const went: unknown[][] = []
  const app = {
    page: 'branches', language: 'en', t: (key: string) => en[key] ?? key, user: operator, settings: {},
    notify: () => {}, hasPermission: () => true, can, canAccessPage: () => true, getPermissionTier: () => 'full', getPermissions: () => ({}),
    navigateTo: (...args: unknown[]) => { went.push(args); if (args[0] === 'branches') navigate(String(args[1])) }, fmtUSD: (value: unknown) => `$${Number(value || 0).toFixed(2)}`, fmtKHR: (value: unknown) => `${Number(value || 0)}៛`,
    usdSymbol: '$', khrSymbol: '៛', exchangeRate: 4100,
  }
  const surface = await harness.mount({
    component: 'components/branches/BranchesHubPage.tsx',
    app,
    doubles: {
      'api/branchTransport.ts': {
        getBranches: async () => structuredClone(branches),
        getTransfers: async (params: Sent) => { asked.push(params); return records ? records(params) : { items: [structuredClone(moved)], total: 1, totalPages: 1 } },
        getBranchStock: async () => [{ id: 41, name: 'Jasmine tea', branch_quantity: 10 }, { id: 42, name: 'Face serum', branch_quantity: 12 }],
        getBranchSummary: async () => ({ branch_count: 2 }),
      },
      'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: [] }), getTrackedBatchProductIds: async () => ({ productIds: [] }) },
      'api/actionHistoryTransport.ts': { getActionHistory: async () => ({ items: [] }), getActionHistoryUsers: async () => [] },
      'utils/minimizedWork.ts': { peekPendingRestore: (kind: string) => (kind === 'branch_transfer' ? restore : null) },
      'utils/csv.ts': { downloadCSV: (name: string, rows: unknown[]) => { saved.push({ name, rows }) } },
    } as never,
  })
  shown.push(surface)
  await surface.waitFor(() => surface.findAll((node) => node.hasAttribute('data-branch-view')).length === 2, 'the Branches and Transfer records switch')
  return { surface, asked, saved, went }
}

const panel = (surface: MountedSurface): MemoryNode => surface.find((node) => Boolean(propsOf(node)['data-export-panel']), 'the open export step')
/** Opens the export of the shown section and walks to the check step, where the rows are read. */
async function openExport(surface: MountedSurface, label: string) {
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === label, label))
  await surface.click(surface.button(/^File/))
  await surface.click(surface.button(/^CSV/, panel(surface)))
  await surface.click(surface.button(/^Check/))
}
// The page's own export button reads "Export" to a screen reader too, so the window's button is the one without the page's label.
const saveFile = async (surface: MountedSurface) => surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent === 'Export' && !node.getAttribute('aria-label'), 'the Export of the window'))

const view = (surface: MountedSurface, id: 'branches' | 'transfers'): MemoryNode => surface.find((node) => node.getAttribute('data-branch-view') === id, `the ${id} choice`)
const recordsOpen = (surface: MountedSurface): boolean => view(surface, 'transfers').getAttribute('aria-pressed') === 'true'
const actionButtons = (surface: MountedSurface, label: string): number => surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === label).length
const showsRecords = async (surface: MountedSurface) => surface.waitFor(() => surface.text().includes('TRF-91'), 'the transfer records')
/** Opens Filters and one filter of it. A row shows its value, its name stands beside it, so it is found by id. */
async function openFilter(surface: MountedSurface, id: string) {
  await surface.click(surface.button(en.filters))
  const row = surface.find((node) => node.getAttribute('data-filter-value') === id, `the ${id} filter`)
  if (row.getAttribute('aria-expanded') !== 'true') await surface.click(row)
}

// ---- addresses saved before the change ----
test('the old Transfer address opens the overview with Transfer records open', async () => {
  location.hash = '#hub:branches:transfers'
  const { surface } = await openHub()
  assert.equal(recordsOpen(surface), true)
  await showsRecords(surface)
})

test('a stored old section opens Transfer records; an address that names a section wins over it', async () => {
  window.localStorage.setItem('bos:hub:branches:active', 'transfers')
  const first = await openHub()
  assert.equal(recordsOpen(first.surface), true)
  await first.surface.unmount()
  window.localStorage.setItem('bos:hub:branches:active', 'transfers')
  location.hash = '#hub:branches:overview'
  const second = await openHub()
  assert.equal(recordsOpen(second.surface), false)
})

test('an unfinished transfer saved with the old address still opens with every line', async () => {
  const key = draft.transferDraftKey('branch_transfer')
  const form = { fromBranch: '1', toBranch: '2', reason: 'restock', search: '', selectedQuantities: { 41: '2.5', 42: '7' }, showAllProducts: false, showSelectedOnly: true }
  assert.equal(draft.writeTransferDraft('branch_transfer', operator.id, key, form), true)
  location.hash = '#hub:branches:transfers'
  const restore = { key, kind: 'branch_transfer', draftKey: key, label: 'Stock Transfer', pageId: 'branches', anchor: 'hub:branches:transfers', payload: { actorId: String(operator.id) }, minimizedAt: 1 }
  const { surface } = await openHub({ restore })
  const quantities = (): string[] => surface.findAll((node) => node.tagName === 'INPUT').map((node) => String((node as unknown as { value?: unknown }).value ?? '')).filter((value) => value === '2.5' || value === '7')
  await surface.waitFor(() => quantities().length === 2, 'both saved lines')
  assert.deepEqual(quantities().sort(), ['2.5', '7'])
  assert.ok(surface.text().includes('Jasmine tea') && surface.text().includes('Face serum'), 'both products are named')
})

// ---- the switch and the tool row ----
test('records are read only when their section is opened', async () => {
  const { surface, asked } = await openHub()
  assert.equal(recordsOpen(surface), false)
  assert.equal(asked.length, 0)
  await surface.click(view(surface, 'transfers'))
  await showsRecords(surface)
  assert.equal(asked.length, 1)
})

const toolRow = (surface: MountedSurface): string[] => surface.find((node) => node.hasAttribute('data-branch-tools'), 'the tool row')
  .querySelectorAll('[data-branch-tool]').map((part) => String(part.getAttribute('data-branch-tool')))

test('both sections keep Filters, Transfer, then History at the end; the merge icon is gone', async () => {
  const { surface } = await openHub()
  assert.deepEqual(toolRow(surface), ['filters', 'transfer', 'history'])
  await surface.click(view(surface, 'transfers'))
  assert.deepEqual(toolRow(surface), ['filters', 'transfer', 'history'])
  assert.equal(actionButtons(surface, en.transfers_show_consolidation), 0)
})

test('with one branch the records keep Filters for the old moves; the branch list has nothing to filter', async () => {
  const { surface } = await openHub({ branches: [store] })
  assert.deepEqual(toolRow(surface), ['transfer', 'history'])
  await surface.click(view(surface, 'transfers'))
  assert.deepEqual(toolRow(surface), ['filters', 'transfer', 'history'])
})

test('old branch-merge moves are a line in Filters, off at first', async () => {
  const { surface, asked } = await openHub()
  await surface.click(view(surface, 'transfers'))
  await showsRecords(surface)
  assert.equal('includeCutover' in asked[0], false)
  await openFilter(surface, 'merge_moves')
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent === en.show_branch_merge_moves, 'the merge-moves choice'))
  await surface.waitFor(() => asked.at(-1)?.includeCutover === '1', 'the read with old moves')
  const filters = surface.find((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label')?.startsWith(en.filters) === true, 'Filters')
  assert.match(filters.textContent, /1/, 'Filters shows that one is on')
})

test('From and To take several branches: plain for one, a list for several', async () => {
  const { surface, asked } = await openHub()
  await surface.click(view(surface, 'transfers'))
  await showsRecords(surface)
  await openFilter(surface, 'from')
  await surface.click(surface.find((node) => node.getAttribute('data-filter-choice') === '1', 'Shop'))
  await surface.waitFor(() => asked.at(-1)?.fromBranchId === '1', 'one branch as a plain value')
  await surface.click(surface.find((node) => node.getAttribute('data-filter-choice') === '2', 'Warehouse'))
  await surface.waitFor(() => asked.at(-1)?.fromBranchId === '["1","2"]', 'two branches as a list')
})

test('a person who may look but not transfer sees the records and no Transfer button', async () => {
  const { surface } = await openHub({ can: (section, action) => !(section === 'branches' && action === 'transfer') })
  await surface.click(view(surface, 'transfers'))
  await showsRecords(surface)
  assert.deepEqual(toolRow(surface), ['filters', 'history'])
})

// ---- export ----
const many = (count: number, total: number) => (params: Sent) => {
  const size = Number(params.pageSize)
  const from = (Number(params.page) - 1) * size
  return { items: Array.from({ length: Math.max(0, Math.min(size, count - from)) }, (_, index) => ({ ...moved, id: from + index + 1 })), total, totalPages: Math.ceil(total / size) }
}

test('the records export reads every page of the count the server gives', async () => {
  const { surface, saved } = await openHub({ records: many(250, 250) })
  await surface.click(view(surface, 'transfers'))
  await openExport(surface, en.export_transfer_history)
  assert.match(panel(surface).textContent, /^250 records/)
  await saveFile(surface)
  assert.equal(saved[0].rows.length, 250)
  assert.match(saved[0].name, /^branch-transfers/)
})

test('fewer records than the server counted make no file', async () => {
  const { surface, saved } = await openHub({ records: many(3, 5) })
  await surface.click(view(surface, 'transfers'))
  await openExport(surface, en.export_transfer_history)
  assert.ok(panel(surface).textContent.includes(en.export_cut.replace('{loaded}', '3').replace('{total}', '5')), panel(surface).textContent)
  assert.equal(saved.length, 0)
})

test('the branch list exports the stock of every branch', async () => {
  const { surface, saved, asked } = await openHub()
  await openExport(surface, en.export_branch_stock)
  await saveFile(surface)
  assert.equal(saved[0].rows.length, 4)
  assert.match(saved[0].name, /^branch-stock/)
  assert.equal(asked.length, 0, 'the records are not read for it')
})

// ---- windows and links ----
const openRecord = async (surface: MountedSurface) => {
  await surface.click(view(surface, 'transfers'))
  await showsRecords(surface)
  await surface.click(surface.find((node) => node.tagName === 'TR' && node.textContent.includes('TRF-91'), 'the record row'))
}
const dialogs = (surface: MountedSurface): MemoryNode[] => surface.findAll((node) => node.getAttribute('role') === 'dialog')
const productLinks = (scope: MountedSurface): MemoryNode[] => scope.findAll((node) => node.tagName === 'A' && node.textContent === 'Jasmine tea')

test('a record window has one X and no Close, and its product opens in Products', async () => {
  const { surface, went } = await openHub()
  await openRecord(surface)
  const [dialog] = dialogs(surface)
  assert.equal(dialog.querySelectorAll('button').filter((button) => button.textContent === en.close).length, 0)
  const link = dialog.querySelectorAll('a').find((node) => node.textContent === 'Jasmine tea')
  assert.ok(link !== undefined, 'the product is a link')
  await surface.call(link!, 'onClick', [{ button: 0, defaultPrevented: false, preventDefault() {}, stopPropagation() {} }])
  assert.deepEqual(went.at(-1), ['products', 'hub:products:products'])
  assert.equal(dialogs(surface).length, 0, 'the window closes before the page changes')
})

test('without the right to see Products the name is plain text', async () => {
  const { surface } = await openHub({ can: (section) => section !== 'products' })
  await surface.click(view(surface, 'transfers'))
  await showsRecords(surface)
  assert.equal(productLinks(surface).length, 0)
  assert.ok(surface.text().includes('Jasmine tea'))
})

test('Escape answers no to the transfer question and leaves the transfer open', async () => {
  const listeners: Array<(event: unknown) => void> = []
  const memory = document as unknown as { addEventListener: (type: string, listener: (event: unknown) => void) => void; removeEventListener: (type: string, listener: (event: unknown) => void) => void }
  const { addEventListener, removeEventListener } = memory
  memory.addEventListener = (type, listener) => { if (type === 'keydown') listeners.push(listener) }
  memory.removeEventListener = (type, listener) => { const at = listeners.indexOf(listener); if (type === 'keydown' && at >= 0) listeners.splice(at, 1) }
  try {
    const key = draft.transferDraftKey('branch_transfer')
    draft.writeTransferDraft('branch_transfer', operator.id, key, { fromBranch: '1', toBranch: '2', reason: 'restock', search: '', selectedQuantities: { 41: '2' }, showAllProducts: false, showSelectedOnly: true })
    const restore = { key, kind: 'branch_transfer', draftKey: key, label: 'Stock Transfer', pageId: 'branches', anchor: 'hub:branches:overview', payload: { actorId: String(operator.id) }, minimizedAt: 1 }
    const { surface } = await openHub({ restore })
    await surface.waitFor(() => surface.text().includes('Jasmine tea'), 'the saved line')
    const send = () => surface.find((node) => node.tagName === 'BUTTON' && node.textContent.startsWith(en.transfer_bulk_button), 'the transfer button of the window')
    await surface.click(send())
    const question = () => surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === en.cancel).length
    assert.equal(question(), 1, 'the question is asked')
    for (const listener of [...listeners]) listener({ key: 'Escape', defaultPrevented: false, preventDefault() {}, stopPropagation() {} })
    await surface.settle()
    assert.equal(question(), 0, 'the question is gone')
    assert.ok(send() !== undefined, 'the transfer window is still open')
  } finally {
    Object.assign(memory, { addEventListener, removeEventListener })
  }
})

// ---- the address carries the view ----
test('the switch writes the address, a reload keeps the records, and Back returns to the list', async () => {
  const first = await openHub()
  assert.equal(location.hash, '#hub:branches:overview')
  await first.surface.click(view(first.surface, 'transfers'))
  assert.equal(location.hash, '#hub:branches:transfers')
  await showsRecords(first.surface)
  await first.surface.unmount()
  const reloaded = await openHub()
  assert.equal(recordsOpen(reloaded.surface), true)
  assert.equal(location.hash, '#hub:branches:transfers', 'the address is left as it is')
  await reloaded.surface.click(view(reloaded.surface, 'branches'))
  assert.equal(recordsOpen(reloaded.surface), false)
  back()
  await reloaded.surface.settle()
  assert.equal(recordsOpen(reloaded.surface), true)
  back()
  await reloaded.surface.settle()
  assert.equal(recordsOpen(reloaded.surface), false, 'Back from the records is the list')
})

test('Overview from the menu closes the records; the Branches entry of the menu keeps the view', async () => {
  location.hash = '#hub:branches:transfers'
  const { surface } = await openHub()
  announce(null)
  await surface.settle()
  assert.equal(recordsOpen(surface), true)
  location.hash = ''
  announce(null)
  await surface.settle()
  assert.equal(location.hash, '#hub:branches:transfers')
  navigate('hub:branches:overview')
  await surface.settle()
  assert.equal(recordsOpen(surface), false)
  assert.equal(location.hash, '#hub:branches:overview')
})

// ---- a request that fails, and what the list leaves out ----
const retryButtons = (surface: MountedSurface): MemoryNode[] => surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === en.retry)

test('records that did not arrive say so with Retry, never No data', async () => {
  let fail = true
  const { surface } = await openHub({ records: () => { if (fail) throw new Error('The server did not answer'); return { items: [structuredClone(moved)], total: 1 } } })
  await surface.click(view(surface, 'transfers'))
  await surface.waitFor(() => surface.text().includes('The server did not answer'), 'the error')
  assert.equal(surface.text().includes(en.no_data), false)
  assert.equal(retryButtons(surface).length, 1)
  fail = false
  await surface.click(retryButtons(surface)[0])
  await showsRecords(surface)
  assert.equal(retryButtons(surface).length, 0)
})

test('a failed read under a new filter takes the old rows away', async () => {
  let fail = false
  const { surface } = await openHub({ records: () => { if (fail) throw new Error('The server did not answer'); return { items: [structuredClone(moved)], total: 1 } } })
  await surface.click(view(surface, 'transfers'))
  await showsRecords(surface)
  fail = true
  await openFilter(surface, 'merge_moves')
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent === en.show_branch_merge_moves, 'the merge-moves choice'))
  await surface.waitFor(() => surface.text().includes('The server did not answer'), 'the error')
  assert.equal(surface.text().includes('TRF-91'), false)
  assert.equal(retryButtons(surface).length, 1)
})

const LEFT_OUT = 'Without the old branch-merge moves'

test('an empty list and the export say that the old merge moves are left out, until they are shown', async () => {
  const { surface } = await openHub({ records: () => ({ items: [], total: 0 }) })
  await surface.click(view(surface, 'transfers'))
  await surface.waitFor(() => surface.text().includes(en.no_data), 'the empty list')
  assert.equal(surface.text().includes(LEFT_OUT), true)
  await openExport(surface, en.export_transfer_history)
  assert.equal(panel(surface).textContent.includes(LEFT_OUT), true)
})

test('with the old merge moves shown nothing says they are left out', async () => {
  const { surface } = await openHub({ records: () => ({ items: [], total: 0 }) })
  await surface.click(view(surface, 'transfers'))
  await openFilter(surface, 'merge_moves')
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent === en.show_branch_merge_moves, 'the merge-moves choice'))
  await surface.waitFor(() => surface.text().includes(en.no_data), 'the empty list')
  assert.equal(surface.text().includes(LEFT_OUT), false)
})

test('the export names its file by the chosen dates and its columns from the language pack', async () => {
  const { surface, saved } = await openHub()
  await surface.click(view(surface, 'transfers'))
  await showsRecords(surface)
  await openExport(surface, en.export_transfer_history)
  await saveFile(surface)
  await surface.waitFor(() => saved.length === 1, 'the file')
  // The page starts on today, so the chosen dates and the day of saving are told apart by the hours.
  assert.match(saved[0].name, /^branch-transfers-\d{4}-\d{2}-\d{2}_0000_to_\d{4}-\d{2}-\d{2}_2359\.csv$/)
  assert.deepEqual(Object.keys(saved[0].rows[0] as object), [en.date, en.product, en.from_branch, en.to_branch, en.quantity, en.note, en.user])
})

test('the branch form is closed by the window X, with no Cancel beside Save', async () => {
  const surface = await harness.mount({ component: 'components/branches/BranchForm.tsx', props: { branch: store, onSave: async () => true, onClose: () => {} }, app: { t: (key: string) => en[key] ?? key, user: operator, notify: () => {} }, doubles: {} })
  shown.push(surface)
  assert.equal(surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === en.cancel).length, 0)
  assert.ok(surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('type') === 'submit').length === 1)
})
