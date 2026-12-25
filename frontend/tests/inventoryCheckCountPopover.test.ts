import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { isDraftKind, ROW_STATUS_WORDS, rowStatusKind } from '../src/components/inventory/inventoryCheckStatus.ts'
import type { InventoryCheckLotRow, InventoryCheckLotsAnswer, InventoryCheckProduct } from '../src/types/inventoryChecks.ts'
import { UNSAVED_ROW_CLASS } from '../src/components/inventory/inventoryCheckGroups.ts'

// 14 Nov: the row's status ICON opens a compact count popover. Counting is per received date (batch) and primary when ic_lot_counts is on: the product's batches are read ONCE when the
// popover opens (never for the page), a count box on each, the row total is their sum; a product with no batch counts one total. Nothing is ticked by default. No cost anywhere.

// ---- the status icon decides from the recorded status, a pending approval and the unsubmitted draft -------------------------------------------------------------------------------
const kinds = (input: Parameters<typeof rowStatusKind>[0]) => rowStatusKind(input)
assert.equal(kinds({ recorded: 'not_checked' }), 'not_checked')
assert.equal(kinds({ recorded: 'in_check' }), 'in_check')
assert.equal(kinds({ recorded: 'ok' }), 'checked', 'no Checked OK on the list: a recorded count is checked')
assert.equal(kinds({ recorded: 'issue' }), 'checked', 'no Differs on the list either')
assert.equal(kinds({ recorded: 'issue', approval: 'waiting' }), 'waiting', 'a count whose approval waits is a waiting row')
assert.equal(kinds({ recorded: 'ok', approval: 'approved' }), 'checked')
assert.equal(kinds({ recorded: 'issue', pending: true }), 'pending', 'a count waiting for an approver wears the pending icon')
assert.equal(kinds({ recorded: undefined }), null, 'no recorded status (a heading, no branch): no icon at all')
assert.equal(kinds({ recorded: 'garbage' }), null)
assert.equal(kinds({ recorded: 'ok', draft: undefined }), 'checked', 'no draft: nothing is ticked, the recorded moment shows')
assert.equal(kinds({ recorded: 'ok', draft: { selected: false, count: '5' }, stock: 5 }), 'checked', 'an unpicked draft is not an answer')
assert.equal(kinds({ recorded: 'not_checked', draft: { selected: true, count: '5' }, stock: 5 }), 'draft_ok', 'typed = stock: matches')
assert.equal(kinds({ recorded: 'not_checked', draft: { selected: true, count: '4' }, stock: 5 }), 'draft_issue', 'typed ≠ stock: differs')
assert.equal(kinds({ recorded: 'not_checked', draft: { selected: true, count: '' }, stock: 5 }), 'draft_empty', '"does not match" answered, count still to enter')
assert.equal(kinds({ recorded: 'not_checked', draft: { selected: true, count: '4' }, stock: undefined }), 'draft_counted', 'a viewer without stock has nothing to compare: counted')
assert.equal(kinds({ recorded: 'issue', pending: true, draft: { selected: true, count: '5' }, stock: 5 }), 'draft_ok', 'a draft is the newest word')
const dated = (check: Parameters<typeof rowStatusKind>[0]['check']) => kinds({ recorded: 'ok', draft: { selected: true, count: '16', lots: { 7: { count: '7', seen: 6 }, 8: { count: '9', seen: 10 } } }, stock: 16, check })
assert.equal(dated({ kind: 'done', difference: 0, datesDiffer: true }), 'draft_issue', 'equal totals with dates that differ are never "matches stock"')
assert.equal(dated({ kind: 'done', difference: 0, datesDiffer: false }), 'draft_ok')
assert.equal(dated({ kind: 'done', difference: -2, datesDiffer: true }), 'draft_issue')
assert.equal(dated({ kind: 'left', left: 1 }), 'draft_empty', 'dates left: neither matches nor differs')
assert.equal(dated({ kind: 'moved' }), 'draft_counted')
assert.equal(dated({ kind: 'unknown' }), 'draft_counted', 'nothing to compare with')
assert.equal(dated(undefined), 'draft_counted')
assert.equal(kinds({ recorded: 'ok', draft: { selected: true, count: '', lots: { 7: { count: 'x', seen: 3 } } }, stock: 3 }), 'draft_empty', 'an invalid figure is still to be entered')
assert.deepEqual(Object.keys(ROW_STATUS_WORDS).sort(), ['draft_counted', 'draft_empty', 'draft_issue', 'draft_ok', 'in_check', 'not_checked', 'pending', 'waiting'], 'every kind with words has them; a checked row has none')
assert.ok(isDraftKind('draft_ok') && !isDraftKind('checked') && !isDraftKind('pending'))
// Both language packs name every kind and every popover word (no English in km.json).
const pack = (name: string) => JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>
const en = pack('en'), km = pack('km')
const keys = [...Object.values(ROW_STATUS_WORDS).map(entry => entry.key), 'inventory_check_open_count', 'inventory_check_popover_total', 'inventory_check_popover_clear',
  'inventory_check_popover_loading', 'inventory_check_popover_failed', 'inventory_check_popover_more', 'inventory_check_lot_dates', 'inventory_check_counted_rows', 'inventory_check_mark_page_checked']
for (const key of keys) {
  assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en has ${key}`)
  assert.ok(typeof km[key] === 'string' && km[key].length > 0, `km has ${key}`)
  assert.ok(km[key] !== en[key] || /^[\d{}\s]*$/.test(en[key]), `km ${key} is not the English text`)
  assert.equal(/\{name\}/.test(en[key]), /\{name\}/.test(km[key]), `${key}: the same placeholders in both`)
  assert.equal(/\{count\}/.test(en[key]), /\{count\}/.test(km[key]), `${key}: the same placeholders in both`)
}
for (const [key, fallback] of Object.values(ROW_STATUS_WORDS).map(entry => [entry.key, entry.fallback])) assert.equal(en[key], fallback, `the code's fallback is the English pack's text (${key})`)

// ---- the mounted row and its popover ----------------------------------------------------------------------------------------------------------------------------------------
const product: InventoryCheckProduct = { id: 701, name: 'Rose serum', quantity: 9, unit: 'pcs', check_status: 'not_checked' }
const other: InventoryCheckProduct = { id: 702, name: 'Plain soap', quantity: 4, check_status: 'ok', check_counted_quantity: 4, check_at: '2026-10-30T08:15:00.000Z', check_by: 'amy' }
const lotsOf = (id: number): InventoryCheckLotRow[] => id === 701
  ? [{ batchId: 91, receivedAt: '2026-09-02', expiry: '2027-03-01', quantity: 6, lotCode: 'LC-77', batchNumber: 3 }, { batchId: 92, receivedAt: '2026-10-11', expiry: null, quantity: 3 }]
  : []
type Call = [string, ...unknown[]]
const calls: Call[] = []
const loads: Array<{ productId: number | string; signalAborted: boolean }> = []
let failLoads = false
const loadLots = async (item: InventoryCheckProduct, signal: AbortSignal): Promise<InventoryCheckLotsAnswer> => {
  loads.push({ productId: item.id, signalAborted: signal.aborted })
  if (failLoads) throw new Error('offline')
  return { productId: Number(item.id), branchId: 1, lots: lotsOf(Number(item.id)) }
}
const base = {
  products: [product, other], drafts: {}, selecting: true, canViewStock: true, canViewCounts: true, lotCounts: true, loadLots, t: (key: string) => key,
  onOpenProduct: (item: InventoryCheckProduct) => { calls.push(['open', item.id]) },
  onCount: (item: InventoryCheckProduct, value: string) => { calls.push(['count', item.id, value]) },
  onNote: (item: InventoryCheckProduct, value: string) => { calls.push(['note', item.id, value]) },
  onLotCount: (item: InventoryCheckProduct, row: InventoryCheckLotRow, value: string) => { calls.push(['lot', item.id, row.batchId, value]) },
  onClear: (item: InventoryCheckProduct) => { calls.push(['clear', item.id]) },
  onClearLots: (item: InventoryCheckProduct) => { calls.push(['clearLots', item.id]) },
}
const harness = await createHarness({})
const live: MountedSurface[] = []
const mount = async (props: Record<string, unknown> = {}) => { const mounted = await harness.mount({ component: 'components/inventory/InventoryCheckListRows.tsx', props: { ...base, ...props }, app: {}, doubles: {} }); live.push(mounted); return mounted }
const row = (s: MountedSurface, id: number) => s.find(node => node.getAttribute('data-inventory-check-row') === String(id), `row ${id}`)
const statusButton = (s: MountedSurface, id: number) => s.find(node => node.getAttribute('data-check-action') === 'status' && row(s, id).contains(node), `status button ${id}`)
const popover = (s: MountedSurface) => s.find(node => node.getAttribute('data-inventory-check-popover') !== null, 'popover')
const popoverOpen = (s: MountedSurface) => s.findAll(node => node.getAttribute('data-inventory-check-popover') !== null).length > 0
const inPopover = (s: MountedSurface, attribute: string) => s.findAll(node => node.getAttribute(attribute) !== null && popover(s).contains(node))
const action = (s: MountedSurface, name: string) => s.find(node => node.getAttribute('data-popover-action') === name && popover(s).contains(node), `popover action ${name}`)
const flat = (node: MemoryNode) => node.textContent.replace(/\s+/g, ' ').trim()
const isDisabled = (node: MemoryNode) => node.getAttribute('disabled') !== null || (node as unknown as { disabled?: boolean }).disabled === true
const open = async (s: MountedSurface, id = 701) => {
  await s.click(statusButton(s, id)); await s.settle?.()
  const fold = s.findAll(node => node.getAttribute('data-popover-action') === 'toggle-dates' && node.getAttribute('aria-expanded') === 'false')[0]
  if (fold) await s.click(fold)
}

const cases: Array<[string, () => Promise<void>]> = [
  ['nothing is read for the page: with batch counting on, no batch request is made by drawing rows, and nothing is open or ticked', async () => {
    loads.length = 0
    const s = await mount()
    assert.equal(loads.length, 0, 'no batch is loaded for any row of the page')
    assert.equal(popoverOpen(s), false)
    assert.equal(s.findAll(node => node.getAttribute('data-selected') !== null).length, 0, 'nothing is ticked by default')
    assert.equal(statusButton(s, 701).getAttribute('data-check-status-kind'), 'not_checked', 'the grey dotted circle')
    assert.equal(statusButton(s, 702).getAttribute('data-check-status-kind'), 'checked', 'a checked row wears the same grey dotted circle: no green check')
  }],
  ['opening the status icon reads that one product’s batches in ONE request, and shows them from the first paint: received date, identity, stock now, a count box each', async () => {
    loads.length = 0
    const s = await mount()
    await open(s)
    assert.deepEqual(loads.map(load => load.productId), [701], 'one request, for the one product opened')
    assert.equal(popoverOpen(s), true)
    const lots = inPopover(s, 'data-popover-lot')
    assert.deepEqual(lots.map(node => node.getAttribute('data-popover-lot')), ['91', '92'], 'a line per batch')
    assert.ok(flat(lots[0]).includes('LC-77') && flat(lots[0]).includes('#3'), 'the identity printed on the batch (lot code, batch number)')
    assert.ok(flat(lots[0]).includes('02/09/2026'), 'the received date')
    assert.ok(flat(lots[0]).includes('6'), 'the stock of the batch now')
    assert.equal(inPopover(s, 'data-popover-lot-count').length, 2, 'a count box on each batch')
    assert.ok(inPopover(s, 'data-popover-lot-count').every(node => node.className.split(/\s+/).includes('w-14')), 'narrow boxes (owner, 24 Dec)')
    assert.ok(!/cost|price/i.test(popover(s).textContent), 'no cost or price in it')
    await s.click(action(s, 'close'))
    assert.equal(popoverOpen(s), false, 'closed with its X')
    await open(s)
    assert.deepEqual(loads.map(load => load.productId), [701, 701], 'opening again reads again (fresh figures), one request each time')
  }],
  ['typing a batch count reaches the page per batch; the dates are set beside the typed total and the one difference is total minus Now', async () => {
    // The list rows carry their dates; the row's status can only judge a count against dates it knows.
    const s = await mount({ products: [{ ...product, lot_rows: lotsOf(701) }, other], drafts: { 701: { selected: true, count: '8', checked: false, note: '', lots: { 91: { count: '5', seen: 6 }, 92: { count: '3', seen: 3 } } } } })
    await open(s)
    const box =(id: number) => inPopover(s, 'data-popover-lot-count').find(node => node.getAttribute('data-popover-lot-count') === String(id)) as MemoryNode
    assert.equal((box(91) as unknown as { value?: string }).value, '5'); assert.equal((box(92) as unknown as { value?: string }).value, '3')
    assert.equal(flat(inPopover(s, 'data-popover-sum')[0]), '8 / 8', 'the dates beside the typed total')
    assert.equal(flat(inPopover(s, 'data-popover-delta')[0]), '−1', 'total 8 against Now 9')
    await s.type(box(91), '6')
    assert.deepEqual(calls.at(-1), ['lot', 701, 91, '6'], 'the count goes to the page with the batch it belongs to')
    assert.equal(statusButton(s, 701).getAttribute('data-check-status-kind'), 'draft_issue', 'the row’s icon already shows the draft: differs')
  }],
  ['one signed difference, beside Total; no date line has one; the fold says what is wrong with the dates', async () => {
    const s = await mount({ drafts: { 701: { selected: true, count: '15', checked: false, note: '', lots: { 91: { count: '15', seen: 6 } } } } })
    await open(s)
    const texts = (attribute: string) => inPopover(s, attribute).map(node => flat(node))
    const read = () => [texts('data-popover-lot-delta'), texts('data-popover-delta'), texts('data-popover-left')]
    assert.deepEqual(read(), [[], ['+6'], ['1 date left']])
    const dates = (count: string, first: string, second: string) => s.render({ ...base, drafts: { 701: { selected: true, count, checked: false, note: '', lots: { 91: { count: first, seen: 6 }, 92: { count: second, seen: 3 } } } } })
    await dates('15', '5', '10'); assert.deepEqual(read(), [[], ['+6'], []])
    await dates('15', '6', '1'); assert.deepEqual(read(), [[], ['+6'], ['8 missing']])
    await dates('8', '6', '3'); assert.deepEqual(read(), [[], ['−1'], ['1 too many']])
    await dates('', '6', '3'); assert.deepEqual(read(), [[], [], []])
    assert.equal(inPopover(s, 'data-popover-total')[0].getAttribute('aria-invalid'), 'true', 'dates without a total: the total is asked for')
    await s.click(action(s, 'clear-lots'))
    assert.deepEqual(calls.at(-1), ['clearLots', 701], 'the Reset of the fold clears the dates only')
  }],
  ['a per-date entry that holds a typed number wears the row highlight; an empty one does not', async () => {
    const s = await mount({ drafts: { 701: { selected: true, count: '5', checked: false, note: '', lots: { 91: { count: '5', seen: 6 } } } } })
    await open(s)
    const line = (id: number) => inPopover(s, 'data-popover-lot').find(node => node.getAttribute('data-popover-lot') === String(id)) as MemoryNode
    assert.ok(line(91).className.includes(UNSAVED_ROW_CLASS), 'typed')
    assert.ok(!line(92).className.includes(UNSAVED_ROW_CLASS), 'empty')
  }],
  ['the row’s own count box is the typed total, never read-only, dates or not', async () => {
    const s = await mount({ drafts: { 701: { selected: true, count: '8', checked: false, note: '', lots: { 91: { count: '5', seen: 6 } } } } })
    const input = s.find(node => node.getAttribute('data-check-count') !== null && row(s, 701).contains(node), 'row count')
    assert.equal((input as unknown as { value?: string }).value, '8')
    assert.ok(!(input.getAttribute('readonly') !== null || (input as unknown as { readOnly?: boolean }).readOnly === true))
    await s.type(input, '9')
    assert.deepEqual(calls.at(-1), ['count', 701, '9'])
  }],
  ['a product with no batch counts one total: the popover shows a single Total box; the switch off (or a viewer without stock) reads no batch at all', async () => {
    loads.length = 0
    let s = await mount()
    await open(s, 702)
    assert.deepEqual(loads.map(load => load.productId), [702], 'the batch list was asked for, and it was empty')
    assert.equal(inPopover(s, 'data-popover-single').length, 1, 'a single total')
    assert.equal(inPopover(s, 'data-popover-lot').length, 0)
    await s.type(inPopover(s, 'data-popover-total')[0], '3')
    assert.deepEqual(calls.at(-1), ['count', 702, '3'])
    await s.unmount(); live.pop(); loads.length = 0
    s = await mount({ lotCounts: false })
    await open(s)
    assert.equal(loads.length, 0, 'ic_lot_counts off: no batch is ever read')
    assert.equal(inPopover(s, 'data-popover-single').length, 1, 'the popover still opens and counts one total, as the page always did')
    assert.equal(inPopover(s, 'data-popover-lot').length, 0)
    const direct = s.find(node => node.getAttribute('data-check-count') !== null && row(s, 701).contains(node), 'row count')
    assert.ok(!(direct.getAttribute('readonly') !== null || (direct as unknown as { readOnly?: boolean }).readOnly === true), 'with the switch off the row’s box is a plain input')
    await s.unmount(); live.pop(); loads.length = 0
    s = await mount({ canViewStock: false, canViewCounts: false })
    await open(s)
    assert.equal(loads.length, 0, 'a viewer who sees no stock reads no batches')
    assert.equal(s.findAll(node => node.getAttribute('data-popover-now') !== null).length, 0, 'no stock figure')
  }],
  // ---- owner 24 Dec: the typed number sits beside the figure before it, so only Reset stays. ----
  ['the only actions are Reset and Close, both icons with a name; no check or x button; Reset needs something to clear', async () => {
    const s = await mount()
    await open(s)
    const names = s.findAll(node => node.tagName === 'BUTTON' && node.getAttribute('data-popover-action') !== null && popover(s).contains(node)).map(node => node.getAttribute('data-popover-action')).filter(name => name !== 'toggle-dates')
    assert.deepEqual(names, ['clear', 'close'])
    assert.equal(isDisabled(action(s, 'clear')), true, 'nothing to clear yet')
    for (const name of names) {
      const button = action(s, name as string)
      assert.equal(button.textContent.trim(), '', `${name} is an icon`)
      assert.ok((button.getAttribute('aria-label') || '').length > 0 && button.getAttribute('title'), `${name} has a name and a tooltip`)
    }
    await s.render({ ...base, drafts: { 701: { selected: true, count: '9', checked: true, note: '' } } })
    assert.equal(isDisabled(action(s, 'clear')), false, 'a draft can be cleared')
    await s.click(action(s, 'clear'))
    assert.deepEqual(calls.at(-1), ['clear', 701])
  }],
  ['the header is two lines: icon, name, Reset, Close; then the status words with Now at the right; entries come first in the focus order, then Reset, then Close', async () => {
    const s = await mount({ products: [{ id: 701, name: 'Rose serum', quantity: 9, check_status: 'issue', check_approval: 'waiting' }], lotCounts: false })
    await open(s)
    assert.equal(inPopover(s, 'data-popover-options').length, 0, 'no separate button row')
    const header = inPopover(s, 'data-popover-header')[0]
    const [top, second] = header.children
    assert.ok(top.contains(action(s, 'clear')) && top.contains(action(s, 'close')) && top.textContent.includes('Rose serum'), 'line 1: name, Reset, Close')
    assert.ok(second.contains(inPopover(s, 'data-popover-status-word')[0]) && second.contains(inPopover(s, 'data-popover-now')[0]), 'line 2: the status words and Now')
    assert.ok(header.className.includes('order-first'), 'drawn above the entries')
    const stops = s.findAll(node => ['BUTTON', 'INPUT'].includes(node.tagName) && popover(s).contains(node)).map(node => node.getAttribute('data-popover-action') ?? 'entry')
    assert.deepEqual(stops, ['entry', 'clear', 'close'], 'focus order follows the document: the entries, Reset, Close')
  }],
  ['a failed batch read is said in words and nothing can be counted until it is opened again; a locked list changes nothing', async () => {
    failLoads = true
    let s = await mount()
    await open(s)
    assert.equal(inPopover(s, 'data-popover-failed').length, 1, 'the failure is shown, not an empty list')
    assert.deepEqual([inPopover(s, 'data-popover-lot').length, inPopover(s, 'data-popover-single').length], [0, 1], 'no date to fill in; the total can still be typed')
    assert.equal(isDisabled(action(s, 'clear')), true, 'and nothing to reset')
    failLoads = false
    await s.unmount(); live.pop()
    s = await mount({ locked: true })
    await open(s)
    assert.ok(inPopover(s, 'data-popover-lot-count').every(node => node.getAttribute('readonly') !== null || (node as unknown as { readOnly?: boolean }).readOnly === true), 'a submission is on its way: every box is read-only')
    assert.equal(isDisabled(action(s, 'clear')), true, 'and Reset waits too')
  }],
  ['Full stock adjusters get a Set button beside a typed batch count that differs; others never do', async () => {
    const drafts = { 701: { selected: true, count: '4', checked: false, note: '', lots: { 91: { count: '4', seen: 6 }, 92: { count: '3', seen: 3 } } } }
    let s = await mount({ drafts })
    await open(s)
    assert.equal(inPopover(s, 'data-popover-lot').length, 2)
    assert.equal(s.findAll(node => node.getAttribute('data-popover-action') === 'set-lot').length, 0, 'no direct Set without the grant')
    await s.unmount(); live.pop()
    const sets: Call[] = []
    s = await mount({ drafts, onLotSet: async (item: InventoryCheckProduct, lot: InventoryCheckLotRow, value: string) => { sets.push(['set', item.id, lot.batchId, value]); return true } })
    await open(s)
    const buttons = s.findAll(node => node.getAttribute('data-popover-action') === 'set-lot')
    assert.equal(buttons.length, 1, 'only the batch whose typed figure differs from its stock')
    assert.ok((buttons[0].getAttribute('aria-label') || '').includes('lot_set') || (buttons[0].getAttribute('aria-label') || '').includes('Set to 4'), 'named with the figure it sets')
    await s.click(buttons[0])
    assert.deepEqual(sets, [['set', 701, 91, '4']], 'the page is asked to set that batch to that figure (it confirms before and after itself)')
  }],
  // ---- C (14 Nov round 2b, review F4): focus. Every way out hands focus back to the status icon, unless the person went into another field on purpose; Enter in the last entry moves on to the next row. ----
  ['the popover is a dialog with a name (the product it counts)', async () => {
    const s = await mount()
    await open(s)
    assert.equal(popover(s).getAttribute('role'), 'dialog')
    assert.ok((popover(s).getAttribute('aria-label') || '').includes('Rose serum'), 'named after the product: ' + popover(s).getAttribute('aria-label'))
  }],
  ['closing with its X returns focus to the status icon', async () => {
    const s = await mount()
    await open(s)
    const doc = s.body.ownerDocument as unknown as { activeElement: MemoryNode | null }
    inPopover(s, 'data-popover-lot-count')[0].focus()
    assert.notEqual(doc.activeElement, statusButton(s, 701))
    await s.click(action(s, 'close'))
    assert.equal(popoverOpen(s), false)
    assert.equal(doc.activeElement, statusButton(s, 701), 'focus is on the status icon the popover opened from')
  }],
  ['Enter in the LAST entry of a per-batch popover closes it and moves on to the next row; Enter in an earlier entry only moves to the next entry', async () => {
    const s = await mount()
    await open(s)
    const doc = s.body.ownerDocument as unknown as { activeElement: MemoryNode | null }
    const enter = (node: MemoryNode) => s.call(node, 'onKeyDown', [{ key: 'Enter', preventDefault() {}, currentTarget: node, target: node, nativeEvent: { isComposing: false } }])
    const [first, last] = inPopover(s, 'data-popover-lot-count')
    await enter(first)
    assert.equal(popoverOpen(s), true, 'Enter in the first of two entries only moves on')
    assert.equal(doc.activeElement, last)
    await enter(last)
    assert.equal(popoverOpen(s), false, 'Enter in the last entry closes the popover')
    const next = s.find(node => node.getAttribute('data-check-count') !== null && row(s, 702).contains(node), 'next row count')
    assert.equal(doc.activeElement, next, 'and moves on to the next row’s count')
  }],
  ['a tap into another input is deliberate: closing does not take focus from it', async () => {
    const s = await mount()
    await open(s)
    const doc = s.body.ownerDocument as unknown as { activeElement: MemoryNode | null }
    const elsewhere = s.find(node => node.getAttribute('data-check-count') !== null && row(s, 702).contains(node), 'other row count')
    elsewhere.focus()
    await s.click(action(s, 'close'))
    assert.equal(doc.activeElement, elsewhere, 'focus stays where the person put it')
  }],
  // ---- F (review F6): the header says the status in words (a tooltip does not show on touch); the row itself stays icon-only. ----
  ['the popover header prints the status word; the row shows no status text', async () => {
    const s = await mount({ products: [{ id: 901, name: 'Zed', quantity: 5, check_status: 'issue', check_approval: 'waiting' }, { id: 902, name: 'Yam', quantity: 5, check_status: 'ok', check_approval: 'approved' }], lotCounts: false })
    assert.ok(!/Differs|Checked OK|Waiting/.test(statusButton(s, 901).textContent), 'the status button holds only its icon')
    await open(s, 901)
    assert.equal(flat(inPopover(s, 'data-popover-status-word')[0]), 'Attention!', 'a waiting count says so in the header')
    await s.click(action(s, 'close'))
    await s.render({ ...base, products: [{ id: 902, name: 'Yam', quantity: 5, check_status: 'ok', check_approval: 'approved' }], lotCounts: false })
    await open(s, 902)
    assert.equal(inPopover(s, 'data-popover-status-word').length, 0, 'a checked or not counted row: the product name only, no status word')
  }],
  // ---- E (review F7): a blind count has its own icon; a waiting count keeps its recorded status readable in the header. ----
  ['a count typed by a viewer who sees no stock wears the one neutral draft icon, never a check or an x; a pending row names the status recorded before it', async () => {
    const blind = await mount({ products: [{ id: 951, name: 'Q', quantity: 5, check_status: 'not_checked' }], canViewStock: false, canViewCounts: false, lotCounts: false, drafts: { 951: { selected: true, count: '4', checked: false, note: '' } } })
    const svg = statusButton(blind, 951).querySelectorAll('svg')[0]
    assert.equal(statusButton(blind, 951).getAttribute('data-check-status-kind'), 'draft_counted')
    assert.ok((svg.getAttribute('class') ?? '').includes('lucide-circle-dot') && !/lucide-(check|x|clipboard-check) /.test((svg.getAttribute('class') ?? '') + ' '), 'blind count: the neutral draft icon')
    await blind.unmount(); live.pop()
    const s = await mount({ products: [{ id: 952, name: 'P', quantity: 5, check_status: 'issue', check_pending: true }], lotCounts: false })
    await open(s, 952)
    assert.equal(flat(inPopover(s, 'data-popover-status-word')[0]), 'Attention!', 'the pending word alone: the recorded Differs is no longer a word')
  }],
  // ---- H (round 2b): the per-batch entries are their own chunk, requested only when ic_lot_counts is on (a till without it never downloads them). ----
  ['the per-batch entries load lazily and only when lot counts are on', async () => {
    const popoverSource = readFileSync(new URL('../src/components/inventory/InventoryCheckCountPopover.tsx', import.meta.url), 'utf8')
    const rowsSource = readFileSync(new URL('../src/components/inventory/InventoryCheckListRows.tsx', import.meta.url), 'utf8')
    const importsEntries = popoverSource.split(String.fromCharCode(10)).some(line => line.startsWith('import ') && line.includes('InventoryCheckLotEntries'))
    assert.ok(!importsEntries, 'no static import of the entries: they would join the page chunk')
    const chunkSource = readFileSync(new URL('../src/components/inventory/inventoryCheckLotChunk.ts', import.meta.url), 'utf8')
    assert.ok(popoverSource.includes('lazyRetry(loadLotEntries') && chunkSource.includes("import('./InventoryCheckLotEntries.tsx')"), 'a dynamic import behind lazyRetry(), never a bare lazy() (a failed chunk must not tear the page down)')
    assert.ok(rowsSource.includes('if (props.lotCounts && props.selecting) preloadLotEntries()'), 'requested only when lot counts are on')
    assert.ok(!rowsSource.includes('InventoryCheckLotEntries'), 'the list rows do not import it')
    // Chunk tidy-up: what exists only when counting per date moves with the entries; the switch-OFF first paint (the one Total box) stays in the popover.
    const entriesSource = readFileSync(new URL('../src/components/inventory/InventoryCheckLotEntries.tsx', import.meta.url), 'utf8')
    for (const piece of ['loadLots(product', 'data-popover-failed', 'function setLotQuantity', 'empty_lot_rows']) {
      assert.ok(!popoverSource.includes(piece), 'per-date only code is not in the page chunk: ' + piece)
      assert.ok(entriesSource.includes(piece), 'it is in the entries chunk: ' + piece)
    }
    assert.ok(popoverSource.includes('data-popover-single') && popoverSource.includes('data-popover-total'), 'the first paint without per-date counting (one Total box) stays in the popover chunk')
  }],
  // ---- D (review F5): each status is pinned to its icon and colour token. An icon swap (OK as a red x, not checked as a clock) goes red. ----
  ['every status wears its own icon and colour: not checked, in check, OK, issue, pending, and the draft ring', async () => {
    const items: InventoryCheckProduct[] = [
      { id: 801, name: 'A', quantity: 5, check_status: 'not_checked' }, { id: 802, name: 'B', quantity: 5, check_status: 'in_check' }, { id: 803, name: 'C', quantity: 5, check_status: 'ok' },
      { id: 804, name: 'D', quantity: 5, check_status: 'issue' }, { id: 805, name: 'E', quantity: 5, check_status: 'issue', check_pending: true }, { id: 806, name: 'F', quantity: 5, check_status: 'not_checked' },
      { id: 807, name: 'G', quantity: 5, check_status: 'not_checked' }, { id: 808, name: 'H', quantity: 5, check_status: 'not_checked' },
    ]
    const draft = (count: string) => ({ selected: true, count, checked: false, note: '' })
    const s = await mount({ products: items, lotCounts: false, drafts: { 806: draft('5'), 807: draft('3'), 808: draft('') } })
    const glyph = (id: number) => { const button = statusButton(s, id); const svg = button.querySelectorAll('svg')[0]; return { kind: button.getAttribute('data-check-status-kind'), svg: ' ' + (svg?.getAttribute('class') ?? '') + ' ', ring: (button.getAttribute('class') ?? '').includes('ring-2 ring-blue-300') } }
    const expected: Array<[number, string, string, string, boolean]> = [
      [801, 'not_checked', 'lucide-circle-dashed', 'text-gray-400', false], [802, 'in_check', 'lucide-clock', 'text-sky-600', false], [803, 'checked', 'lucide-circle-dashed', 'text-gray-400', false],
      [804, 'checked', 'lucide-circle-dashed', 'text-gray-400', false], [805, 'pending', 'lucide-hourglass', 'text-amber-600', false],
      // owner, 24 Dec: a typed count shows one neutral dot, never a check or an x; the words and the amber box carry any difference.
      [806, 'draft_ok', 'lucide-circle-dot', 'text-blue-600', true], [807, 'draft_issue', 'lucide-circle-dot', 'text-blue-600', true], [808, 'draft_empty', 'lucide-circle-dot', 'text-amber-600', true],
    ]
    for (const [id, kind, icon, tone, ring] of expected) {
      const got = glyph(id)
      assert.equal(got.kind, kind, `row ${id} kind`)
      assert.ok(got.svg.includes(` ${icon} `), `row ${id} (${kind}) draws ${icon}, got${got.svg}`)
      assert.ok(got.svg.includes(` ${tone}`), `row ${id} (${kind}) is ${tone}, got${got.svg}`)
      assert.equal(got.ring, ring, `row ${id} (${kind}) ring`)
    }
  }],
]

const failures: string[] = []
try {
  for (const [name, run] of cases) {
    try { await run() } catch (cause) { failures.push(`${name}\n    ${(cause instanceof Error ? cause.message : String(cause)).split('\n')[0]}`) } finally { for (const surface of live.splice(0)) await surface.unmount(); failLoads = false }
  }
} finally { await harness.close() }
if (failures.length) throw new Error(`${failures.length} of ${cases.length} count-popover cases failed:\n  - ${failures.join('\n  - ')}`)
console.log(`PASS Inventory check count popover: ${cases.length} mounted cases + status icon mapping + both language packs`)
