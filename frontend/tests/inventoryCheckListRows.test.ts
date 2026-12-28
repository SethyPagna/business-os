import assert from 'node:assert/strict'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { isCauseNote } from './inventoryCheckCauseSteps.ts'
import { chooseReason, reasonsDouble } from './stockReasonPick.ts'
import { fmtDateTime24 } from '../src/utils/formatters.ts'
import type { InventoryCheckProduct } from '../src/types/inventoryChecks.ts'
import { offsetDate } from '../src/utils/dateHelpers.ts'
import { UNSAVED_ROW_CLASS } from '../src/components/inventory/inventoryCheckGroups.ts'

// Lane 6.0.1044 (P1.6a): the Inventory Check list counts by itself. (14 Nov: no check box; a status ICON with its date opens the count popover; the count input sits beside the name.) The owner's columns (product, barcode,
// stock now, next expiry, check status, counted, note, last checked by and when), the count typed in the row, one check button, a note
// only where the count differs, and a bar with how many are counted and Submit. No price, cost, sold or customer figure exists on a row.

const at = '2026-10-30T08:15:00.000Z'
const listed: InventoryCheckProduct[] = [
  { id: 501, name: 'Listed ok', quantity: 8, unit: 'pcs', barcode: '885000501', brand: 'Brand A', next_expiry_date: '2031-01-31', check_status: 'ok', check_before: 10, check_counted_quantity: 8, check_by: 'amy', check_at: at },
  { id: 502, name: 'Listed issue', quantity: 5, damaged_quantity: 2, check_status: 'issue', check_before: 5, check_counted_quantity: 3, check_note: 'Two boxes crushed', check_by: 'ben', check_at: at },
  { id: 503, name: 'Listed in check', quantity: 4, check_status: 'in_check' },
  { id: 504, name: 'Listed untouched', quantity: 9, check_status: 'not_checked' },
  { id: 505, name: 'Listed zero count', quantity: 6, check_status: 'ok', check_counted_quantity: 0, check_by: 'amy', check_at: at },
  { id: 506, name: 'Listed default note', quantity: 7, check_status: 'issue', check_counted_quantity: 6, check_note: 'Count differs from stock', check_by: 'ben', check_at: at },
]
const originalListed = JSON.stringify(listed)
const heading: InventoryCheckProduct = { id: 600, name: 'Family header', quantity: 12, is_group: true }
const locked: InventoryCheckProduct = { id: 601, name: 'Not checkable', quantity: 1, checkable: false }

type Call = [string, ...unknown[]]
const calls: Call[] = []
const base = {
  products: listed, drafts: {}, selecting: true, canViewStock: true, canViewCounts: true, t: (key: string) => key,
  onOpenProduct: (product: InventoryCheckProduct) => { calls.push(['open', product.id]) },
  onToggle: (product: InventoryCheckProduct, selected: boolean) => { calls.push(['toggle', product.id, selected]) },
  onCount: (product: InventoryCheckProduct, value: string) => { calls.push(['count', product.id, value]) },
  onChecked: (product: InventoryCheckProduct) => { calls.push(['checked', product.id]) },
  onCause: (product: InventoryCheckProduct, change: Record<string, unknown>) => { calls.push(['cause', product.id, change]) },
}
const harness = await createHarness({})
const live: MountedSurface[] = []
const track = async (surface: Promise<MountedSurface>) => { const mounted = await surface; live.push(mounted); return mounted }
const mount = (props: Record<string, unknown> = {}) => track(harness.mount({ component: 'components/inventory/InventoryCheckListRows.tsx', props: { ...base, ...props }, app: {}, doubles: reasonsDouble }))
const mountPart = (exportName: string, props: Record<string, unknown>) => track(harness.mount({ component: 'components/inventory/InventoryCheckListRows.tsx', exportName, props, app: {}, doubles: {} }))
const row = (surface: MountedSurface, id: number) => surface.find(node => node.getAttribute('data-inventory-check-row') === String(id), `row ${id}`)
const inRow = (surface: MountedSurface, id: number, attribute: string) => surface.find(node => node.getAttribute(attribute) !== null && row(surface, id).contains(node), `${attribute} of ${id}`)
const allInRow = (surface: MountedSurface, id: number, attribute: string) => surface.findAll(node => node.getAttribute(attribute) !== null && row(surface, id).contains(node))
const cell = (surface: MountedSurface, id: number, name: string) => surface.findAll(node => node.getAttribute('data-cell') === name && row(surface, id).contains(node))[0]
const STATE_WORD = / (?:Out of Stock|Low Stock|Healthy)(?= |$)/g // StockQty prints the state word once, screen-reader only, right after the figure
const flat = (node: MemoryNode | undefined) => (node?.textContent ?? '').replace(STATE_WORD, '').replace(/\s+/g, ' ').replace(/ ?· ?/g, ' · ').trim()
const titlesOf = (surface: MountedSurface) => surface.find(node => node.getAttribute('data-inventory-check-sheet-header') !== null, 'list header').children.map(child => child.textContent).filter(Boolean)
const key = (surface: MountedSurface, node: MemoryNode, name: string) => surface.call(node, 'onKeyDown', [{ key: name, preventDefault() {}, nativeEvent: {}, currentTarget: node, target: node }])
const active = (surface: MountedSurface) => surface.body.ownerDocument.activeElement

const cases: Array<[string, () => Promise<void>]> = [
  ['the expiry badge uses the OWN alert window of the product (expiry_alert_days), exactly as the detail modal and POS do', async () => {
    const s = await mount({ selecting: false, products: [
      { id: 701, name: 'Short window', quantity: 3, next_expiry_date: offsetDate(20), expiry_alert_days: 7 },
      { id: 702, name: 'Long window', quantity: 3, next_expiry_date: offsetDate(45), expiry_alert_days: 60 },
      { id: 703, name: 'No window sent', quantity: 3, next_expiry_date: offsetDate(20) },
      { id: 704, name: 'Gone', quantity: 3, next_expiry_date: offsetDate(-1), expiry_alert_days: 7 },
    ] })
    assert.deepEqual([701, 702, 703, 704].map(id => inRow(s, id, 'data-expiry').getAttribute('data-expiry')), ['ok', 'soon', 'soon', 'expired'])
  }],
  ['the header names exactly the columns this viewer has, and is hidden below 1024px', async () => {
    const header = async (props: Record<string, unknown>) => mountPart('InventoryCheckListHeader', { selecting: true, canViewStock: true, canViewCounts: true, t: base.t, ...props })
    let h = await header({})
    assert.deepEqual(titlesOf(h), ['Product', 'Before', 'Now', 'Counted', 'Count', 'Last checked'], 'product, stock before, stock now, counted quantity, count, last checked: no Status column')
    const node = h.find(candidate => candidate.getAttribute('data-inventory-check-sheet-header') !== null, 'header')
    assert.equal(node.getAttribute('aria-hidden'), 'true')
    assert.ok(node.className.includes('hidden') && node.className.includes('lg:flex'), 'drawn from 1024px up only')
    await h.unmount()
    h = await header({ selecting: false })
    assert.deepEqual(titlesOf(h), ['Product', 'Before', 'Now', 'Counted', 'Last checked'], 'a viewer who cannot count has no Count column')
    await h.unmount()
    h = await header({ canViewStock: false, canViewCounts: false })
    assert.deepEqual(titlesOf(h), ['Product', 'Count', 'Last checked'], 'blind: no stock and no counted figure; count and last checked stay')
    await h.unmount()
    for (const word of ['Price', 'Cost', 'Sold', 'Cust', 'Sales', 'Customers']) assert.ok(!titlesOf(await header({})).includes(word), `no ${word} column`)
  }],
  ['each row shows Before (checked), Now, Counted (waiting), next expiry, who and when it was last checked, and a waiting count’s note; no status icon or word without the right to count', async () => {
    const s = await mount({ selecting: false })
    assert.deepEqual([501, 502, 503, 504, 505, 506].map(id => row(s, id).getAttribute('data-check-list-status')), ['checked', 'checked', 'in_check', 'not_checked', 'checked', 'checked'])
    for (const id of [501, 502, 503, 504]) assert.equal(allInRow(s, id, 'data-check-status-kind').length, 0, `row ${id}: a viewer who cannot count has no count button and no status icon`)
    assert.equal(allInRow(s, 501, 'data-check-date').length, 0, 'no date beside an icon any more: Last checked carries it')
    assert.equal(flat(cell(s, 501, 'before')), 'Before 10', 'a checked row shows the stock it was counted against')
    assert.equal(cell(s, 504, 'before').textContent, '', 'a product nobody checked has no Before')
    assert.ok(flat(cell(s, 501, 'now')).startsWith('Now 8 pcs'), 'stock now with its unit')
    assert.ok(flat(cell(s, 502, 'now')).includes('Held 2') && !flat(cell(s, 502, 'now')).includes('Damaged'), 'held units (every tag, not only damaged) ride beside Now as a Held chip')
    assert.equal(cell(s, 501, 'counted').textContent, '', 'Counted shows only while the count waits')
    const waitingRow = await mount({ selecting: false, products: [{ ...listed[1], id: 520, check_approval: 'waiting' }, { ...listed[4], id: 521, check_approval: 'waiting' }] })
    assert.equal(flat(cell(waitingRow, 520, 'counted')), 'Counted 3')
    assert.equal(flat(cell(waitingRow, 521, 'counted')), 'Counted 0', 'a counted zero is a count, not an empty cell')
    assert.equal(cell(s, 503, 'counted').textContent, '', 'no count, no figure')
    assert.equal(flat(cell(s, 501, 'last')), `Last checked @amy · ${fmtDateTime24(at)}`, 'who, and the date AND the time')
    assert.ok(!cell(s, 501, 'last').children.some(child => child.className.includes('not-sr-only')), 'the words "Last checked" are read by screen readers only, even on a phone')
    assert.ok(fmtDateTime24(at).includes(':'), 'the time is part of it')
    assert.equal(cell(s, 504, 'last').textContent, '', 'a product nobody checked has no checker')
    const note = (id: number) => allInRow(s, id, 'data-check-note').map(node => node.textContent)
    assert.deepEqual([note(501), note(502), note(503)], [[], [], []], 'a checked row has no note line')
    assert.deepEqual(allInRow(waitingRow, 520, 'data-check-note').map(node => node.textContent), ['Two boxes crushed'], 'a waiting count shows the counter’s note')
    assert.deepEqual(note(506), [], 'the server’s default note is never shown')
    assert.ok(row(s, 501).textContent.includes('885000501'), 'the barcode')
    const tagged = await mount({ selecting: false, products: [{ ...listed[0], id: 530, brand: 'Brand A', category: 'Skin care' }] })
    assert.ok(!row(tagged, 530).textContent.includes('Brand A') && !row(tagged, 530).textContent.includes('Skin care'), 'owner, 24 Dec: brand and category are not on the row; a press opens the product, which shows both')
    assert.ok(allInRow(s, 501, 'data-expiry').length === 1 && inRow(s, 501, 'data-expiry').textContent.includes('01/2031'), 'next expiry as month and year')
    assert.equal(s.findAll(node => node.getAttribute('data-count-box') !== null).length, 0, 'a viewer who cannot count has no count box')
    assert.equal(s.findAll(node => node.getAttribute('data-check-count') !== null).length, 0, 'and no count input')
    assert.ok(row(s, 501).className.includes('border-l-transparent') && row(s, 502).className.includes('border-l-transparent') && row(s, 503).className.includes('border-l-sky-500') && row(s, 504).className.includes('border-l-transparent'), 'only an open count and a waiting count mark the edge: no green, no red')
    assert.ok(row(waitingRow, 520).className.includes('border-l-amber-500'), 'a waiting count has the amber edge')
  }],
  ['a viewer without counts sees no counted figure; one without stock sees no stock, damage or a way to copy it into a count', async () => {
    const s = await mount({ selecting: false, canViewCounts: false })
    assert.ok(!s.text().includes('Counted'), 'no counted figure without the right to see counts')
    await s.render({ ...base, selecting: true, canViewStock: false, canViewCounts: false, products: [{ id: 91, name: 'Synthetic blind row', quantity: 4444, damaged_quantity: 3333, unit: 'pcs' } as InventoryCheckProduct] })
    assert.ok(!s.text().includes('4444') && !s.text().includes('3333') && !s.text().includes('Damaged') && !s.text().includes('Now'), 'blind: no stock, no damage')
    const input = inRow(s, 91, 'data-check-count')
    assert.equal(input.getAttribute('placeholder'), '', 'the count input hints nothing')
    await s.type(input, '3')
    assert.deepEqual(calls.at(-1), ['count', 91, '3'], 'a blind viewer can still count')
    assert.equal(allInRow(s, 91, 'data-check-draft-note').length, 0, 'and is never asked about a difference it cannot see')
    await s.render({ ...base, selecting: true, canViewStock: false, canViewCounts: false, products: [{ id: 91, name: 'Synthetic blind row', quantity: 4444, unit: 'pcs' } as InventoryCheckProduct], drafts: { 91: { selected: true, count: '3', checked: false, note: '' } } })
    assert.equal(allInRow(s, 91, 'data-check-cause').length, 0, 'a count typed without seeing stock asks for no reason and no note')
  }],
  ['nothing is ticked by default and there is no check box; a family header or an uncheckable product has no input and no status button', async () => {
    const s = await mount({ products: [listed[0], heading, locked] })
    assert.equal(s.findAll(node => node.getAttribute('type') === 'checkbox' || node.getAttribute('data-check-select') !== null || node.getAttribute('data-check-select-box') !== null).length, 0, 'no check box exists anywhere on the list')
    assert.equal(s.findAll(node => node.getAttribute('data-selected') !== null).length, 0, 'with no draft, no row is picked')
    assert.equal(inRow(s, 501, 'data-check-status-kind').getAttribute('data-check-status-kind'), 'checked', 'the button is the recorded moment, not a tick of the viewer’s')
    assert.equal(allInRow(s, 600, 'data-check-status-kind').length + allInRow(s, 601, 'data-check-status-kind').length, 0, 'a heading or an uncheckable product has no status to open')
    assert.equal(allInRow(s, 600, 'data-check-count').length + allInRow(s, 601, 'data-check-count').length, 0, 'and has no count input')
    const main = inRow(s, 501, 'data-inventory-check-main')
    assert.ok(main.children[0].contains(inRow(s, 501, 'data-check-image')), 'the product image is the first thing on the row')
  }],
  ['typing reaches the page, Escape clears, and the name or image opens the product', async () => {
    const s = await mount({ drafts: { 501: { selected: true, count: '8', checked: false, note: '' } } })
    await s.type(inRow(s, 502, 'data-check-count'), '4')
    assert.deepEqual(calls.at(-1), ['count', 502, '4'])
    await key(s, inRow(s, 501, 'data-check-count'), 'Escape')
    assert.deepEqual(calls.at(-1), ['count', 501, ''], 'Escape clears the count')
    await s.click(s.button('Listed ok', row(s, 501)))
    assert.deepEqual(calls.at(-1), ['open', 501], 'the product image or name opens its details')
  }],
  ['the count input hints the stock it is compared with; a differing count turns amber, shows the difference and asks for a reason', async () => {
    const s = await mount({ drafts: { 501: { selected: true, count: '8', checked: true, note: '' }, 502: { selected: true, count: '3', checked: false, note: 'Shelf short' }, 503: { selected: false, count: '9', checked: false, note: '' } } })
    assert.equal(inRow(s, 501, 'data-check-count').getAttribute('placeholder'), '8', 'the placeholder is the stock now')
    assert.equal(allInRow(s, 501, 'data-check-draft-note').length, 0, 'a matching count needs no note')
    const draftNote = inRow(s, 502, 'data-check-draft-note')
    assert.equal(allInRow(s, 502, 'data-check-difference')[0].textContent, '−2', 'the difference is shown with its sign')
    const noteOf = () => s.findAll(node => isCauseNote(node) && row(s, 502).contains(node))[0]
    assert.equal((noteOf() as unknown as { value?: string }).value, 'Shelf short')
    assert.equal(allInRow(s, 503, 'data-check-draft-note').length, 0, 'a row that is not picked asks for nothing yet')
    assert.ok(inRow(s, 502, 'data-count-box').className.includes('border-amber-500'), 'a difference is amber')
    assert.equal(inRow(s, 502, 'data-check-cause').getAttribute('data-check-cause'), 'reason-note', 'below stock a saved reason is asked with the note')
    await s.type(noteOf(), 'Two missing')
    assert.deepEqual(calls.at(-1), ['cause', 502, { note: 'Two missing', reason: '' }])
    await chooseReason(s, 'Water damage', row(s, 502))
    assert.deepEqual(calls.at(-1), ['cause', 502, { note: 'Shelf short', reason: 'Water damage' }])
    assert.equal(propsOf(noteOf()).maxLength, 500, 'the note is limited to what the server keeps')
    await s.render({ ...base, drafts: { 502: { selected: true, count: '3', checked: false, note: '' } } })
    const reason = noteOf
    assert.deepEqual([reason().getAttribute('aria-required'), reason().getAttribute('aria-invalid')], ['true', null], 'needed, not red before anything')
    await s.render({ ...base, drafts: { 502: { selected: true, count: '3', checked: false, note: '' } }, needReason: new Map([['502', 1]]) })
    assert.equal(reason().getAttribute('aria-invalid'), 'true'); assert.ok(reason().className.includes('!border-red-600'), 'a missing reason wears the red rectangle')
    assert.equal(allInRow(s, 502, 'data-stock-gap').length, 2, 'and so does the reason nobody chose')
    await s.render({ ...base, drafts: { 502: { selected: true, count: '9', checked: false, note: '' } }, needReason: new Map([['502', 1]]) })
    assert.equal(inRow(s, 502, 'data-check-cause').getAttribute('data-check-cause'), 'note', 'above stock only the note is asked')
    assert.equal(allInRow(s, 502, 'data-stock-gap').length, 1)
    await s.render({ ...base, drafts: { 501: { selected: true, count: '8', checked: true, note: '' }, 502: { selected: true, count: '3', checked: false, note: 'Shelf short' } } })
    assert.equal(inRow(s, 501, 'data-check-status-kind').getAttribute('data-check-status-kind'), 'draft_ok', 'a typed count that matches stock wears the matching icon, not yet submitted')
    assert.equal(inRow(s, 502, 'data-check-status-kind').getAttribute('data-check-status-kind'), 'draft_issue', 'one that differs wears the red x')
  }],
  ['an invalid count is said in words on its row and nothing differs', async () => {
    const s = await mount({ drafts: { 501: { selected: true, count: 'abc', checked: false, note: '' } } })
    assert.equal(inRow(s, 501, 'data-check-count').getAttribute('aria-invalid'), 'true')
    assert.ok(row(s, 501).textContent.includes('Enter a valid non-negative quantity.'))
    assert.equal(allInRow(s, 501, 'data-check-draft-note').length, 0)
  }],
  ['while a submission is on its way nothing on the list can change', async () => {
    const s = await mount({ locked: true, drafts: { 501: { selected: true, count: '7', checked: false, note: '' } } })
    assert.equal(inRow(s, 501, 'data-check-count').getAttribute('readonly') !== null || (inRow(s, 501, 'data-check-count') as unknown as { readOnly?: boolean }).readOnly === true, true, 'the count is read-only')
    const before = calls.length
    await key(s, inRow(s, 501, 'data-check-count'), 'Escape')
    assert.equal(calls.length, before, 'Escape does nothing while locked')
  }],
  ['on a phone the image keeps its square, the count box sits BESIDE the name (not on a row of their own), the facts wrap under the name', async () => {
    const s = await mount({})
    const main = inRow(s, 501, 'data-inventory-check-main')
    assert.ok(main.className.includes('flex') && main.className.includes('items-center') && !main.className.includes('items-stretch'), 'one line: everything is centred on it, nothing stretches')
    const image = inRow(s, 501, 'data-check-image')
    for (const word of ['aspect-square', 'h-12', 'w-12', 'shrink-0']) assert.ok(image.className.split(/\s+/).includes(word), `the image is a fixed square (${word})`)
    assert.ok(!image.className.includes('self-stretch') && !image.className.includes('min-h-'), 'and is never stretched to the height of the facts')
    assert.ok(image.className.includes('lg:h-10') && image.className.includes('lg:w-10'), 'a smaller square on the sheet')
    const side = inRow(s, 501, 'data-inventory-check-side')
    assert.ok(main.children.includes(side) && side.className.includes('shrink-0') && side.className.includes('lg:contents'), 'the count box stands beside the text, a column on the sheet')
    assert.ok(side.contains(cell(s, 501, 'count-input')) && side.contains(inRow(s, 501, 'data-count-box')), 'one Count cell')
    assert.ok(!cell(s, 501, 'count-input').className.includes('w-full'), 'the count input does not span a row of its own')
    const meta = inRow(s, 501, 'data-inventory-check-meta')
    assert.ok(meta.className.includes('flex-wrap') && meta.className.includes('lg:contents'), 'facts wrap under the name on a phone and become columns on the sheet')
    for (const column of ['now', 'counted', 'last']) assert.ok(/lg:w-/.test(cell(s, 501, column)?.className ?? cell(s, 503, column)?.className ?? 'lg:w-'), `${column} has one fixed width on the sheet`)
    for (const button of s.findAll(node => node.tagName === 'BUTTON' && row(s, 501).contains(node) && node.getAttribute('data-check-image') === null)) {
      assert.equal(button.textContent.trim(), '', 'a row button is an icon with no visible text')
      assert.ok((button.getAttribute('aria-label') || '').length > 0 && button.getAttribute('title'), 'and carries a name and a tooltip')
    }
  }],
  // ---- owner 24 Dec: below 640px the name and code line use the free width; the button and box sit beside the facts lines only. Read from the classes (the harness has no layout). ----
  ['below 640px the name box spans to the right edge and the count button and box sit at the right of the facts lines', async () => {
    const has = (node: MemoryNode, ...words: string[]) => words.every(word => node.className.split(/\s+/).includes(word))
    const s = await mount({})
    const main = inRow(s, 501, 'data-inventory-check-main')
    assert.ok(has(main, 'max-sm:grid', 'max-sm:grid-cols-[auto_minmax(0,1fr)_auto]', 'max-lg:gap-y-0.5', 'items-center'), main.className)
    assert.ok(has(inRow(s, 501, 'data-check-picture'), 'max-sm:row-span-2') && has(inRow(s, 501, 'data-check-image'), 'h-12', 'w-12'), 'the picture keeps its square at the left of both lines')
    const last = cell(s, 501, 'last')!
    assert.ok(has(last, 'max-sm:row-start-3', 'max-sm:col-[1/-2]', 'max-lg:whitespace-nowrap'), 'who, date and time: one line of their own, under the picture')
    const name = inRow(s, 501, 'data-check-name'), facts = inRow(s, 501, 'data-check-facts'), side = inRow(s, 501, 'data-inventory-check-side')
    assert.ok(has(name, 'max-sm:col-span-2'), 'name and code span the text and the button column')
    assert.ok(has(name.parentNode as MemoryNode, 'max-sm:contents', 'flex-1', 'lg:contents'), 'the text wrapper dissolves only below 640px: from 640px to 1023px the column at the right is as before')
    assert.ok(name.contains(inRow(s, 501, 'data-check-identity')) && !facts.contains(side) && !side.contains(facts))
    assert.ok(has(side, 'max-sm:col-start-[-2]', 'max-sm:row-start-2', 'max-sm:row-span-2') && !facts.className.includes('max-sm:col-span-2'), 'the count box stands beside the facts and the last check')
    await s.render({ ...base, selecting: false })
    assert.ok(has(inRow(s, 501, 'data-check-facts'), 'max-sm:col-span-2') && has(inRow(s, 501, 'data-inventory-check-side'), 'max-sm:hidden'), 'no button column for a viewer who cannot count: the facts use it')
    await s.render({ ...base, selecting: false, picks: new Set<number>(), onPick: () => {} })
    assert.ok(has(inRow(s, 501, 'data-inventory-check-main'), 'max-sm:grid-cols-[auto_auto_minmax(0,1fr)_auto]'), 'Issue mode adds the tick column')
  }],
  ['the count is one box, 36px high, with a 44px place to press', async () => {
    const has = (node: MemoryNode, ...words: string[]) => words.every(word => node.className.split(/\s+/).includes(word))
    const s = await mount({})
    const box = inRow(s, 501, 'data-check-count')
    assert.ok(has(box, 'w-16', 'h-full', 'border-0'), box.className)
    const frame = inRow(s, 501, 'data-count-box')
    assert.ok(has(frame, 'h-9', 'border', 'before:-inset-[5px]') && frame.contains(box), frame.className)
    assert.equal(frame.querySelectorAll('button').length, 0, 'the box itself is the control')
    assert.ok(has(cell(s, 501, 'count-input')!, 'lg:w-[6.5rem]'), 'the sheet column shrinks with them')
    const header = await mountPart('InventoryCheckListHeader', { selecting: true, canViewStock: true, canViewCounts: true, t: base.t })
    assert.ok(header.findAll(node => node.textContent === 'Count' && node.className.includes('lg:w-[6.5rem]')).length === 1, 'and the header cell stays aligned')
  }],
  // ---- owner 24 Dec: every account sees the administrator's row; a missing fact leaves no gap, no empty line and no stray dot. ----
  ['the five kinds of viewer get the same row: the same parts in the same order, no line starting with a separator, no empty line', async () => {
    const money = (usd: unknown) => `$${Number(usd).toFixed(2)}`
    const full = { ...listed[0], id: 540, check_approval: 'waiting', selling_price_usd: 12.5, wholesale_price_usd: 10, cost_price_usd: 2 } as unknown as InventoryCheckProduct
    const viewers: Array<[string, Record<string, unknown>]> = [
      ['administrator', { priceText: money, costText: money, onOpenCost: () => {} }],
      ['stock, no cost', { priceText: money }],
      ['no prices', {}],
      ['no stock', { canViewStock: false, canViewCounts: false, priceText: money }],
      ['no counts', { canViewCounts: false, priceText: money }],
    ]
    const partsOf = (s: MountedSurface) => [
      ...inRow(s, 540, 'data-check-identity').children.map(child => child.getAttribute('data-check-prices') !== null ? child.querySelectorAll('[data-price]').map(node => node.getAttribute('data-price')).join('+') : child.getAttribute('data-expiry') !== null ? 'expiry' : child.getAttribute('data-check-waiting') !== null ? 'waiting' : 'code'),
      ...allInRow(s, 540, 'data-cell').map(node => node.getAttribute('data-cell') as string).filter(name => flat(cell(s, 540, name)) !== '' && name !== 'count-input'),
    ].flatMap(part => part.split('+'))
    let admin: string[] = []
    for (const [who, props] of viewers) {
      const s = await mount({ products: [full], ...props })
      const parts = partsOf(s)
      if (who === 'administrator') {
        admin = parts
        assert.deepEqual(admin, ['code', 'selling', 'wholesale', 'cost', 'waiting', 'expiry', 'now', 'counted', 'last'])
      }
      assert.deepEqual(parts, admin.filter(part => parts.includes(part)), `${who}: what is drawn keeps the administrator's order`)
      const identity = inRow(s, 540, 'data-check-identity'), meta = inRow(s, 540, 'data-inventory-check-meta')
      assert.ok(!identity.textContent.includes('·'), `${who}: no dot on the identity line`)
      assert.ok(identity.textContent.trim() !== '' && identity.children.every(child => child.textContent.trim() !== ''), `${who}: no empty identity line or gap`)
      const facts = meta.children.filter(child => child.getAttribute('data-check-fact') !== null)
      assert.ok((facts.length > 0 || who === 'no stock') && facts.every(item => item.textContent.trim() !== '' && !item.textContent.trim().startsWith('·')), `${who}: no empty fact, none starting with a dot`)
      assert.ok(meta.children.filter(child => child.getAttribute('data-check-fact') === null).every(child => child.className.split(/\s+/).includes('hidden') && child.textContent === ''), `${who}: a fact this viewer lacks takes no room below the sheet width`)
      assert.ok(inRow(s, 540, 'data-inventory-check-main').className.includes('max-sm:grid'), `${who}: the same phone layout`)
      await s.unmount(); live.pop()
    }
    const bare = await mount({ selecting: false, canViewStock: false, canViewCounts: false, products: [{ id: 541, name: 'Bare' }] })
    assert.equal(allInRow(bare, 541, 'data-check-identity').length, 0, 'no code, no price: no identity line')
    assert.ok(inRow(bare, 541, 'data-check-facts').className.split(/\s+/).includes('max-lg:hidden'), 'and no empty facts line')
  }],
  // ---- owner 24 Dec: every row that holds an action wears the one blue; one case per way. ----
  ...(([
    ['a typed count', { drafts: { 501: { selected: true, count: '8', checked: false, note: '' } } }],
    ['per-date entries', { drafts: { 501: { selected: true, count: '', checked: false, note: '', lots: { 7: { count: 'x', seen: 3 } } } } }],
    ['a note alone', { drafts: { 501: { selected: false, count: '', checked: false, note: 'torn' } } }],
    ['a tick for Issue', { selecting: false, picks: new Set([501]), onPick: () => {} }],
    ['a typed count while picking for Issue', { selecting: false, picks: new Set<number>(), onPick: () => {}, drafts: { 501: { selected: true, count: '8', checked: false, note: '' } } }],
    ['a Set written in this visit', { changedHere: new Set([501]) }],
    ['stock moved', { drafts: { 501: { selected: true, count: '8', checked: false, note: '', stockMoved: true } } }],
    ['a refused row', { rowRefusals: { 501: 'Not counted: 01/10/2026' } }],
  ] as Array<[string, Record<string, unknown>]>).map(([way, props]): [string, () => Promise<void>] => [`${way}: the row is highlighted blue, its neighbour is not`, async () => {
    const s = await mount(props)
    assert.ok(row(s, 501).className.includes(UNSAVED_ROW_CLASS), `${way} is highlighted`)
    assert.ok(!row(s, 502).className.includes(UNSAVED_ROW_CLASS), 'an untouched row is not')
  }])),
  ['no price, cost, sold or customer figure exists on any row, even when an older server still sends it', async () => {
    const legacy = { ...listed[0], selling_price_usd: 2.5, cost_price_usd: 1.2, qty_sold: 4, customer_count: 3 } as unknown as InventoryCheckProduct
    const s = await mount({ products: [legacy], selecting: false })
    const text = s.text()
    for (const word of ['Price', 'Cost', 'Sold', 'Cust', '2.5', '1.2']) assert.ok(!text.includes(word), `no ${word} anywhere`)
  }],
  ['prices show their value in the Products tones and NO visible word; the name is sr-only text and a tooltip (owner, 17 Nov)', async () => {
    const priced = { ...listed[0], selling_price_usd: 12.5, selling_price_khr: 51250, wholesale_price_usd: 10, discount_enabled: 1, discount_type: 'percent', discount_percent: 10 } as unknown as InventoryCheckProduct
    const money = (usd: unknown) => `$${Number(usd).toFixed(2)}`
    const s = await mount({ products: [priced], selecting: false, priceText: money })
    const price = (key: string) => allInRow(s, 501, 'data-price').find(node => node.getAttribute('data-price') === key) as MemoryNode
    const hidden = (node: MemoryNode) => node.querySelectorAll('.sr-only')
    const visible = (node: MemoryNode) => hidden(node).reduce((text, part) => text.replace(part.textContent, ''), node.textContent).replace(/\s+/g, ' ').trim()
    assert.deepEqual(allInRow(s, 501, 'data-price').map(node => node.getAttribute('data-price')), ['selling', 'wholesale', 'promotion'], 'the three prices are on the row, in order')
    assert.deepEqual(['selling', 'wholesale', 'promotion'].map(key => visible(price(key))), ['$12.50', '$10.00', '$11.25'], 'each shows its value and nothing else')
    assert.deepEqual(['selling', 'wholesale', 'promotion'].map(key => hidden(price(key)).map(node => node.textContent.trim())), [['Selling price'], ['Wholesale price'], ['Promotion']], 'the name survives as sr-only text')
    assert.deepEqual(['selling', 'wholesale', 'promotion'].map(key => price(key).getAttribute('title')), ['Selling price', 'Wholesale price', 'Promotion'], 'and as a tooltip')
    const everyVisible = hidden(row(s, 501)).reduce((text, part) => text.replace(part.textContent, ''), row(s, 501).textContent)
    for (const word of ['Selling price', 'Wholesale price', 'Promotion']) assert.ok(!everyVisible.includes(word), `no visible "${word}" anywhere on the row`)
    const has = (node: MemoryNode, classes: string) => classes.split(' ').every(name => node.className.split(/\s+/).includes(name))
    assert.ok(has(price('selling'), 'font-semibold text-green-700 dark:text-green-400'), 'selling is green and semibold, as on Products')
    assert.ok(has(price('wholesale'), 'font-medium text-primary-700 dark:text-primary-400'), 'wholesale is primary and medium, as on Products')
    const badge = price('promotion').querySelectorAll('span').find(node => node.className.includes('bg-rose-50')) as MemoryNode
    assert.ok(badge && has(badge, 'text-rose-700 dark:text-rose-200 font-bold'), 'the promotion is the rose badge of Products (ProductDiscountBadge)')
    assert.equal(badge.textContent, '$11.25', 'with the price only: no leading word')
    assert.equal(allInRow(s, 501, 'data-price').filter(node => node.tagName === 'BUTTON').length, 0, 'without cost nothing here is a button')
    await s.render({ ...base, products: [priced], selecting: false })
    assert.equal(allInRow(s, 501, 'data-price').length, 0, 'no price grant (no priceText): no price at all')
  }],
  // ---- owner 24 Dec: no bullet points but between Before, Now, Counted, who and date; never at the front of a wrapped line. ----
  ['the code and price line has no separator: code, then one unbreakable price group (selling, wholesale, promotion, cost)', async () => {
    const priced = { ...listed[0], selling_price_usd: 12.5, wholesale_price_usd: 10, discount_enabled: 1, discount_type: 'percent', discount_percent: 10, cost_price_usd: 2 } as unknown as InventoryCheckProduct
    const money = (usd: unknown) => `$${Number(usd).toFixed(2)}`
    const s = await mount({ products: [priced], selecting: false, priceText: money, costText: money, onOpenCost: () => {} })
    const identity = inRow(s, 501, 'data-check-identity')
    assert.ok(!identity.textContent.includes('·'), 'no dot on the identity line: ' + identity.textContent)
    assert.ok(identity.className.split(/\s+/).includes('gap-x-2') && identity.className.includes('flex-wrap'))
    const group = inRow(s, 501, 'data-check-prices')
    assert.ok(identity.children.indexOf(group) === 1 && identity.children[0].textContent === '885000501', 'the code first, then the price group')
    assert.deepEqual(group.querySelectorAll('[data-price]').map(node => node.getAttribute('data-price')), ['selling', 'wholesale', 'promotion', 'cost'])
    assert.ok(group.className.includes('flex-nowrap') && group.className.includes('whitespace-nowrap'), 'the group never breaks inside: it moves to the next line whole')
  }],
  ['the facts dots are drawn in each item’s left gap, which the line clips, so no wrapped line starts with a dot', async () => {
    const s = await mount({ products: [{ ...listed[0], check_approval: 'waiting', check_counted_quantity: 8 }], selecting: false })
    const meta = inRow(s, 501, 'data-inventory-check-meta')
    const clip = meta.parentNode as MemoryNode
    assert.ok(meta.className.split(/\s+/).includes('-ml-3'), 'the list starts one gap to the left of the line')
    assert.ok(clip.className.includes('[clip-path:inset(-4px_0)]'), 'and the line clips at its own left edge')
    const items = meta.children.filter(child => child.getAttribute('data-check-fact') !== null)
    assert.equal(items.length, 2, 'Now, Counted')
    for (const item of items) for (const word of ['relative', 'pl-3', "before:content-['·']", 'before:absolute', 'before:left-0', 'before:w-3', 'lg:before:hidden', 'lg:contents']) assert.ok(item.className.split(/\s+/).includes(word), `every item, the first one too, carries its own dot (${word})`)
    assert.ok(!meta.textContent.replace(/ /g, '#').includes(' ·'), 'no dot can start a line inside an item either: who and date are joined so a break falls after the dot')
    assert.ok(/@amy\s·\s\d/.test(cell(s, 501, 'last').textContent), 'who · date')
  }],
  ['the badges on a row are small rectangles', async () => {
    const soon = { ...listed[1], check_approval: 'waiting', next_expiry_date: offsetDate(5), selling_price_usd: 12.5, discount_enabled: 1, discount_type: 'percent', discount_percent: 10 } as unknown as InventoryCheckProduct
    const s = await mount({ products: [soon], selecting: false, priceText: (usd: unknown) => `$${usd}` })
    for (const attribute of ['data-check-waiting', 'data-expiry', 'data-damaged']) {
      const classes = inRow(s, 502, attribute).className.split(/\s+/)
      assert.ok(classes.includes('rounded') && !classes.includes('rounded-full'), `${attribute} is a rectangle`)
    }
    assert.ok(allInRow(s, 502, 'data-price').find(node => node.getAttribute('data-price') === 'promotion')!.className.includes('[&>span:last-child]:rounded'), 'and the promotion badge (the Products badge) is squared here')
  }],
  ['cost shows only to a viewer who may see it AND only when the row carries it; it is red, and a tap opens the cost float, not the detail', async () => {
    const withCost = { ...listed[0], selling_price_usd: 12.5, cost_price_usd: 3.21, cost_price_khr: 13161 } as unknown as InventoryCheckProduct
    const money = (usd: unknown) => `$${Number(usd).toFixed(2)}`
    const opened: Array<number | string> = []
    const costs = (surface: MountedSurface) => allInRow(surface, 501, 'data-price').filter(node => node.getAttribute('data-price') === 'cost')
    // allowed: the page passes costText and onOpenCost only for canViewAcquisitionCosts
    const s = await mount({ products: [withCost], selecting: false, priceText: money, costText: money, onOpenCost: (product: InventoryCheckProduct) => { opened.push(product.id) } })
    assert.equal(costs(s).length, 1, 'one cost value')
    const cost = costs(s)[0]
    assert.equal(cost.tagName, 'BUTTON', 'it is a button')
    assert.equal(cost.textContent.trim(), '$3.21', 'the value, with no visible word')
    assert.ok(cost.querySelectorAll('span').some(node => node.className.includes('text-red-600') && node.className.includes('dark:text-red-400')), 'cost is red, as on Products')
    assert.ok((cost.getAttribute('title') || '').length > 0 && (cost.getAttribute('aria-label') || '').length > 0, 'a name and a tooltip')
    const opensBefore = calls.filter(call => call[0] === 'open').length
    await s.click(cost)
    assert.deepEqual(opened, [501], 'a tap opens the calculated-cost float for this product')
    assert.equal(calls.filter(call => call[0] === 'open').length, opensBefore, 'and does not open the detail')
    // not allowed: the row carries cost keys but the page gave no cost formatter
    await s.render({ ...base, products: [withCost], selecting: false, priceText: money })
    assert.equal(costs(s).length, 0, 'a viewer who may not see cost sees none, even when the row carries it')
    assert.ok(!row(s, 501).textContent.includes('3.21'), 'the figure is nowhere on the row')
    // allowed, but the server sent no cost: nothing to draw, not even unknown
    await s.render({ ...base, products: [{ ...listed[0], selling_price_usd: 12.5 } as unknown as InventoryCheckProduct], selecting: false, priceText: money, costText: money, onOpenCost: () => {} })
    assert.equal(costs(s).length, 0, 'no cost key on the row, no cost drawn')
    // cost does not depend on the price grant
    await s.render({ ...base, products: [withCost], selecting: false, costText: money, onOpenCost: () => {} })
    assert.equal(costs(s).length, 1, 'cost does not depend on the price grant')
  }],
  ['a click anywhere on a row opens the detail, except on its controls; a press on a copy target waits out the double-click window (the copy gesture still works)', async () => {
    const s = await mount({ products: [{ ...listed[0], selling_price_usd: 12.5, cost_price_usd: 2 } as unknown as InventoryCheckProduct, listed[1]], priceText: (usd: unknown) => `$${usd}`, costText: (usd: unknown) => `$${usd}`, onOpenCost: () => {} })
    const opens = () => calls.filter(call => call[0] === 'open').length
    const start = opens()
    const dead: Array<[string, MemoryNode]> = [
      ['the count box', inRow(s, 501, 'data-count-box')],
      ['the count input', inRow(s, 501, 'data-check-count')],
      ['the cost value', inRow(s, 501, 'data-check-cost')],
    ]
    for (const [what, node] of dead) { await s.click(node); assert.equal(opens(), start, `a click on ${what} does not open the detail`) }
    const main = inRow(s, 501, 'data-inventory-check-main')
    await s.click(main)
    assert.equal(opens(), start + 1, 'a click on the empty part of the row opens it')
    assert.deepEqual(calls.at(-1), ['open', 501])
    const barcode = row(s, 501).querySelectorAll('span').find(node => node.textContent === '885000501' && node.getAttribute('data-copy-value') !== null) as MemoryNode
    assert.ok(barcode, 'the barcode is a copy target')
    // pressed directly (the harness's click waits for every timer to go quiet, which would hide the window)
    ;(propsOf(row(s, 501)).onClick as (event: unknown) => void)({ target: barcode, currentTarget: row(s, 501), defaultPrevented: false })
    assert.equal(opens(), start + 1, 'a press on a copy target does not open at once: a double-click must be able to copy instead')
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(opens(), start + 2, 'a single press on it opens after the double-click window')
    // a click that bubbles through React from a portal (the count popover) is not a click on the row
    const li = row(s, 502)
    const outside = row(s, 501)
    await s.call(li, 'onClick', [{ target: outside, currentTarget: li, defaultPrevented: false }])
    assert.equal(opens(), start + 2, 'a click whose target is outside the row in the DOM (a portal) is ignored')
    await s.call(li, 'onClick', [{ target: li, currentTarget: li, defaultPrevented: true }])
    assert.equal(opens(), start + 2, 'a click a control already handled is ignored')
  }],
  ['the row is focusable and Enter ON the row opens it; Enter inside its count input does not', async () => {
    const s = await mount({ drafts: { 501: { selected: true, count: '8', checked: false, note: '' } } })
    const li = row(s, 501)
    assert.equal(propsOf(li).tabIndex, 0, 'the row is a tab stop')
    const start = calls.filter(call => call[0] === 'open').length
    await s.call(li, 'onKeyDown', [{ key: 'Enter', target: li, currentTarget: li, preventDefault() {}, nativeEvent: {} }])
    assert.deepEqual(calls.at(-1), ['open', 501])
    await s.call(li, 'onKeyDown', [{ key: ' ', target: li, currentTarget: li, preventDefault() {}, nativeEvent: {} }])
    await s.call(li, 'onKeyDown', [{ key: 'Enter', target: inRow(s, 501, 'data-check-count'), currentTarget: li, preventDefault() {}, nativeEvent: {} }])
    assert.equal(calls.filter(call => call[0] === 'open').length, start + 1, 'only Enter on the row itself opens; Enter in the count input belongs to the count')
    assert.equal(propsOf(inRow(s, 501, 'data-check-image')).tabIndex, -1, 'the image button is no second tab stop for the same action')
  }],
  ['the date chips sit in the Submit row: All then each day (newest first) with its count; a tap says which; a viewer who cannot count gets the rail alone', async () => {
    const taps: string[] = []
    const days = [{ day: '2026-11-12', count: 3 }, { day: '2026-11-10', count: 12 }]
    const props = (extra: Record<string, unknown> = {}) => ({ selectedCount: 0, blocked: '', busy: false, t: base.t, onClear: () => {}, onSubmit: () => {}, days, checkedOn: '', onCheckedOn: (day: string) => { taps.push(day) }, ...extra })
    const bar = await mountPart('InventoryCheckSelectionBar', props())
    const chips = () => bar.findAll(node => node.getAttribute('data-day-chip') !== null)
    const rail = bar.find(node => node.getAttribute('data-inventory-check-days-rail') !== null, 'date rail')
    assert.deepEqual(chips().map(node => node.getAttribute('data-day-chip')), ['', '2026-11-12', '2026-11-10'], 'All, then newest first')
    assert.deepEqual(chips().map(node => node.textContent), ['All', '12/11/20263', '10/11/202612'], 'dd/mm/yyyy with the count beside it')
    assert.ok(rail.contains(chips()[1]) && bar.find(node => node.getAttribute('data-inventory-check-selection-bar') !== null, 'bar').contains(rail), 'the rail is inside the Submit row')
    assert.equal(rail.getAttribute('data-chip-rail'), '', 'the shared ChipRail: sideways scroll, fades, drag and arrow keys')
    assert.ok(rail.className.includes('flex-1') && rail.className.includes('min-w-0'), 'it takes the empty space of the row and may shrink')
    assert.deepEqual(chips().map(node => node.getAttribute('aria-pressed')), ['true', 'false', 'false'], 'All is pressed while no day is chosen')
    assert.ok((chips()[1].getAttribute('title') || '').includes('12/11/2026') && (chips()[1].getAttribute('title') || '').includes('3'), 'the tooltip says what the count is')
    await bar.click(chips()[2]); await bar.click(chips()[0])
    assert.deepEqual(taps, ['2026-11-10', ''], 'a chip tap says which day, All says none')
    await bar.render(props({ checkedOn: '2026-11-10' }))
    assert.deepEqual(chips().map(node => node.getAttribute('aria-pressed')), ['false', 'false', 'true'], 'the chosen day is pressed')
    await bar.render(props({ daysDisabled: true }))
    assert.ok(chips().every(node => propsOf(node).disabled === true), 'the chips wait while the list changes')
    await bar.render(props({ counting: false }))
    assert.equal(bar.findAll(node => node.getAttribute('data-selection-action') !== null).length, 0, 'a viewer who cannot count: no mark, clear or Submit')
    assert.equal(chips().length, 3, 'but the chips')
    await bar.render(props({ days: [] }))
    assert.equal(chips().length, 0, 'no days, no chips')
    assert.equal(bar.findAll(node => node.getAttribute('data-selection-action') === 'submit').length, 1, 'the counting row is as it was')
    await bar.render(props({ days: [], counting: false }))
    assert.equal(bar.findAll(node => node.getAttribute('data-inventory-check-selection-bar') !== null).length, 0, 'nothing to count and no dates: nothing is drawn')
    await bar.render(props({ onCheckedOn: undefined }))
    assert.equal(chips().length, 0, 'a bar with no handler draws no chips')
  }],
  ['Enter in a valid count moves to the next row’s count input, unless the page handled it', async () => {
    const entered: Array<number | string> = [], invalidEnters: string[] = []
    let handled = false
    const s = await mount({ products: [listed[0], listed[1], listed[2]], drafts: { 501: { selected: true, count: '8', checked: false, note: '' } }, onCountEntered: (id: number | string) => { entered.push(id); return handled } })
    await key(s, inRow(s, 501, 'data-check-count'), 'Enter')
    assert.deepEqual(entered, [501])
    assert.equal(active(s), inRow(s, 502, 'data-check-count'), 'focus moves down to the next count')
    handled = true
    await key(s, inRow(s, 501, 'data-check-count'), 'Enter')
    assert.equal(entered.length, 2)
    await s.render({ ...base, products: [listed[0], listed[1]], drafts: { 501: { selected: true, count: 'x', checked: false, note: '' } }, onCountEntered: () => { invalidEnters.push('entered'); return false } })
    await key(s, inRow(s, 501, 'data-check-count'), 'Enter')
    assert.deepEqual(invalidEnters, [], 'Enter on an invalid count goes nowhere')
  }],
  ['a scan brings its row forward and focuses its count input; nothing is entered', async () => {
    const scrolled: string[] = []
    const s = await mount({ products: [listed[0], listed[1]], selecting: true })
    const target = row(s, 502) as unknown as { scrollIntoView?: (arg: unknown) => void }
    target.scrollIntoView = () => { scrolled.push('502') }
    await s.render({ ...base, products: [listed[0], listed[1]], focusRequest: { id: 502, token: 1, target: 'count' } })
    assert.deepEqual(scrolled, ['502'])
    assert.equal(active(s), inRow(s, 502, 'data-check-count'))
    assert.equal(row(s, 502).getAttribute('data-scan-hit'), '', 'the row is ringed for a moment')
    assert.ok(!calls.some(call => call[0] === 'count' && call[1] === 502 && call.length > 2 && call[2] !== '4' && call[2] !== ''), 'a scan enters no value')
  }],
  // Release 43 review: the list is drawn anew after a search or a page change; a move-on that was done must not take the focus from the search box again (its digits would become the next product's count).
  ['a move-on request is done once: a list drawn again with the same request leaves the focus alone, a new one moves it', async () => {
    const s = await mount({ products: [listed[0], listed[1]], advanceRequest: { id: 501, token: 4 } })
    assert.ok(active(s) !== inRow(s, 502, 'data-check-count'), 'drawn again with request 4: nobody is moved')
    await s.render({ ...base, products: [listed[0], listed[1]], advanceRequest: { id: 501, token: 5 } })
    assert.ok(active(s) === inRow(s, 502, 'data-check-count'), 'request 5 is new: on to the next row')
  }],
  ['a count waiting for approval shows ONE pending mark on this surface, in the count box: no gutter tag repeats it', async () => {
    const waiting = { ...listed[1], check_pending: true }
    const surface = await mount({ products: [waiting, listed[0], { ...listed[5], check_pending: false }] })
    const tag = (id: number) => allInRow(surface, id, 'data-check-pending')
    const hourglasses = (id: number) => row(surface, id).querySelectorAll('svg').filter(node => (node.getAttribute('class') ?? '').includes('lucide-hourglass'))
    assert.equal(tag(502).length, 0, 'no gutter tag: it would repeat the status icon')
    assert.equal(hourglasses(502).length, 1, 'exactly one pending hourglass in the waiting row')
    assert.equal(hourglasses(501).length + hourglasses(506).length, 0, 'and none elsewhere')
    assert.equal(inRow(surface, 502, 'data-check-status-kind').getAttribute('data-check-status-kind'), 'pending', 'the status icon itself is the pending (hourglass) icon')
    assert.ok((inRow(surface, 502, 'data-check-count').getAttribute('aria-label') || '').includes('Listed issue'), 'the count box is named by its product')
    const mark = inRow(surface, 502, 'data-check-status-kind')
    assert.ok(mark.getAttribute('title') === 'Attention!' && mark.querySelectorAll('[role="img"]')[0]?.getAttribute('aria-label') === 'Attention!', 'the hourglass has its word, for a pointer and for a screen reader')
    assert.equal(flat(row(surface, 502)).replace('Attention!', ''), flat(row(surface, 502)), 'the row’s text never says it')
    await surface.render({ ...base, products: [{ ...waiting, check_pending: false }, listed[0]] })
    assert.equal(tag(502).length, 0, 'once nothing waits (the line was applied), the mark is gone')
    assert.equal(inRow(surface, 502, 'data-check-status-kind').getAttribute('data-check-status-kind'), 'checked', 'and the icon returns to the recorded moment')
  }],
  ['the selection bar: how many are counted, mark-the-page / clear as icons, and a Submit that says why it cannot go; there is no select-all', async () => {
    const barCalls: string[] = []
    const props = (extra: Record<string, unknown> = {}) => ({ selectedCount: 0, blocked: '', busy: false, t: base.t,
      onClear: () => { barCalls.push('clear') }, onSubmit: () => { barCalls.push('submit') }, ...extra })
    const bar = await mountPart('InventoryCheckSelectionBar', props())
    const submit = () => bar.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')
    assert.equal(bar.findAll(node => node.getAttribute('data-check-select-all') !== null || node.getAttribute('type') === 'checkbox').length, 0, 'no select-all box')
    assert.equal(bar.findAll(node => node.getAttribute('data-selection-action') === 'clear').length, 0, 'nothing to clear until something is answered')
    assert.equal(submit().getAttribute('aria-disabled'), 'true', 'Submit waits for an answer')
    await bar.click(submit())
    assert.deepEqual(barCalls, [], 'a disabled Submit does nothing')
    await bar.render(props({ selectedCount: 3 }))
    assert.equal(bar.find(node => node.getAttribute('data-selected-count') !== null, 'count').textContent, '3 counted')
    assert.equal(submit().getAttribute('aria-disabled'), null, 'Submit is ready')
    assert.equal(submit().textContent.trim().replace(/\d+$/, ''), 'Submit', 'the main action keeps its word (and wears the count as a pill)')
    assert.equal(bar.find(node => node.getAttribute('data-selected-pill') !== null, 'count pill').textContent, '3', '"3 counted" moved into a pill on Submit')
    assert.ok(submit().contains(bar.find(node => node.getAttribute('data-selected-pill') !== null, 'count pill')), 'the pill is inside the Submit button')
    assert.equal(bar.findAll(node => node.getAttribute('data-selection-action') === 'mark').length, 0, 'no whole-page mark')
    for (const action of ['clear']) {
      const button = bar.find(node => node.getAttribute('data-selection-action') === action, action)
      assert.equal(button.textContent.trim(), '', `${action} is an icon`)
      assert.ok((button.getAttribute('aria-label') || '').length > 0 && button.getAttribute('title'), `${action} has a name and a tooltip`)
    }
    await bar.click(bar.find(node => node.getAttribute('data-selection-action') === 'clear', 'clear'))
    await bar.click(submit())
    assert.deepEqual(barCalls, ['clear', 'submit'])
    await bar.render(props({ selectedCount: 2, blocked: 'Enter a count for every selected product.' }))
    assert.equal(submit().getAttribute('aria-disabled'), 'true', 'a blocked Submit is disabled')
    assert.equal(submit().getAttribute('title'), 'Enter a count for every selected product.', 'and says why')
    barCalls.length = 0
    await bar.click(submit())
    assert.deepEqual(barCalls, [])
    await bar.render(props({ selectedCount: 2, busy: true }))
    assert.equal(submit().getAttribute('aria-disabled'), 'true', 'busy: Submit waits')
    await bar.render(props({ selectedCount: 2, submitLabel: 'Retry' }))
    assert.equal(submit().textContent.trim().replace(/\d+$/, ''), 'Retry', 'an unconfirmed attempt offers Retry in the same place')
  }],
  // Owner, 24 Dec: Now 16, 15 typed on the one date of 6, and the row printed +9. Dates 6 + 10.
  ['the one difference is the typed total minus Now; the dates say what is wrong with them in words', async () => {
    const lotRows = [{ batchId: 1, receivedAt: '2026-10-01', expiry: null, quantity: 6 }, { batchId: 2, receivedAt: '2026-10-09', expiry: null, quantity: 10 }]
    const product: InventoryCheckProduct = { id: 900, name: 'Two dates', quantity: 16, check_status: 'not_checked', lot_rows: lotRows }
    const loadLots = async () => ({ productId: 900, branchId: 1, lots: lotRows })
    const typed = async (count: string, lots: Record<string, { count: string; seen: number }>, extra: Partial<InventoryCheckProduct> = {}) => {
      for (const old of live.splice(0)) await old.unmount()
      return mount({ products: [{ ...product, ...extra }], lotCounts: true, loadLots, onConfirmMoved: () => {}, drafts: { 900: { selected: true, count, checked: false, note: '', lots } } })
    }
    const printed = (s: MountedSurface, attribute: string) => s.findAll(node => node.getAttribute(attribute) !== null && row(s, 900).contains(node)).map(node => node.textContent)
    const status = (s: MountedSurface) => inRow(s, 900, 'data-count-box').getAttribute('data-check-status-kind')
    let s = await typed('15', { 1: { count: '15', seen: 6 } })
    assert.deepEqual([printed(s, 'data-check-difference'), printed(s, 'data-check-dates-left'), status(s)], [['−1'], ['1 date left'], 'draft_empty'])
    s = await typed('15', { 1: { count: '1', seen: 6 }, 2: { count: '6', seen: 10 } })
    assert.deepEqual(printed(s, 'data-check-dates-left'), ['8 missing'])
    s = await typed('15', { 1: { count: '6', seen: 6 }, 2: { count: '10', seen: 10 } })
    assert.deepEqual(printed(s, 'data-check-dates-left'), ['1 too many'])
    s = await typed('', { 1: { count: '6', seen: 6 } })
    assert.deepEqual([printed(s, 'data-check-need-total'), printed(s, 'data-check-difference'), inRow(s, 900, 'data-check-count').getAttribute('aria-invalid')], [['Count *'], [], 'true'])
    s = await typed('15', { 1: { count: '15', seen: 6 }, 2: { count: '0', seen: 10 } })
    assert.deepEqual([printed(s, 'data-check-difference'), printed(s, 'data-check-dates-left'), status(s)], [['−1'], [], 'draft_issue'])
    s = await typed('16', { 1: { count: '7', seen: 6 }, 2: { count: '9', seen: 10 } })
    assert.deepEqual([printed(s, 'data-check-difference'), printed(s, 'data-check-dates-differ'), status(s)], [[], ['Dates differ'], 'draft_issue'], 'equal totals with other dates: still a difference')
    s = await typed('16', { 1: { count: '6', seen: 6 }, 2: { count: '10', seen: 10 } })
    assert.deepEqual([printed(s, 'data-check-difference'), printed(s, 'data-check-dates-differ'), status(s)], [[], [], 'draft_ok'])
    s = await typed('15', { 1: { count: '5', seen: 4 }, 2: { count: '10', seen: 10 } })
    assert.ok(printed(s, 'data-check-stock-moved')[0]?.startsWith('Stock now 16'), 'typed against a figure the date no longer holds')
    assert.equal(status(s), 'draft_counted')
    s = await typed('15', { 1: { count: '15', seen: 6 } }, { lots_stale: true })
    assert.deepEqual([printed(s, 'data-check-dates-left'), status(s)], [[], 'draft_counted'], 'dates that cannot be known: nothing is claimed')
  }],
]

const failures: string[] = []
try {
  for (const [name, run] of cases) {
    try { await run() } catch (cause) { failures.push(`${name}\n    ${(cause instanceof Error ? cause.message : String(cause)).split('\n')[0]}`) } finally { for (const surface of live.splice(0)) await surface.unmount() }
  }
  assert.equal(JSON.stringify(listed), originalListed, 'rendering never mutates the product records')
} finally { await harness.close() }
if (failures.length) throw new Error(`${failures.length} of ${cases.length} list-row cases failed:\n  - ${failures.join('\n  - ')}`)
console.log(`PASS mounted Inventory check list rows: ${cases.length} cases (columns, status, select, count, note, phone layout, selection bar, blind viewer)`)
