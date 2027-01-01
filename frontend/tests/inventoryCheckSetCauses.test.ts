// Set after an approval: the products whose counter gave no reason are asked in ONE window, one line each (owner, 28 Dec 2026).
// Run: node tests/inventoryCheckSetCauses.test.ts
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { createHarness, type MemoryNode } from './mountedComponentHarness.ts'
import { pack } from './inventoryCheckTasksWorld.ts'
import { chooseReason, reasonButton, reasonsDouble } from './stockReasonPick.ts'
import type { SetCauseLine, SetCauses } from '../src/components/inventory/useSetCausesDialog.tsx'

type Ask = (lines: readonly SetCauseLine[]) => Promise<SetCauses | null>
const ssr = (import.meta as { env?: { SSR?: boolean } }).env?.SSR
const useSetCausesDialog = ssr ? (await import('../src/components/inventory/useSetCausesDialog.tsx')).useSetCausesDialog : null

export function AskingPage({ tr, give }: { tr: (key: string, fallback?: string) => string; give: (ask: Ask) => void }) {
  const { askSetCauses, setCausesDialog } = useSetCausesDialog!(tr)
  give(askSetCauses)
  return createElement('div', null, setCausesDialog)
}

if (!ssr) {
  const words = pack('en'), tr = (key: string, fallback?: string) => words[key] ?? fallback ?? key
  const line = (id: number, name: string, says = { reason: '', note: '' }, refusals = 0): SetCauseLine => ({ id, asks: 'reason-note', rows: [{ label: name, value: '9 → 3' }], says, refusals })
  const higher = (id: number, name: string): SetCauseLine => ({ id, asks: 'note', rows: [{ label: name, value: '3 → 9' }], says: { reason: '', note: '' }, refusals: 0 })
  const harness = await createHarness({})
  let ask: Ask = async () => null
  const surface = await harness.mount({ component: '../tests/inventoryCheckSetCauses.test.ts', exportName: 'AskingPage', app: {}, doubles: reasonsDouble, props: { tr, give: (next: Ask) => { ask = next } } })
  const at = (id: number) => surface.find(node => node.getAttribute('data-set-cause') === String(id), `line ${id}`)
  const noteOf = (id: number) => surface.find(node => node.tagName === 'INPUT' && node.getAttribute('type') === 'text' && at(id).contains(node), `note of ${id}`)
  const gaps = (id: number) => at(id).querySelectorAll('[data-stock-gap]').length
  const set = () => surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_set).at(-1)!
  const focused = () => (surface.body.ownerDocument as unknown as { activeElement: MemoryNode | null }).activeElement
  const open = async (lines: SetCauseLine[]) => { let answer: SetCauses | null | undefined; void ask(lines).then(value => { answer = value }); await surface.waitFor(() => surface.findAll(node => node.getAttribute('data-set-causes') !== null).length === 1, 'the window'); await surface.waitFor(() => !/loading/i.test(reasonButton(surface, at(lines[0].id))?.textContent ?? 'loading'), 'the reasons'); return () => answer }

  let answer = await open([line(1, 'Tea', { reason: '', note: 'Box empty' }), line(2, 'Rice'), line(3, 'Corn')])
  assert.deepEqual([1, 2, 3].map(gaps), [0, 0, 0], 'nothing is red before a press')
  await surface.click(set())
  assert.equal(answer(), undefined, 'nothing goes with a line unexplained')
  assert.deepEqual([1, 2, 3].map(gaps), [1, 2, 2]); assert.ok(focused() === reasonButton(surface, at(1)), 'the cursor is in the first gap')
  await chooseReason(surface, 'Missing', at(1))
  await surface.click(surface.find(node => node.getAttribute('data-set-cause-use-for-others') !== null, 'one reason for the others'))
  await surface.type(noteOf(3), 'Bag torn')
  await surface.click(set())
  assert.deepEqual([...answer()!], [[1, { reason: 'Missing', note: 'Box empty' }], [2, { reason: 'Missing', note: 'Box empty' }], [3, { reason: 'Missing', note: 'Bag torn' }]])
  assert.equal(surface.findAll(node => node.getAttribute('data-set-causes') !== null).length, 0, 'the window closes')

  // A reason the server refused is red as the window opens, with the note kept.
  answer = await open([line(4, 'Milk', { reason: 'Rats', note: 'Bag open' }, 1)])
  assert.equal(gaps(4), 1); assert.equal((noteOf(4) as unknown as { value: string }).value, 'Bag open')
  await surface.click(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.cancel).at(-1)!)
  assert.equal(answer(), null, 'going back answers nothing')

  // A figure that goes up asks the note alone; the note of a lowered line serves it too, the reason does not.
  answer = await open([line(5, 'Salt'), higher(6, 'Oil')])
  assert.equal(reasonButton(surface, at(6)), undefined)
  await surface.click(set())
  assert.deepEqual([5, 6].map(gaps), [2, 1])
  await chooseReason(surface, 'Missing', at(5)); await surface.type(noteOf(5), 'Counted twice')
  await surface.click(surface.find(node => node.getAttribute('data-set-cause-use-for-others') !== null, 'one note for the others'))
  await surface.click(set())
  assert.deepEqual([...answer()!], [[5, { reason: 'Missing', note: 'Counted twice' }], [6, { reason: '', note: 'Counted twice' }]])
  await surface.unmount()
  await harness.close()
  console.log('PASS one window for the reasons of a Set after an approval: one line each, one reason for the others, a refused one red')
}
