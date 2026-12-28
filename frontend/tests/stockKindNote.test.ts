// Reason (one of the saved ones) and Note, asked wherever stock is lowered by hand (owner, A263 and A274, 28 Dec 2026). The rule as a table, and the real fields
// mounted.
// Run: node tests/stockKindNote.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { chooseReason, offeredReasons, reasonButton, SAVED_REASONS } from './stockReasonPick.ts'
import { EMPTY_STOCK_KIND_NOTE, STOCK_KINDS, STOCK_NOTE_MAX, STOCK_REASON_MARKS, stockKindNoteAsks, stockKindNoteGaps, stockKindNoteRefusal, stockKindNoteWire, stockNoteRoom, stockReasonWords, type StockKindNoteValue } from '../src/utils/stockKindNote.ts'
import { movementReasonWords } from '../src/utils/movementWords.ts'

const ASKS: Array<[Parameters<typeof stockKindNoteAsks>[0], ReturnType<typeof stockKindNoteAsks>]> = [
  [{ mode: 'add' }, null],
  [{ mode: 'add', conditionTag: 'Damaged' }, null],
  [{ mode: 'remove' }, 'reason-note'],
  [{ mode: 'set', from: 6, to: 4 }, 'reason-note'],
  [{ mode: 'set', from: 6, to: 0 }, 'reason-note'],
  [{ mode: 'set', from: 6, to: 8 }, 'note'],
  [{ mode: 'set', from: 6, to: 6 }, null],
  // Set aside as damaged: it stays in the shop and becomes Broken when it is disposed of.
  [{ mode: 'remove', conditionTag: 'Damaged' }, 'note'],
  [{ mode: 'set', from: 6, to: 4, conditionTag: 'Damaged' }, 'note'],
]
for (const [change, asks] of ASKS) assert.equal(stockKindNoteAsks(change), asks, JSON.stringify(change))

const both: StockKindNoteValue = { reason: 'Expired', note: ' Two bottles ' }
assert.deepEqual(EMPTY_STOCK_KIND_NOTE, { reason: '', note: '' }, 'nothing is chosen or written for the person')
assert.deepEqual([stockKindNoteRefusal(EMPTY_STOCK_KIND_NOTE, 'reason-note'), stockKindNoteRefusal({ reason: 'Expired', note: '   ' }, 'reason-note'), stockKindNoteRefusal({ reason: '', note: 'why' }, 'reason-note'), stockKindNoteRefusal(both, 'reason-note')],
  ['stock_reason_required', 'stock_note_required', 'stock_reason_required', null], 'the first gap, in the order of the fields; spaces are no note')
assert.deepEqual([stockKindNoteRefusal(EMPTY_STOCK_KIND_NOTE, 'note'), stockKindNoteRefusal(EMPTY_STOCK_KIND_NOTE, null)], ['stock_note_required', null])
assert.equal(stockKindNoteRefusal({ reason: 'Expired', note: '\u200B \u200B' }, 'reason-note'), 'stock_note_required', 'the zero-width spaces of Khmer typing are no note either')
assert.deepEqual(stockKindNoteGaps(EMPTY_STOCK_KIND_NOTE, 'reason-note'), { reason: true, note: true }, 'both gaps are shown at once')
assert.deepEqual(stockKindNoteWire(both, 'reason-note'), { reason: 'Two bottles', stock_reason: 'Expired' }, 'the group is the server\'s to decide: it is never sent')
assert.deepEqual(stockKindNoteWire(both, 'note'), { reason: 'Two bottles' }, 'a reason chosen earlier is not sent with a change that asks for none')
assert.deepEqual(stockKindNoteWire(EMPTY_STOCK_KIND_NOTE, null), {}, 'nothing is written by itself')
assert.equal(stockKindNoteWire({ reason: '', note: 'x'.repeat(900) }, 'note').reason?.length, STOCK_NOTE_MAX)
assert.deepEqual([stockNoteRoom(''), stockNoteRoom('Expired')], [500, 491], 'the record is "Expired: note", so the reason takes its part of the room')
assert.deepEqual([[...STOCK_KINDS], [...STOCK_REASON_MARKS]], [['count', 'broken', 'lost'], ['none', 'broken', 'lost']])
console.log('PASS which change asks for Reason and Note, what is refused, and what is sent')

const packs = Object.fromEntries(['en', 'km'].map((name) => [name, JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const { en, km } = packs
const inKhmer = (key: string, fallback: string) => km[key] ?? fallback
assert.deepEqual(['Broken', 'Expired', 'Return damaged', 'Missing', 'Correction', 'Water damage', ''].map((label) => stockReasonWords(label, inKhmer)),
  [km.stock_kind_broken, km.expired, km.stock_reason_return_damaged, km.stock_reason_missing, km.stock_reason_correction, 'Water damage', ''], 'the first reasons in the reader\'s language, a shop\'s own as it was written')
assert.deepEqual(['Expired: two bottles', 'Water damage: two bottles', 'Expired two bottles'].map((text) => movementReasonWords(text, (key) => km[key])), [`${km.expired}: two bottles`, 'Water damage: two bottles', 'Expired two bottles'], 'and in a record')
assert.deepEqual([movementReasonWords('Expired: two bottles', (key) => en[key]), en.stock_reason_required, en.stock_note_required, km.stock_reason_required], ['Expired: two bottles', 'Choose a reason.', 'Write a note.', 'ជ្រើសរើសមូលហេតុ។'])

const harness = await createHarness()
const noteBox = (surface: MountedSurface) => surface.find((node) => node.tagName === 'INPUT' && propsOf(node).type === 'text', 'the note')
const red = (node: MemoryNode | undefined) => String(node?.getAttribute('class')).includes('!border-red-600')
let reasons: () => Promise<unknown> = async () => SAVED_REASONS
async function field(props: Record<string, unknown>, pack = en) {
  const state = { value: { ...EMPTY_STOCK_KIND_NOTE } as StockKindNoteValue, asks: 'reason-note', refusals: 0, entered: 0, ...props }
  const current = () => ({ ...state, tr: (key: string) => pack[key], onChange: (next: StockKindNoteValue) => { state.value = next }, onEnter: () => { state.entered += 1 } })
  const surface = await harness.mount({ component: 'components/inventory/StockKindNote.tsx', props: current(), app: {}, doubles: { 'api/inventoryTransport.ts': { getInventoryReasons: () => reasons() } } })
  await surface.settle()
  return { surface, state, draw: () => surface.render(current()) }
}
const focused = () => (document as unknown as { activeElement: unknown }).activeElement

try {
  {
    const { surface, state, draw } = await field({})
    assert.equal(reasonButton(surface)!.textContent, en.stock_reason_choose, 'nothing is chosen at first')
    assert.deepEqual(await offeredReasons(surface), ['Broken', 'Correction', 'Missing', 'Water damage'], 'the saved reasons for stock, and no other list')
    assert.equal(surface.findAll((node) => propsOf(node).type === 'radio').length, 0, 'the row Count, Broken, Lost is gone')
    assert.equal(surface.findAll((node) => node.getAttribute('data-required-mark') !== null).length, 2, 'both carry the red star')
    assert.deepEqual([red(reasonButton(surface)), red(noteBox(surface)), surface.text().includes(en.stock_reason_required)], [false, false, false], 'nothing is red before a save was tried')
    state.refusals = 1; await draw()
    assert.ok(red(reasonButton(surface)) && red(noteBox(surface)) && surface.text().includes(en.stock_reason_required) && surface.text().includes(en.stock_note_required), 'a refused save marks both and says what to do')
    assert.equal(focused(), reasonButton(surface), 'the first gap has the focus')
    await chooseReason(surface, 'Broken'); await draw()
    assert.deepEqual(state.value, { reason: 'Broken', note: '' })
    assert.deepEqual([red(reasonButton(surface)), surface.text().includes(en.stock_reason_required), surface.text().includes(en.stock_note_required)], [false, false, true], 'the mark goes with the gap')
    state.refusals = 2; await draw()
    assert.equal(focused(), noteBox(surface), 'refused again: now the note')
    await surface.type(noteBox(surface), 'Two broken'); await draw()
    assert.deepEqual([state.value, surface.text().includes(en.stock_note_required)], [{ reason: 'Broken', note: 'Two broken' }, false])
    await surface.call(noteBox(surface), 'onKeyDown', [{ key: 'Enter', preventDefault() {}, nativeEvent: {} }])
    await surface.call(noteBox(surface), 'onKeyDown', [{ key: 'Enter', preventDefault() {}, nativeEvent: { isComposing: true } }])
    assert.equal(state.entered, 1, 'Enter goes on, but not the Enter that ends a Khmer or Chinese word')
    assert.equal(noteBox(surface).getAttribute('data-scan-guard'), 'true', 'a barcode scanned into the note goes to the search')
    await surface.unmount()
  }
  {
    const { surface } = await field({}, km)
    assert.deepEqual(await offeredReasons(surface), [km.stock_kind_broken, km.stock_reason_correction, km.stock_reason_missing, 'Water damage'])
    await surface.unmount()
  }
  {
    let reads = 0
    reasons = async () => { reads += 1; return SAVED_REASONS }
    const { surface } = await field({ asks: 'note', refusals: 1, above: { reason: 'Missing', note: '' } })
    assert.deepEqual([reasonButton(surface), reads], [undefined, 0], 'only the note where the reason is not a question, and no list is read')
    assert.equal(focused(), noteBox(surface))
    assert.equal(surface.findAll((node) => node.tagName === 'BUTTON').length, 0, 'a line above that has only a reason has nothing to give here')
    await surface.unmount()
    reasons = async () => SAVED_REASONS
  }
  {
    const { surface } = await field({ lossOnly: true })
    assert.deepEqual(await offeredReasons(surface), ['Broken', 'Missing', 'Water damage'], 'a merge that removes stock offers no reason that is marked as no loss')
    await surface.unmount()
  }
  {
    const { surface, state, draw } = await field({ above: { reason: 'Correction', note: 'Typed wrong last week' } })
    assert.deepEqual(state.value, EMPTY_STOCK_KIND_NOTE, 'the line above is not carried over by itself')
    await surface.click(surface.button(en.stock_same_as_above)); await draw()
    assert.deepEqual(state.value, { reason: 'Correction', note: 'Typed wrong last week' })
    assert.equal(surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === en.stock_same_as_above).length, 0, 'and the tap is gone once both are the same')
    await surface.unmount()
  }
  console.log('PASS the fields: nothing chosen at first, red only after a refused save, focus on the first gap, one tap for the line above')

  {
    // Somebody renamed the reason after it was chosen: the server refuses it, the note stays, and the list is read again.
    const { surface, state, draw } = await field({ value: { reason: 'Leaked', note: 'Two bottles' }, refusals: 1 })
    assert.deepEqual([red(reasonButton(surface)), surface.text().includes(en.stock_reason_required), propsOf(noteBox(surface)).value], [true, true, 'Two bottles'])
    reasons = async () => ({ items: [...SAVED_REASONS.items, { type: 'adjust', label: 'Leaked', counts_as: 'broken' }] })
    state.refusals = 2; await draw(); await surface.settle()
    assert.deepEqual([reasonButton(surface)!.textContent, red(reasonButton(surface))], ['Leaked', false], 'read again after a refusal')
    await surface.unmount()
    reasons = async () => SAVED_REASONS
  }
  for (const [name, answer] of [['refused', async () => { throw new Error('Not reached') }], ['no connection', async () => ({ items: [] })]] as const) {
    reasons = answer
    const { surface } = await field({})
    assert.deepEqual([surface.text().includes(en.stock_reasons_load_failed), propsOf(reasonButton(surface)!).disabled], [true, true], `${name}: said, and no empty list to open`)
    reasons = async () => SAVED_REASONS
    await surface.click(surface.button(en.try_again)); await surface.settle()
    assert.deepEqual([surface.text().includes(en.stock_reasons_load_failed), (await offeredReasons(surface)).length], [false, 4], name)
    await surface.unmount()
  }
  console.log('PASS a reason that is gone is chosen again, and a list that did not load says so')
} finally {
  await harness.close()
}
