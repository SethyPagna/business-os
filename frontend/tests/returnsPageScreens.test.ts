// The Returns page and its windows, mounted: the tool row, the list cap, the export window, the links and the close controls.
// Run: node tests/returnsPageScreens.test.ts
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
  observe: ['api/returnsStatementApi.ts', 'utils/csv.ts', 'utils/xlsxExport.ts', 'api/http.ts'],
})
const shown: MountedSurface[] = []
afterEach(async () => { for (const surface of shown.splice(0)) await surface.unmount(); window.sessionStorage.clear() })
after(() => harness.close())

const serverTime = new Date().toISOString().replace('T', ' ').slice(0, 19)
const row = (id: number, more: Sent = {}) => ({
  id, return_number: `RET-${id}`, return_scope: 'customer', return_type: 'restock', status: 'completed', reason: 'Changed mind',
  created_at: serverTime, updated_at: '2026-10-12T02:00:00.000Z', total_refund_usd: 10, total_refund_khr: 41000,
  branch_id: 1, branch_name: 'Shop', customer_name: 'Sokha', cashier_name: 'Dara', sale_id: 700 + id, receipt_number: `R-${id}`, money_precision_version: 0, ...more,
})

function appFor(can: (section: string, action: string) => boolean, went: unknown[][]) {
  return {
    page: 'sales', language: 'en', t: (key: string) => en[key] ?? key, user: operator, settings: {},
    notify: () => {}, hasPermission: () => true, can, canAccessPage: () => true, getPermissionTier: () => 'full', getPermissions: () => ({}),
    navigateTo: (...args: unknown[]) => { went.push(args) },
    fmtUSD: (value: unknown) => `$${Number(value || 0).toFixed(2)}`, fmtKHR: (value: unknown) => `${Number(value || 0)}៛`,
    usdSymbol: '$', khrSymbol: '៛', exchangeRate: 4100,
  }
}

interface PageOptions { rows?: Rows; can?: (section: string, action: string) => boolean; statement?: (range: any, filters: any) => Promise<Rows>; writes?: Sent[] }

async function openReturns({ rows = [row(1)], can = () => true, statement, writes }: PageOptions = {}) {
  const asked: Sent[] = []
  const statements: Array<{ range: any; filters: any }> = []
  const saved: Array<{ name: string; rows: Rows }> = []
  const went: unknown[][] = []
  const surface = await harness.mount({
    component: 'components/returns/Returns.tsx',
    app: appFor(can, went),
    doubles: {
      'api/returnsReadTransport.ts': {
        getReturns: async (params: Sent) => { asked.push(params); return structuredClone(rows) },
        getReturn: async (id: unknown) => ({ ...structuredClone(rows.find((item) => item.id === id)), items: [{ id: 1, product_name: 'Serum', quantity: 1, total_usd: 10 }], replacement_items: [{ id: 2, product_name: 'Toner', quantity: 1, total_usd: 4 }] }),
        getReturnsReport: async () => ({ totals: {}, by_reason: [], by_type: [] }),
        getReturnRecords: async () => ({ records: [] }),
        getReturnReasonPresets: async () => ({}),
      },
      'api/actionHistoryTransport.ts': { getActionHistory: async () => ({ items: [] }), getActionHistoryUsers: async () => [] },
      'api/returnsStatementApi.ts': {
        loadReturnStatement: async (range: any, filters: any) => {
          statements.push({ range, filters })
          const complete = statement ? await statement(range, filters) : structuredClone(rows)
          return { rows: complete, assertCurrent: () => {}, verifyBeforeExport: async () => {} }
        },
      },
      'utils/csv.ts': { downloadCSV: (name: string, content: Rows) => { saved.push({ name, rows: content }) } },
      ...(writes ? { 'api/returnsTransport.ts': {
        getReturn: async () => ({ replacement_outstanding: null }),
        bulkUpdateReturns: async (payload: Sent) => { writes.push(payload); return { operationId: 'x', changedIds: [1], unchangedIds: [], changedCount: 1, unchangedCount: 0 } },
      } } : {}),
    } as never,
  })
  shown.push(surface)
  // Rows of one time are listed highest id first: the last fixture row is on the first page.
  await surface.waitFor(() => !rows.length || surface.text().includes(String(rows[rows.length - 1].return_number)), 'the returns')
  return { surface, asked, statements, saved, went }
}

const buttonsIn = (node: MemoryNode): string[] => node.querySelectorAll('button').map((button) => String(button.getAttribute('aria-label') || button.textContent))
const one = (surface: MountedSurface, attribute: string): MemoryNode => surface.find((node) => node.hasAttribute(attribute), attribute)
const links = (surface: MountedSurface, text: string): MemoryNode[] => surface.findAll((node) => node.tagName === 'A' && node.textContent === text)
const panel = (surface: MountedSurface): MemoryNode => surface.find((node) => Boolean(propsOf(node)['data-export-panel']), 'the open export step')
const openExport = async (surface: MountedSurface) => surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.export, 'the Export button'))
const choices = (surface: MountedSurface): string[] => panel(surface).querySelectorAll('button').map((button) => button.textContent)
async function toCheck(surface: MountedSurface, choice: RegExp) {
  await surface.click(surface.button(/^What to export/))
  await surface.click(surface.button(choice, panel(surface)))
  await surface.click(surface.button(/^Check/))
}
async function saveCsv(surface: MountedSurface) {
  await surface.click(surface.button(/^File/))
  await surface.click(surface.button(/^CSV/, panel(surface)))
  await surface.click(surface.button(/^Check/))
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent === 'Export', 'the Export of the window'))
}

test('the tool row: Shift and Reasons on the left with their words, the pager between, Add return on the right', async () => {
  const { surface } = await openReturns()
  const bar = one(surface, 'data-toolbar-pager-row')
  const leading = bar.querySelector('[data-row-leading]')!
  assert.deepEqual(leading.querySelectorAll('button').map((button) => button.textContent), [en.shift_code, en.reasons])
  assert.deepEqual(buttonsIn(bar.querySelector('[data-row-trailing]')!), [en.add_return])
  assert.equal(bar.querySelector('[data-row-trailing]')!.textContent, en.return, 'Add keeps its word at every width')
  assert.ok(bar.querySelector('[data-row-pager]')!.textContent.includes('1-1 / 1'), 'the pager stands between them')
  assert.equal(surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.add_return).length, 1, 'no second Add in the date row')
  assert.ok(surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.export).length === 1, 'Export stays in the date row')
})

test('a missing right leaves no button and no hole', async () => {
  const { surface } = await openReturns({ can: (_section, action) => action === 'view' })
  const bar = one(surface, 'data-toolbar-pager-row')
  assert.deepEqual(bar.querySelector('[data-row-leading]')!.querySelectorAll('button').map((button) => button.textContent), [en.shift_code])
  // Counts and texts only: a failed assert on a memory node prints the whole document and runs out of memory.
  assert.equal(bar.querySelector('[data-row-trailing]')?.querySelectorAll('button').length ?? 0, 0)
  assert.equal(surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.export).length, 0)
})

const many = (count: number): Rows => Array.from({ length: count }, (_, index) => row(index + 1))

test('the list asks for 1,000 and says so when exactly that many came; fewer say nothing', async () => {
  const full = await openReturns({ rows: many(1000) })
  assert.equal(full.asked[0].limit, 1000)
  const notice = one(full.surface, 'data-returns-capped')
  assert.equal(notice.textContent, 'Showing the newest 1,000 returns. Choose a shorter time to see the rest.')
  assert.match(km.returns_list_capped, /[ក-៿]/)
  await full.surface.unmount()
  const under = await openReturns({ rows: many(999) })
  assert.equal(under.surface.findAll((node) => node.hasAttribute('data-returns-capped')).length, 0)
})

test('export: All matching holds every matching row, not only the page shown; the statement reads the whole period', async () => {
  const { surface, saved, statements } = await openReturns({ rows: many(60), statement: async () => many(75) })
  await openExport(surface)
  assert.deepEqual(choices(surface).map((label) => label.startsWith(en.export_all_matching) ? 'all' : label.startsWith(en.customer_returns) ? 'customer' : label), ['all', 'customer'])
  await surface.click(surface.button(/^Check/))
  assert.match(panel(surface).textContent, /^60 records/)
  await saveCsv(surface)
  assert.equal(saved[0].rows.length, 60)
  assert.equal(statements.length, 0, 'rows the page already holds are not read again')

  await openExport(surface)
  await toCheck(surface, new RegExp(`^${en.customer_returns}`))
  assert.match(panel(surface).textContent, /^75 records/)
  assert.deepEqual(statements.at(-1)!.filters, { scope: 'customer' })
  assert.match(statements.at(-1)!.range.startDate, /^\d{4}-\d{2}-\d{2}$/)
  await saveCsv(surface)
  assert.equal(saved[1].rows.length, 75)
})

test('export of a cut list is named as the newest 1,000 and says the same, never All matching', async () => {
  const { surface } = await openReturns({ rows: many(1000) })
  await openExport(surface)
  assert.equal(choices(surface).some((label) => label.startsWith(en.export_all_matching)), false)
  const newest = choices(surface)[0]
  assert.ok(newest.startsWith('Newest 1,000 only'), newest)
  assert.ok(newest.includes('Choose a shorter time to see the rest.'), newest)
})

test('export: selected rows, and a chosen type keeps its complete statement', async () => {
  const rows = [row(1), row(2, { return_type: 'writeoff' }), row(3)]
  const { surface, statements, saved } = await openReturns({ rows })
  await surface.click(surface.button(en.filters))
  // A filter's row shows its value; the name is beside it, so the row is found by its id.
  const typeRow = surface.find((node) => node.getAttribute('data-filter-value') === 'type', 'the Type row of Filters')
  if (typeRow.getAttribute('aria-expanded') !== 'true') await surface.click(typeRow)
  await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent === en.return_type_writeoff, 'the type choice'))
  await openExport(surface)
  const labels = choices(surface)
  assert.ok(labels.some((label) => label.startsWith(`${en.customer_returns} · ${en.return_type_writeoff}`)), labels.join(' | '))
  await toCheck(surface, new RegExp(`^${en.customer_returns} · ${en.return_type_writeoff}`))
  assert.deepEqual(statements.at(-1)!.filters, { scope: 'customer', type: 'writeoff' })
  await toCheck(surface, new RegExp(`^${en.export_all_matching}`))
  await saveCsv(surface)
  assert.equal(saved.at(-1)!.rows.length, 1, 'All matching follows the type filter')
})

test('export: a period the statement cannot take says why and saves nothing', async () => {
  const { surface, saved } = await openReturns({ statement: async () => { throw new RangeError('too long') } })
  await openExport(surface)
  await toCheck(surface, new RegExp(`^${en.customer_returns}`))
  assert.match(panel(surface).textContent, /Choose dates covering at most one year\./)
  assert.equal(saved.length, 0)
})

test('export: a right taken away while the window is open saves nothing', async () => {
  let may = true
  const { surface, saved } = await openReturns({ can: (_section, action) => action === 'export' ? may : true })
  await openExport(surface)
  await surface.click(surface.button(/^File/)); await surface.click(surface.button(/^CSV/, panel(surface)))
  await surface.click(surface.button(/^Check/))
  may = false
  await surface.call(surface.find((node) => node.tagName === 'BUTTON' && node.textContent === 'Export', 'the Export of the window'), 'onClick', [{}])
  assert.equal(saved.length, 0)
})

const click = async (surface: MountedSurface, link: MemoryNode) => surface.click(link)

test('the list links the receipts and the customer; a link does not also open the return', async () => {
  const { surface, went } = await openReturns({ rows: [row(1, { replacement_receipt_number: 'R-90', replacement_sale_id: 90 }), row(2, { customer_name: '' })] })
  const [receipt] = links(surface, 'R-1')
  assert.ok(receipt, 'the original receipt is a link')
  await click(surface, receipt)
  assert.deepEqual(went.at(-1), ['sales', 'hub:sales:sales'])
  assert.equal(JSON.parse(window.sessionStorage.getItem('bos:sales:focus') || '{}').saleId, 701)
  assert.equal(surface.findAll((node) => node.getAttribute('role') === 'dialog').length, 0, 'the return did not open')
  await click(surface, links(surface, 'R-90')[0])
  assert.equal(JSON.parse(window.sessionStorage.getItem('bos:sales:focus') || '{}').saleId, 90)
  await click(surface, links(surface, 'Sokha')[0])
  assert.deepEqual(went.at(-1), ['contacts', 'hub:contacts:customers'])
  assert.equal(links(surface, en.walk_in).length, 0, 'no record, no link')
})

test('Enter on a link does not open the row under it', async () => {
  const { surface } = await openReturns()
  const clickableRow = surface.find((node) => node.tagName === 'TR' && node.getAttribute('data-clickable') === 'true', 'the row')
  let prevented = false
  await surface.call(clickableRow, 'onKeyDown', [{ key: 'Enter', target: links(surface, 'R-1')[0], currentTarget: clickableRow, preventDefault() { prevented = true } }])
  assert.equal(prevented, false)
  assert.equal(surface.findAll((node) => node.getAttribute('role') === 'dialog').length, 0)
})

test('without the right to see Sales a receipt is plain text', async () => {
  const { surface } = await openReturns({ can: (section) => section !== 'sales' })
  assert.equal(links(surface, 'R-1').length, 0)
  assert.ok(surface.text().includes('R-1'))
})

test('the detail links the same things, and its tables take the shared heading band', async () => {
  const { surface, went } = await openReturns({ rows: [row(1, { replacement_receipt_number: 'R-90', replacement_sale_id: 90 })] })
  const clickableRow = surface.find((node) => node.tagName === 'TR' && node.getAttribute('data-clickable') === 'true', 'the row')
  await surface.call(clickableRow, 'onKeyDown', [{ key: 'Enter', target: clickableRow, currentTarget: clickableRow, preventDefault() {} }])
  await surface.waitFor(() => surface.text().includes('Toner'), 'the lines')
  const dialog = surface.find((node) => node.getAttribute('role') === 'dialog', 'the detail')
  const inside = (text: string) => dialog.querySelectorAll('a').filter((link) => link.textContent === text)
  assert.ok(inside('Sokha').length === 1, 'customer')
  assert.ok(inside('R-90').length >= 1, 'replacement receipt')
  const tables = dialog.querySelectorAll('table')
  assert.equal(tables.length, 2)
  for (const table of tables) {
    assert.ok(table.classList.contains('list-table'), table.className)
    assert.doesNotMatch(table.querySelector('thead')!.className, /\bbg-|uppercase|text-\[/)
    assert.doesNotMatch(table.querySelector('tbody')!.className, /divide-/)
  }
  await click(surface, inside('R-1')[0])
  assert.deepEqual(went.at(-1), ['sales', 'hub:sales:sales'])
  assert.equal(surface.findAll((node) => node.getAttribute('role') === 'dialog').length, 0, 'the window closes before the page changes')
})

test('a cancel that stopped half-way is marked in the list, said in the return, and finished from there by whoever may cancel returns', async () => {
  const half = { replacement_receipt_number: 'R-90', replacement_sale_id: 90, cancel_unfinished: 1 }
  const openRow = async (surface: MountedSurface, id: number) => {
    const target = surface.findAll((node) => node.tagName === 'TR' && node.getAttribute('data-clickable') === 'true').find((node) => node.textContent.includes(`RET-${id}`))!
    await surface.call(target, 'onKeyDown', [{ key: 'Enter', target, currentTarget: target, preventDefault() {} }])
    await surface.waitFor(() => surface.text().includes('Toner'), 'the lines')
  }
  const rows = [row(1, { ...half, replacement_outstanding: null }), row(2, { ...half, cancel_unfinished: 0 }), row(3, { ...half, replacement_outstanding: { return_id: 3, lines: [{ quantity: 1 }] } })]
  const writes: Sent[] = []
  const { surface } = await openReturns({ rows, writes })
  const tags = surface.findAll((node) => node.getAttribute('data-tag') === 'cancel-unfinished').map((node) => node.textContent)
  assert.ok(tags.length > 0 && tags.every((text) => text === en.return_cancel_unfinished), tags.join('|'))
  for (const line of surface.findAll((node) => node.tagName === 'TR' && node.textContent.includes('RET-2'))) assert.equal(line.textContent.includes(en.return_cancel_unfinished), false)
  await openRow(surface, 2)
  assert.equal(surface.findAll((node) => node.hasAttribute('data-return-cancel-unfinished')).length, 0, 'an exchange nobody cancels says nothing')
  await surface.click(closeButtons(surface)[0])
  await openRow(surface, 3)
  const part = one(surface, 'data-return-cancel-unfinished').textContent
  assert.ok(part.includes(en.return_cancel_unfinished_some) && !part.includes(en.return_cancel_unfinished_detail), 'some are still with the customer')
  await surface.click(closeButtons(surface)[0])
  await openRow(surface, 1)
  const notice = one(surface, 'data-return-cancel-unfinished')
  assert.ok(notice.textContent.includes(en.return_cancel_unfinished) && notice.textContent.includes(en.return_cancel_unfinished_detail))
  await surface.click(surface.button(en.return_cancel_finish, notice))
  await surface.waitFor(() => surface.text().includes(en.return_bulk_action), 'the cancel of this return')
  assert.equal(surface.findAll((node) => node.hasAttribute('data-return-cancel-unfinished')).length, 0, 'the return gives way to its cancel')
  await surface.waitFor(() => surface.button(en.apply).getAttribute('disabled') === null, 'Apply')
  await surface.click(surface.button(en.apply))
  await surface.waitFor(() => writes.some((sent) => !sent.dry_run), 'the cancel')
  const sent = writes.find((body) => !body.dry_run) as { field: string; source: string; target: string; items: Array<{ id: number }> }
  assert.deepEqual([sent.field, sent.source, sent.target, sent.items.map((item) => item.id)], ['status', 'completed', 'cancelled', [1]], 'one press cancels this return alone')
  await surface.unmount()

  const reader = await openReturns({ rows, can: (_section, action) => action !== 'bulk' })
  await openRow(reader.surface, 1)
  const plain = one(reader.surface, 'data-return-cancel-unfinished')
  assert.equal(plain.querySelectorAll('button').length, 0, 'without the right it is said, not offered')
  for (const key of ['return_cancel_unfinished', 'return_cancel_unfinished_detail', 'return_cancel_unfinished_some', 'return_cancel_finish']) assert.match(km[key], /[ក-៿]/)
})

// ---- the windows ----
const windowApp = appFor(() => true, [])
const closeButtons = (surface: MountedSurface) => surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.close)
const wordButtons = (surface: MountedSurface, word: string) => surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === word)

async function openWindow(component: string, props: Record<string, unknown>, doubles: Record<string, unknown>) {
  const surface = await harness.mount({ component, props, app: windowApp, doubles: doubles as never })
  shown.push(surface)
  return surface
}

test('an earlier return with an unknown outcome closes by the X alone', async () => {
  // The stored shape of a send left unfinished before this window changed: it must still open with every line.
  const bodyJson = JSON.stringify({ return_number: 'RET-9', reason: 'x', expected_quote: { total_refund_usd: 2.5, total_refund_khr: 10250 }, items: [{ sale_item_id: 1, quantity: 1, stock_action: 'restock' }, { sale_item_id: 2, quantity: 3, stock_action: 'writeoff' }] })
  let closed = 0
  const surface = await openWindow('components/returns/NewReturnModal.tsx', { onClose: () => { closed += 1 }, notify: () => {}, fmtUSD: (value: number) => `USD ${value}` }, {
    'api/returnsReadTransport.ts': { getReturnReasonPresets: async () => ({}) },
    'api/returnsTransport.ts': { loadPendingReturnCreateV1: () => ({ bodyJson }) },
  })
  await surface.waitFor(() => surface.text().includes('RET-9'), 'the saved request')
  assert.equal(wordButtons(surface, en.close).length, 0, 'no second Close')
  assert.equal(surface.findAll((node) => node.tagName === 'LI' && /^#[12] /.test(node.textContent)).length, 2, 'every saved line is listed')
  assert.ok(surface.text().includes('USD 2.5 / 10250៛'), 'money reads as elsewhere')
  assert.equal(closeButtons(surface).length, 1)
  await surface.click(closeButtons(surface)[0])
  assert.equal(closed, 1)
})

const editProps = (ret: Record<string, unknown>) => ({ ret, onClose: () => {}, onSuccess: () => {}, fmtUSD: (value: number) => `$${value}`, notify: () => {} })
const reasonDouble = { 'api/returnsReadTransport.ts': { getReturnReasonPresets: async () => ({}) } }

test('the edit window has one X and no Cancel; the locked one has no Close', async () => {
  const lines = [{ id: 1, sale_item_id: 11, product_id: 5, product_name: 'Serum', quantity: 1, applied_price_usd: 5, return_to_stock: 1, stock_action: 'restock' }]
  const form = await openWindow('components/returns/EditReturnModal.tsx', editProps({ ...row(1), items: lines }), reasonDouble)
  assert.equal(wordButtons(form, en.cancel).length, 0)
  assert.equal(closeButtons(form).length, 1)
  await form.unmount()
  const locked = await openWindow('components/returns/EditReturnModal.tsx', editProps({ ...row(1, { money_precision_version: 1 }), items: lines }), reasonDouble)
  assert.ok(locked.findAll((node) => node.hasAttribute('data-return-edit-lock')).length === 1)
  assert.equal(wordButtons(locked, en.close).length, 0)
  assert.equal(closeButtons(locked).length, 1)
})

test('needed fields of a supplier return carry the red mark, not a typed asterisk', async () => {
  const open = (branches: unknown[]) => openWindow('components/returns/NewSupplierReturnModal.tsx', { onClose: () => {}, onSuccess: () => {}, notify: () => {}, fmtUSD: (value: number) => `$${value}`, fmtKHR: (value: number) => `${value}៛` }, {
    ...reasonDouble,
    'api/branchTransport.ts': { getBranches: async () => branches },
    'api/contactReadTransport.ts': { getSuppliers: async () => [] },
    'api/inventoryReadTransport.ts': { getInventorySummary: async () => [] },
  })
  const marks = (surface: MountedSurface) => surface.findAll((node) => node.hasAttribute('data-required-mark')).length
  // The first branch is chosen by itself once the list arrives, and a chosen branch needs no mark.
  const surface = await open([{ id: 1, name: 'Shop', is_active: true }, { id: 2, name: 'Store', is_active: true }])
  await surface.waitFor(() => surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent.includes('Shop')).length > 0, 'the chosen branch')
  assert.equal(marks(surface), 2, 'supplier, reason')
  for (const field of surface.findAll((node) => Boolean(node.getAttribute('placeholder')))) assert.doesNotMatch(field.getAttribute('placeholder')!, /\*/)
  assert.doesNotMatch(surface.text(), /\*\s*\*/)
  await surface.unmount()
  const empty = await open([])
  assert.equal(marks(empty), 3, 'branch, supplier, reason while no branch is chosen')
})

// ---- the replacement search of an exchange sends what the till sends ----
async function searchReplacement(index: 'loading' | 'ready', query: string): Promise<Sent> {
  const asked: Sent[] = []
  const sale = { id: 11, receipt_number: 'R-11', branch_id: 1, total_usd: 10, items: [{ id: 3, product_id: 5, product_name: 'Serum', quantity: 1, applied_price_usd: 10, branch_id: 1 }] }
  const surface = await openWindow('components/returns/NewReturnModal.tsx', { onClose: () => {}, notify: () => {}, fmtUSD: (value: number) => `$${value}`, initialReceiptQuery: 'R-11' }, {
    'api/returnsReadTransport.ts': { getReturnReasonPresets: async () => ({}), lookupReturnReceipts: async () => [{ id: 11, receipt_number: 'R-11' }], getReturns: async () => [] },
    'api/returnsTransport.ts': { loadPendingReturnCreateV1: () => null },
    'api/salesTransport.ts': { getSales: async () => [structuredClone(sale)] },
    'api/productReadTransport.ts': { searchProducts: async (params: Sent) => { asked.push(params); return { items: [] } } },
    'api/http.ts': {
      apiFetch: async (_method: string, path: string) => {
        if (!path.startsWith('/api/products/search-index')) return {}
        if (index === 'loading') throw Object.assign(new Error('not yet'), { status: 500 })
        return { format: 1, page: 0, buckets: [0], hash: 'h1', rows: [[5, 'Serum', 'Brand', 'Care', '885000000001', 'S-1']] }
      },
    },
  })
  await surface.waitFor(() => surface.findAll((node) => node.getAttribute('role') === 'option').length === 1, 'the receipt')
  await surface.click(surface.find((node) => node.getAttribute('role') === 'option', 'the receipt').querySelector('button')!)
  // The sale's lines and the search box come after the pick: wait for the box, then for the search it sends.
  await surface.waitFor(() => surface.findAll((node) => node.getAttribute('aria-label') === en.replacement_product_search).length > 0, 'the replacement search')
  const box = surface.find((node) => node.getAttribute('aria-label') === en.replacement_product_search, 'the replacement search')
  await surface.type(box, query)
  await surface.call(surface.find((node) => node.getAttribute('aria-label') === en.replacement_product_search, 'the replacement search'), 'onKeyDown', [{ key: 'Enter', preventDefault() {} }])
  await surface.waitFor(() => asked.length > 0, 'the replacement search request')
  await surface.unmount()
  assert.equal(asked.length, 1)
  return asked[0]
}

test('the replacement search: text while the list is loading, ranked ids once it is ready, text again when it has no match', async () => {
  assert.deepEqual(await searchReplacement('loading', 'Serum'), { query: 'Serum', page: 1, pageSize: 30 })
  const ranked = await searchReplacement('ready', 'Serum')
  assert.equal(ranked.rankIds, '5')
  assert.ok(String(ranked.rankTiers).length === 1)
  assert.equal('query' in ranked, false)
  assert.deepEqual(await searchReplacement('ready', 'zzzz'), { query: 'zzzz', page: 1, pageSize: 30 })
})
