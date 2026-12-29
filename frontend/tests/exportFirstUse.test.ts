// Expenses and the three contact lists export through the window in steps: the file holds every row that was asked for, or none is saved,
// and its name says what is inside. Mounts the real pages over a made-up server.
//
// Run: node --max-old-space-size=1500 tests/exportFirstUse.test.ts
// Assert counts, texts or true / false only: a failed assert on a memory node prints the whole document.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after, afterEach } from 'node:test'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>

type Row = Record<string, unknown>
const OWNER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin', role_permissions: { all: true } }
const harness = await createHarness({
  localStorage: { businessos_user: JSON.stringify(OWNER), businessos_read_session: 'read-session-of-owner' },
  observe: ['api/http.ts', 'utils/csv.ts'],
})
const shown: MountedSurface[] = []
afterEach(async () => { for (const surface of shown.splice(0)) await surface.unmount(); window.localStorage.removeItem('customers:sort') })
after(() => harness.close())

const many = (count: number, more: (id: number) => Row) => Array.from({ length: count }, (_, index) => ({ id: index + 1, ...more(index + 1) }))
const person = (id: number) => ({
  name: `Person ${String(id).padStart(4, '0')}`, phone: `012${id}`, gender: id % 2 ? 'female' : 'male', created_at: '2026-12-20 18:30:00', updated_at: '2026-12-20 18:30:00',
  address: '', company: 'Co', area: 'North', membership_number: `M-${id}`,
})

interface Server {
  contacts: Row[]
  fees: Row[]
  requests: URL[]
  /** The contact export stops after this many rows while still counting all. */
  cut?: number
  /** An older Worker without the export route. */
  old?: boolean
}

function answer(server: Server, path: string) {
  const url = new URL(path, 'https://test.invalid')
  server.requests.push(url)
  const q = url.searchParams
  if (/^\/api\/(customers|suppliers|delivery-contacts)\/export$/.test(url.pathname)) {
    if (server.old) throw Object.assign(new Error('Not found'), { status: 404 })
    const after = Number(q.get('after') || 0)
    const limit = Number(q.get('limit') || 500)
    const rest = server.contacts.filter((row) => Number(row.id) > after).slice(0, server.cut === undefined ? undefined : Math.max(0, server.cut - after))
    const items = rest.slice(0, limit)
    return { items, next_after: rest.length > limit ? Number(items[items.length - 1].id) : null, total: q.has('after') ? null : server.contacts.length }
  }
  if (/^\/api\/(customers|suppliers|delivery-contacts)$/.test(url.pathname)) {
    const size = Number(q.get('pageSize') || 25)
    return { items: server.contacts.slice(0, size), total: server.contacts.length, page: 1, pageSize: size, availableYears: ['2026'] }
  }
  if (url.pathname === '/api/fees') {
    const offset = Number(q.get('offset') || 0)
    const limit = Number(q.get('limit') || 25)
    const rows = server.cut === undefined ? server.fees : server.fees.slice(0, server.cut)
    return { fees: rows.slice(offset, offset + limit), total: server.fees.length, limit, offset, summary: [] }
  }
  return {}
}

interface Options { language?: 'en' | 'km'; can?: (permission: string, action: string) => boolean }

async function open(component: string, exportName: string | undefined, server: Server, { language = 'en', can = () => true }: Options = {}) {
  const saved: Array<{ name: string; rows: Row[] }> = []
  const pack = language === 'km' ? km : en
  const t = (key: string) => pack[key] ?? key
  const app = {
    t, language, notify: () => {}, user: OWNER, authReady: true, page: component.includes('fees') ? 'sales' : 'contacts', settings: {}, can,
    hasPermission: () => true, getPermissionTier: () => 'full', fmtUSD: (v: unknown) => `$${Number(v || 0).toFixed(2)}`, fmtKHR: (v: unknown) => `${v}R`,
    khrToUsd: (v: unknown) => Number(v) / 4000, usdToKhr: (v: unknown) => Number(v) * 4000, displayCurrency: 'usd', usdSymbol: '$', khrSymbol: 'R',
    exchangeRate: 4100, canWriteToServer: true, navigateTo: () => {},
  }
  const surface = await harness.mount({
    component, exportName, props: component.includes('fees') ? {} : { t, notify: () => {}, active: true }, app,
    doubles: {
      'api/http.ts': { apiFetch: async (_method: string, path: string) => answer(server, path) },
      'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'Main', is_active: true }, { id: 2, name: 'Second', is_active: true }] },
      'api/actionHistoryTransport.ts': { getActionHistory: async () => ({ items: [] }), getActionHistoryUsers: async () => [] },
      'utils/csv.ts': { downloadCSV: (name: string, rows: Row[]) => { saved.push({ name, rows }) } },
    } as never,
  })
  shown.push(surface)
  await surface.settle()
  return { surface, saved, pack }
}

const buttons = (surface: MountedSurface, label: string) => surface.findAll((n) => n.tagName === 'BUTTON' && n.textContent.trim() === label)
const panels = (surface: MountedSurface) => surface.findAll((n) => Boolean(propsOf(n)['data-export-panel']))
const panel = (surface: MountedSurface): MemoryNode => surface.find((n) => Boolean(propsOf(n)['data-export-panel']), 'the open export step')
const stepButton = (surface: MountedSurface, step: string): MemoryNode => surface.find((n) => propsOf(n)['data-export-step'] === step, `the ${step} step`).querySelectorAll('button')[0]
const exported = (server: Server) => server.requests.filter((url) => url.pathname.endsWith('/export'))

async function openContactExport(surface: MountedSurface, pack: Record<string, string>) {
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.manage, 'Manage'))
  await surface.settle({ until: () => buttons(surface, pack.export).length > 0, waitingFor: 'the Export row' })
  await surface.click(buttons(surface, pack.export)[0])
  await surface.settle({ until: () => panels(surface).length > 0, waitingFor: 'the export window' })
}
async function checkAsCsv(surface: MountedSurface) {
  await surface.click(stepButton(surface, 'file'))
  await surface.click(surface.button(/^CSV/, panel(surface)))
  await surface.click(stepButton(surface, 'check'))
}
/** The button that saves: the window's last Export button. */
const saveButton = (surface: MountedSurface, pack: Record<string, string>) => surface.find((n) => n.tagName === 'BUTTON' && n.textContent === pack.export && !n.getAttribute('aria-label') && /btn-primary/.test(n.className), 'the Export of the window')
async function save(surface: MountedSurface, pack: Record<string, string>) {
  await surface.click(saveButton(surface, pack))
  await surface.waitFor(() => panels(surface).length === 0, 'the export window to close')
}

const TABS = [
  { tab: 'CustomersTab', path: '/api/customers/export', file: 'customers', name: 'name' },
  { tab: 'SuppliersTab', path: '/api/suppliers/export', file: 'suppliers', name: 'name' },
  { tab: 'DeliveryTab', path: '/api/delivery-contacts/export', file: 'delivery-contacts', name: 'name' },
]

for (const { tab, path, file } of TABS) {
  const component = `components/contacts/${tab}.tsx`

  test(`${tab}: 1,203 contacts on the server are 1,203 rows in the file, read in steps of 500`, async () => {
    const server: Server = { contacts: many(1203, person), fees: [], requests: [] }
    const { surface, saved, pack } = await open(component, tab, server)
    await openContactExport(surface, pack)
    await checkAsCsv(surface)
    await surface.waitFor(() => /1,203 records/.test(panel(surface).textContent), 'all rows read')
    await save(surface, pack)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].rows.length, 1203)
    assert.match(saved[0].name, new RegExp(`^${file}-\\d{4}-\\d{2}-\\d{2}\\.csv$`))
    assert.deepEqual(exported(server).map((url) => [url.pathname, url.searchParams.get('limit'), url.searchParams.get('after')]), [[path, '500', null], [path, '500', '500'], [path, '500', '1000']])
    assert.equal(new Set(saved[0].rows.map((row) => row[pack.name])).size, 1203)
  })

  test(`${tab}: column names and codes are in the page's language, times in shop time`, async () => {
    const server: Server = { contacts: many(2, person), fees: [], requests: [] }
    const { surface, saved, pack } = await open(component, tab, server, { language: 'km' })
    await openContactExport(surface, pack)
    await checkAsCsv(surface)
    await surface.waitFor(() => panel(surface).textContent.includes('2'), 'the rows')
    await save(surface, pack)
    const first = saved[0].rows[0]
    const keys = Object.keys(first)
    assert.equal(keys[0], km.name)
    assert.equal(keys.includes(km.gender), true)
    assert.equal(keys.includes(km.col_added), true)
    assert.equal(keys.some((key) => /^(Name|Gender|Notes|Created)$/.test(key)), false)
    assert.equal([km.male, km.female].includes(String(first[km.gender])), true)
    assert.equal(first[km.col_added], '21/12/2026 01:30')
  })

  test(`${tab}: a walk that ends early saves nothing and says so`, async () => {
    const server: Server = { contacts: many(1203, person), fees: [], requests: [], cut: 700 }
    const { surface, saved, pack } = await open(component, tab, server)
    await openContactExport(surface, pack)
    await checkAsCsv(surface)
    await surface.waitFor(() => /No file was saved/.test(panel(surface).textContent), 'the refusal')
    assert.match(panel(surface).textContent, /Only 700 of 1,203 records arrived/)
    assert.equal(propsOf(saveButton(surface, pack)).disabled, true)
    assert.equal(saved.length, 0)
  })

  test(`${tab}: a server without the export says so; the rows on screen never stand in`, async () => {
    const server: Server = { contacts: many(3, person), fees: [], requests: [], old: true }
    const { surface, saved, pack } = await open(component, tab, server)
    await openContactExport(surface, pack)
    await checkAsCsv(surface)
    await surface.waitFor(() => /No file was saved/.test(panel(surface).textContent), 'the refusal')
    assert.equal(panel(surface).textContent.includes(en.export_not_available), true)
    assert.equal(saved.length, 0)
  })

  test(`${tab}: without the export right there is no Export and no export request`, async () => {
    const server: Server = { contacts: many(3, person), fees: [], requests: [] }
    const { surface, pack } = await open(component, tab, server, { can: (permission, action) => !(permission === 'contacts' && action === 'export') })
    const manage = surface.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.manage)
    if (manage.length) await surface.click(manage[0])
    await surface.settle()
    assert.equal(buttons(surface, pack.export).length, 0)
    assert.equal(exported(server).length, 0)
  })

  test(`${tab}: a right taken away while the window is open makes no file`, async () => {
    let allowed = true
    const server: Server = { contacts: many(3, person), fees: [], requests: [] }
    const { surface, saved, pack } = await open(component, tab, server, { can: (_permission, action) => action !== 'export' || allowed })
    await openContactExport(surface, pack)
    await checkAsCsv(surface)
    await surface.waitFor(() => /3 records/.test(panel(surface).textContent), 'the rows')
    allowed = false
    await surface.click(saveButton(surface, pack))
    await surface.settle()
    assert.equal(saved.length, 0)
    assert.equal(panels(surface).length, 0)
  })
}

test('customers: ticked rows are their own choice and file, in the order of the page', async () => {
  const server: Server = { contacts: many(30, person), fees: [], requests: [] }
  const { surface, saved, pack } = await open('components/contacts/CustomersTab.tsx', 'CustomersTab', server)
  const line = surface.find((n) => n.tagName === 'TR' && n.textContent.includes('Person 0002'), 'the row')
  await surface.call(line, 'onMouseDown', [{ button: 0, clientX: 0, clientY: 0, target: line }])
  await surface.settle({ until: () => surface.findAll((n) => n.getAttribute('id') === 'customer-select-2').length > 0, waitingFor: 'ticking' })
  await openContactExport(surface, pack)
  await surface.click(stepButton(surface, 'what'))
  await surface.click(surface.button(/^Selected/, panel(surface)))
  await checkAsCsv(surface)
  await surface.waitFor(() => /1 record$/.test(panel(surface).textContent), 'the ticked row')
  await save(surface, pack)
  assert.match(saved[0].name, /^customers-selected-/)
  assert.deepEqual(saved[0].rows.map((row) => row[pack.name]), ['Person 0002'])
  assert.equal(exported(server).length, 0)
})

test('customers: a search is named in the window and in the file name, and goes to the server', async () => {
  const server: Server = { contacts: many(3, person), fees: [], requests: [] }
  const { surface, saved, pack } = await open('components/contacts/CustomersTab.tsx', 'CustomersTab', server)
  await surface.type(surface.find((n) => n.getAttribute('id') === 'customer-search', 'search'), 'Person')
  await surface.settle({ until: () => server.requests.some((url) => url.searchParams.get('search') === 'Person'), waitingFor: 'the search' })
  await openContactExport(surface, pack)
  await surface.click(stepButton(surface, 'check'))
  await surface.waitFor(() => panel(surface).textContent.includes('"Person"'), 'the search named')
  await checkAsCsv(surface)
  await surface.waitFor(() => /3 records/.test(panel(surface).textContent), 'the rows')
  await save(surface, pack)
  assert.match(saved[0].name, /^customers-filtered-/)
  assert.equal(exported(server)[0].searchParams.get('search'), 'Person')
})

const expense = (id: number) => ({ fee_type: 'delivery', label: `Trip ${id}`, amount_usd: 1, amount_khr: 0, fee_date: '2026-12-20', created_at: '2026-12-20 18:30:00', updated_at: '2026-12-20 18:30:00', branch_name: 'Main', created_by_name: 'Sok', sale_id: null, notes: null })

async function openExpenseExport(surface: MountedSurface, pack: Record<string, string>) {
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.export, 'Export'))
  await surface.settle({ until: () => panels(surface).length > 0, waitingFor: 'the export window' })
}
const FEES = 'components/fees/FeesPage.tsx'

test('expenses: one button opens the window; the file holds as many rows as the filtered list counts', async () => {
  const server: Server = { contacts: [], fees: many(1203, expense), requests: [] }
  const { surface, saved, pack } = await open(FEES, undefined, server)
  await openExpenseExport(surface, pack)
  assert.match(panel(surface).textContent, /All matching1,203/)
  await checkAsCsv(surface)
  await surface.waitFor(() => /1,203 records/.test(panel(surface).textContent), 'all rows read')
  await save(surface, pack)
  assert.equal(saved[0].rows.length, 1203)
  assert.match(saved[0].name, /^expenses-\d{4}-\d{2}-\d{2}(_0000_to_\d{4}-\d{2}-\d{2}_2359)?\.csv$/)
  const first = saved[0].rows[0]
  assert.equal(first[pack.fee_label], 'Trip 1')
  assert.equal(first[pack.date], '20/12/2026')
  assert.equal(first[pack.created_at], '21/12/2026 01:30')
})

test('expenses: All expenses drops the filters; a filter is named and names the file', async () => {
  const server: Server = { contacts: [], fees: many(4, expense), requests: [] }
  const { surface, saved, pack } = await open(FEES, undefined, server)
  await surface.type(surface.find((n) => n.getAttribute('id') === 'fees-search', 'search'), 'Trip')
  await surface.settle()
  await openExpenseExport(surface, pack)
  assert.match(panel(surface).textContent, /"Trip"/)
  await checkAsCsv(surface)
  await surface.waitFor(() => /4 records/.test(panel(surface).textContent), 'the rows')
  assert.equal(server.requests.at(-1)!.searchParams.get('search'), 'Trip')
  await save(surface, pack)
  await openExpenseExport(surface, pack)
  await surface.click(surface.button(/^All expenses/, panel(surface)))
  await checkAsCsv(surface)
  await surface.waitFor(() => /4 records/.test(panel(surface).textContent), 'the rows')
  const last = server.requests.at(-1)!.searchParams
  assert.equal(['search', 'from', 'to', 'fee_type', 'branch_id'].some((key) => last.has(key)), false)
  await save(surface, pack)
  assert.match(saved[0].name, /^expenses-filtered-/)
  assert.match(saved[1].name, /^expenses-all-dates-/)
})

test('expenses: a list that ends early saves nothing and says so; no right, no button', async () => {
  const server: Server = { contacts: [], fees: many(1203, expense), requests: [], cut: 700 }
  const { surface, saved, pack } = await open(FEES, undefined, server)
  await openExpenseExport(surface, pack)
  await checkAsCsv(surface)
  await surface.waitFor(() => /No file was saved/.test(panel(surface).textContent), 'the refusal')
  assert.match(panel(surface).textContent, /Only 700 of 1,203 records arrived/)
  assert.equal(saved.length, 0)
  shown.splice(0, 1); await surface.unmount()
  const second: Server = { contacts: [], fees: many(3, expense), requests: [] }
  const bare = await open(FEES, undefined, second, { can: (permission, action) => !(permission === 'fees' && action === 'export') })
  assert.equal(bare.surface.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === en.export).length, 0)
  assert.equal(second.requests.filter((url) => url.searchParams.get('limit') === '500').length, 0)
})
