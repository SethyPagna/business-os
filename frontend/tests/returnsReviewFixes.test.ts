// The Returns page, mounted: the export guard of one read, the file names, the file's words and times, ticking, copy and touch.
// Run: node --max-old-space-size=1500 tests/returnsReviewFixes.test.ts
// Assert counts, texts or true / false only: a failed assert on a memory node prints the whole document.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after, afterEach } from 'node:test'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>

type Rows = Array<Record<string, unknown>>
type Sent = Record<string, unknown>
const operator = { id: 3, name: 'Dara', username: 'dara', role: 'admin' }
const harness = await createHarness({
  localStorage: { businessos_user: JSON.stringify(operator), businessos_read_session: 'read-session-of-dara' },
  observe: ['api/returnsStatementApi.ts', 'api/actorReadScope.ts', 'utils/csv.ts'],
})
const shown: MountedSurface[] = []
afterEach(async () => { for (const surface of shown.splice(0)) await surface.unmount(); window.sessionStorage.clear() })
after(() => harness.close())

// 18:30 UTC is half past one the next day in the shop.
const row = (id: number, more: Sent = {}) => ({
  id, return_number: `RET-${id}`, return_scope: 'customer', return_type: 'restock', status: 'completed', reason: 'Changed mind',
  created_at: '2026-10-12 18:30:00', updated_at: '2026-10-12T18:30:00.000Z', total_refund_usd: 10, total_refund_khr: 41000,
  branch_id: 1, branch_name: 'Shop', customer_name: 'Sokha', cashier_name: 'Dara', sale_id: 700 + id, receipt_number: `R-${id}`, money_precision_version: 0, ...more,
})

interface PageOptions { rows?: Rows; language?: 'en' | 'km' }

async function openReturns({ rows = [row(1)], language = 'en' }: PageOptions = {}) {
  const saved: Array<{ name: string; rows: Rows }> = []
  const notices: string[] = []
  // What a read was taken from changes when `change` is called: a scope first looked at before it is stale after it.
  let generation = 0
  const takenAt = new WeakMap<object, number>()
  const pack = language === 'km' ? km : en
  const surface = await harness.mount({
    component: 'components/returns/Returns.tsx',
    app: {
      page: 'sales', language, t: (key: string) => pack[key] ?? key, user: operator, settings: {},
      notify: (message: string) => { notices.push(message) }, hasPermission: () => true, can: () => true, canAccessPage: () => true,
      getPermissionTier: () => 'full', getPermissions: () => ({}), navigateTo: () => {},
      fmtUSD: (value: unknown) => `$${Number(value || 0).toFixed(2)}`, fmtKHR: (value: unknown) => `${Number(value || 0)}៛`,
      usdSymbol: '$', khrSymbol: '៛', exchangeRate: 4100,
    },
    doubles: {
      'api/actorReadScope.ts': {
        assertActorReadScope: (scope: object) => {
          if (!takenAt.has(scope)) takenAt.set(scope, generation)
          if (takenAt.get(scope) !== generation) throw new Error('stale read')
        },
      },
      'api/returnsReadTransport.ts': {
        getReturns: async () => structuredClone(rows),
        getReturn: async (id: unknown) => ({ ...structuredClone(rows.find((item) => item.id === id)), items: [{ id: 1, product_name: 'Serum', quantity: 1, total_usd: 10 }] }),
        getReturnsReport: async () => ({ totals: {}, by_reason: [], by_type: [] }),
        getReturnRecords: async () => ({ records: [] }),
        getReturnReasonPresets: async () => ({}),
      },
      'api/actionHistoryTransport.ts': { getActionHistory: async () => ({ items: [] }), getActionHistoryUsers: async () => [] },
      'api/returnsStatementApi.ts': { loadReturnStatement: async () => ({ rows: structuredClone(rows), assertCurrent: () => {}, verifyBeforeExport: async () => {} }) },
      'utils/csv.ts': { downloadCSV: (name: string, content: Rows) => { saved.push({ name, rows: content }) } },
    } as never,
  })
  shown.push(surface)
  await surface.waitFor(() => surface.text().includes(String(rows[rows.length - 1].return_number)), 'the returns')
  return { surface, saved, notices, pack, change: () => { generation += 1 } }
}

const panels = (surface: MountedSurface): MemoryNode[] => surface.findAll((node) => Boolean(propsOf(node)['data-export-panel']))
const panel = (surface: MountedSurface): MemoryNode => surface.find((node) => Boolean(propsOf(node)['data-export-panel']), 'the open export step')
const stepButton = (surface: MountedSurface, step: string): MemoryNode => surface.find((node) => Boolean(propsOf(node)['data-export-step']) && propsOf(node)['data-export-step'] === step, `the ${step} step`).querySelectorAll('button')[0]
const openExport = async (surface: MountedSurface, pack: Record<string, string> = en) => surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === pack.export, 'the Export button'))
async function choose(surface: MountedSurface, choice: RegExp) {
  await surface.click(stepButton(surface, 'what'))
  await surface.click(surface.button(choice, panel(surface)))
}
async function asCsv(surface: MountedSurface) {
  await surface.click(stepButton(surface, 'file'))
  await surface.click(surface.button(/^CSV/, panel(surface)))
  await surface.click(stepButton(surface, 'check'))
}
/** The window closes once it saved or refused; the first save also loads the file code, so wait for the close. */
async function press(surface: MountedSurface, pack: Record<string, string> = en) {
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent === pack.export && !node.getAttribute('aria-label'), 'the Export of the window'))
  await surface.waitFor(() => panels(surface).length === 0, 'the export window to close')
}
const statement = new RegExp(`^${en.customer_returns}`)

test('a change after a statement was read does not close the next export', async () => {
  const { surface, saved, notices, change } = await openReturns()
  await openExport(surface)
  await choose(surface, statement)
  await asCsv(surface)
  await press(surface)
  assert.equal(saved.length, 1)
  change()
  await openExport(surface)
  await asCsv(surface)
  assert.equal(panels(surface).length, 1, 'the window stays open')
  await press(surface)
  assert.equal(saved.length, 2, 'All matching gives its rows')
  assert.equal(notices.filter((text) => text === en.returns_export_changed).length, 0)
})

test('in the same window, another choice after a change is not refused either', async () => {
  const { surface, saved, change } = await openReturns()
  await openExport(surface)
  await choose(surface, statement)
  await surface.click(stepButton(surface, 'check'))
  change()
  await choose(surface, new RegExp(`^${en.export_all_matching}`))
  await asCsv(surface)
  await press(surface)
  assert.equal(saved.length, 1)
})

test('a change between reading a statement and saving it still refuses the file', async () => {
  const { surface, saved, notices, change } = await openReturns()
  await openExport(surface)
  await choose(surface, statement)
  await asCsv(surface)
  change()
  await press(surface)
  assert.equal(saved.length, 0)
  assert.equal(panels(surface).length, 0, 'the window closes')
  assert.equal(notices.includes(en.returns_export_changed), true)
})

test('each choice has its own file name, and the dates of the rows end it', async () => {
  const { surface, saved } = await openReturns()
  await openExport(surface)
  await asCsv(surface)
  await press(surface)
  await openExport(surface)
  await choose(surface, statement)
  await asCsv(surface)
  await press(surface)
  assert.match(saved[0].name, /^returns-customer-matching-\d{4}-\d{2}-\d{2}/)
  assert.match(saved[1].name, /^returns-customer-(\d{4}|all-dates|from|to)/)
  assert.notEqual(saved[0].name, saved[1].name)
})

test('ticked rows save under a name that says so, and their names and receipts are plain while ticking', async () => {
  const { surface, saved } = await openReturns({ rows: [row(1), row(2)] })
  assert.equal(surface.findAll((node) => node.tagName === 'A' && node.textContent === 'R-1').length > 0, true, 'a link before ticking')
  const line = surface.find((node) => node.tagName === 'TR' && node.getAttribute('data-clickable') === 'true' && node.textContent.includes('RET-1'), 'the row')
  await surface.call(line, 'onMouseDown', [{ clientX: 0, clientY: 0, target: line }])
  await new Promise((done) => setTimeout(done, 700))
  await surface.settle()
  assert.equal(surface.findAll((node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'checkbox').length > 0, true, 'ticking is on')
  assert.equal(surface.findAll((node) => node.tagName === 'A' && /^R-\d$/.test(node.textContent)).length, 0, 'receipts are plain')
  assert.equal(surface.findAll((node) => node.tagName === 'A' && node.textContent === 'Sokha').length, 0, 'names are plain')
  await openExport(surface)
  await choose(surface, new RegExp(`^${en.selected}`))
  await asCsv(surface)
  await press(surface)
  assert.match(saved[0].name, /^returns-customer-selected-\d{4}-\d{2}-\d{2}\.csv$/)
  assert.equal(saved[0].rows.length, 1)
})

/** A phone draws cards instead of the table. */
async function onPhone<T>(run: () => Promise<T>): Promise<T> {
  const memory = window as unknown as { matchMedia: (query: string) => unknown }
  const { matchMedia } = memory
  memory.matchMedia = (query) => ({ matches: query === '(max-width: 767px)', media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  try { return await run() } finally { memory.matchMedia = matchMedia }
}
const classesOf = (node: MemoryNode): string => String(propsOf(node).className || node.getAttribute('class') || '')

test('ticking on a phone leaves no link on the cards either', async () => {
  await onPhone(async () => {
    const { surface } = await openReturns({ rows: [row(1), row(2)] })
    const card = surface.find((node) => typeof propsOf(node).onMouseDown === 'function' && node.textContent.includes('RET-1') && !node.textContent.includes('RET-2'), 'the card')
    await surface.call(card, 'onMouseDown', [{ clientX: 0, clientY: 0, target: card }])
    await new Promise((done) => setTimeout(done, 700))
    await surface.settle()
    assert.equal(surface.findAll((node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'checkbox').length > 0, true, 'ticking is on')
    assert.equal(surface.findAll((node) => node.tagName === 'A' && (/^R-\d$/.test(node.textContent) || node.textContent === 'Sokha')).length, 0)
  })
})

test('the file and the Columns step are in the language of the page, with shop time', async () => {
  const { surface, saved } = await openReturns({ language: 'km' })
  await openExport(surface, km)
  await surface.click(stepButton(surface, 'columns'))
  assert.equal(panel(surface).textContent.includes(km.return_number), true)
  assert.equal(/Return Number|Refund USD/.test(panel(surface).textContent), false)
  await asCsv(surface)
  await press(surface, km)
  const [line] = saved[0].rows
  assert.equal(line[km.type], km.return_type_restock)
  assert.equal(line[km.status], km.completed)
  assert.equal(line[km.scope], km.customer)
  assert.equal(line[`${km.refund} (USD)`], 10)
  assert.equal(line[km.date], '13/10/2026, 01:30')
})

test('a receipt in the detail window has a copy button beside its link', async () => {
  const copied: string[] = []
  Object.assign(navigator as unknown as Record<string, unknown>, { clipboard: { writeText: async (text: string) => { copied.push(text) } } })
  const { surface, notices } = await openReturns()
  const line = surface.find((node) => node.tagName === 'TR' && node.getAttribute('data-clickable') === 'true', 'the row')
  await surface.call(line, 'onKeyDown', [{ key: 'Enter', target: line, currentTarget: line, preventDefault() {} }])
  await surface.waitFor(() => surface.findAll((node) => node.getAttribute('data-return-copy') === 'R-1').length === 1, 'the copy button')
  await surface.click(surface.find((node) => node.getAttribute('data-return-copy') === 'R-1', 'the copy button'))
  assert.deepEqual(copied, ['R-1'])
  assert.equal(notices.includes(en.copied), true)
})

test('the name on a phone card is padded to 40px and the margins take the height back; Shift has its icon', async () => {
  await onPhone(async () => {
    const { surface } = await openReturns()
    const line = surface.find((node) => node.hasAttribute('data-return-secondary-meta'), 'the card line')
    assert.match(classesOf(line), /(^| )py-3( |$)/)
    assert.match(classesOf(line), /(^| )-mb-3( |$)/)
    const names = line.querySelectorAll('a')
    assert.equal(names.length, 1)
    assert.match(classesOf(names[0]), /(^| )py-3( |$)/)
    const shift = surface.find((node) => node.tagName === 'BUTTON' && node.textContent === en.shift_code, 'Shift')
    assert.equal(shift.querySelectorAll('svg').length, 1)
  })
})

test('the list and the detail window name the type in the language of the page', async () => {
  const { surface } = await openReturns({ language: 'km', rows: [row(1), row(2, { return_scope: 'supplier', supplier_settlement: 'credit' })] })
  const codes = () => surface.findAll((node) => ['TD', 'SPAN', 'DD', 'DIV'].includes(node.tagName) && ['restock', 'credit', 'refund'].includes(node.textContent.trim())).length
  assert.equal(surface.text().includes(km.return_type_restock), true)
  assert.equal(codes(), 0, 'no stored code in the list')
  const line = surface.find((node) => node.tagName === 'TR' && node.getAttribute('data-clickable') === 'true', 'the row')
  await surface.call(line, 'onKeyDown', [{ key: 'Enter', target: line, currentTarget: line, preventDefault() {} }])
  await surface.waitFor(() => surface.findAll((node) => node.hasAttribute('data-return-detail-header')).length === 1, 'the detail window')
  await surface.settle()
  assert.equal(codes(), 0, 'no stored code in the window')
})
