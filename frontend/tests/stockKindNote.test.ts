// Operation (Count or Loss) and Note, asked wherever stock is lowered by hand (owner, 27 Dec 2026). The rule as a table, and the real fields mounted.
// Run: node tests/stockKindNote.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { EMPTY_STOCK_KIND_NOTE, STOCK_NOTE_MAX, readStockKind, stockKindNoteAsks, stockKindNoteGaps, stockKindNoteRefusal, stockKindNoteWire, type StockKindNoteValue } from '../src/utils/stockKindNote.ts'

const ASKS: Array<[Parameters<typeof stockKindNoteAsks>[0], ReturnType<typeof stockKindNoteAsks>]> = [
  [{ mode: 'add' }, null],
  [{ mode: 'add', conditionTag: 'Damaged' }, null],
  [{ mode: 'remove' }, 'kind-note'],
  [{ mode: 'set', from: 6, to: 4 }, 'kind-note'],
  [{ mode: 'set', from: 6, to: 0 }, 'kind-note'],
  [{ mode: 'set', from: 6, to: 8 }, 'note'],
  [{ mode: 'set', from: 6, to: 6 }, null],
  // Set aside as damaged: it stays in the shop and becomes a loss when it is disposed of.
  [{ mode: 'remove', conditionTag: 'Damaged' }, 'note'],
  [{ mode: 'set', from: 6, to: 4, conditionTag: 'Damaged' }, 'note'],
]
for (const [change, asks] of ASKS) assert.equal(stockKindNoteAsks(change), asks, JSON.stringify(change))

const both: StockKindNoteValue = { kind: 'loss', note: ' Two bottles broken ' }
assert.deepEqual(EMPTY_STOCK_KIND_NOTE, { kind: '', note: '' }, 'nothing is chosen or written for the person')
assert.deepEqual([stockKindNoteRefusal(EMPTY_STOCK_KIND_NOTE, 'kind-note'), stockKindNoteRefusal({ kind: 'count', note: '   ' }, 'kind-note'), stockKindNoteRefusal({ kind: '', note: 'why' }, 'kind-note'), stockKindNoteRefusal(both, 'kind-note')],
  ['stock_kind_required', 'stock_note_required', 'stock_kind_required', null], 'the first gap, in the order of the fields; spaces are no note')
assert.deepEqual([stockKindNoteRefusal(EMPTY_STOCK_KIND_NOTE, 'note'), stockKindNoteRefusal(EMPTY_STOCK_KIND_NOTE, null)], ['stock_note_required', null])
assert.deepEqual(stockKindNoteGaps(EMPTY_STOCK_KIND_NOTE, 'kind-note'), { kind: true, note: true }, 'both gaps are shown at once')
assert.deepEqual(stockKindNoteWire(both, 'kind-note'), { reason: 'Two bottles broken', removal_kind: 'loss' })
assert.deepEqual(stockKindNoteWire(both, 'note'), { reason: 'Two bottles broken' }, 'a kind chosen earlier is not sent with a change that asks for none')
assert.deepEqual(stockKindNoteWire(EMPTY_STOCK_KIND_NOTE, null), {}, 'nothing is written by itself')
assert.equal(stockKindNoteWire({ kind: 'count', note: 'x'.repeat(900) }, 'kind-note').reason?.length, STOCK_NOTE_MAX)
assert.deepEqual(['count', 'loss', 'Loss', 'out', null, 1].map(readStockKind), ['count', 'loss', '', '', '', ''], 'an old or foreign draft value is no choice')
console.log('PASS which change asks for Kind and Note, what is refused, and what is sent')

// The words of the design, in both packs.
const words = { en: { stock_kind: 'Operation', stock_kind_count: 'Count', stock_kind_loss: 'Loss', stock_note: 'Note', stock_kind_required: 'Choose Count or Loss.', stock_note_required: 'Write a note.' },
  km: { stock_kind: 'ប្រតិបត្តិការ', stock_kind_count: 'រាប់', stock_kind_loss: 'ខាតបង់', stock_note: 'កំណត់ចំណាំ', stock_kind_required: 'ជ្រើសរើស រាប់ ឬ ខាតបង់។', stock_note_required: 'សរសេរកំណត់ចំណាំ។' } }
const packs = Object.fromEntries(['en', 'km'].map((name) => [name, JSON.parse(readFileSync(new URL(`../src/lang/${name}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
for (const [name, expected] of Object.entries(words)) for (const [key, text] of Object.entries(expected)) assert.equal(packs[name][key], text, `${name} ${key}`)
for (const key of ['stock_note_placeholder', 'stock_same_as_above']) for (const name of ['en', 'km']) assert.ok(packs[name][key], `${name} ${key}`)

const harness = await createHarness()
const radio = (surface: MountedSurface, kind: string) => surface.find((node) => node.tagName === 'INPUT' && propsOf(node).value === kind && propsOf(node).type === 'radio', kind)
const noteBox = (surface: MountedSurface) => surface.find((node) => node.tagName === 'INPUT' && propsOf(node).type === 'text', 'the note')
const labelOf = (node: MemoryNode) => node.parentNode as MemoryNode
const red = (node: MemoryNode) => String(node.getAttribute('class')).includes('!border-red-600')
async function field(props: Record<string, unknown>) {
  const state = { value: { ...EMPTY_STOCK_KIND_NOTE } as StockKindNoteValue, asks: 'kind-note', refusals: 0, entered: 0, ...props }
  const current = () => ({ ...state, tr: (key: string) => packs.en[key], onChange: (next: StockKindNoteValue) => { state.value = next }, onEnter: () => { state.entered += 1 } })
  const surface = await harness.mount({ component: 'components/inventory/StockKindNote.tsx', props: current(), app: {}, doubles: {} })
  return { surface, state, draw: () => surface.render(current()) }
}

try {
  {
    const { surface, state, draw } = await field({})
    assert.deepEqual(['count', 'loss'].map((kind) => propsOf(radio(surface, kind)).checked), [false, false], 'nothing is chosen at first')
    assert.equal(surface.findAll((node) => node.getAttribute('data-required-mark') !== null).length, 2, 'both carry the red star')
    assert.deepEqual([red(labelOf(radio(surface, 'count'))), red(noteBox(surface)), surface.text().includes('Choose Count or Loss.')], [false, false, false], 'nothing is red before a save was tried')
    state.refusals = 1; await draw()
    assert.deepEqual(['count', 'loss'].map((kind) => red(labelOf(radio(surface, kind)))), [true, true])
    assert.ok(red(noteBox(surface)) && surface.text().includes('Choose Count or Loss.') && surface.text().includes('Write a note.'), 'a refused save marks both and says what to do')
    assert.equal((document as unknown as { activeElement: unknown }).activeElement, radio(surface, 'count'), 'the first gap has the focus')
    await surface.call(radio(surface, 'loss'), 'onChange', [{}]); await draw()
    assert.deepEqual(state.value, { kind: 'loss', note: '' })
    assert.deepEqual([red(labelOf(radio(surface, 'count'))), surface.text().includes('Choose Count or Loss.'), surface.text().includes('Write a note.')], [false, false, true], 'the mark goes with the gap')
    state.refusals = 2; await draw()
    assert.equal((document as unknown as { activeElement: unknown }).activeElement, noteBox(surface), 'refused again: now the note')
    await surface.type(noteBox(surface), 'Two broken'); await draw()
    assert.deepEqual([state.value, surface.text().includes('Write a note.')], [{ kind: 'loss', note: 'Two broken' }, false])
    await surface.call(noteBox(surface), 'onKeyDown', [{ key: 'Enter', preventDefault() {}, nativeEvent: {} }])
    await surface.call(noteBox(surface), 'onKeyDown', [{ key: 'Enter', preventDefault() {}, nativeEvent: { isComposing: true } }])
    assert.equal(state.entered, 1, 'Enter goes on, but not the Enter that ends a Khmer or Chinese word')
    assert.equal(noteBox(surface).getAttribute('data-scan-guard'), 'true', 'a barcode scanned into the note goes to the search')
    await surface.unmount()
  }
  {
    const { surface } = await field({ asks: 'note', refusals: 1 })
    assert.equal(surface.findAll((node) => propsOf(node).type === 'radio').length, 0, 'only the note where the kind is not a question')
    assert.equal((document as unknown as { activeElement: unknown }).activeElement, noteBox(surface))
    await surface.unmount()
  }
  {
    const { surface, state, draw } = await field({ above: { kind: 'count', note: 'Typed wrong last week' } })
    assert.deepEqual(state.value, EMPTY_STOCK_KIND_NOTE, 'the line above is not carried over by itself')
    await surface.click(surface.button('Same as above')); await draw()
    assert.deepEqual(state.value, { kind: 'count', note: 'Typed wrong last week' })
    assert.equal(surface.findAll((node) => node.tagName === 'BUTTON').length, 0, 'and the tap is gone once both are the same')
    await surface.unmount()
  }
  console.log('PASS the fields: nothing chosen at first, red only after a refused save, focus on the first gap, one tap for the line above')
} finally {
  await harness.close()
}
