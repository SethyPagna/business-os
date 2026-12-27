// The short confirms that take stock away: Set No Stock, a merge that removes stock, and damaged stock that goes (owner, A258 and A263, 27 Dec 2026).
// The stock window has its own test (stockSessionKindNote), the lowered stock-in line too (stockInLineEdit).
// Run: node tests/stockKindShortConfirms.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement, useState } from 'react'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const ssr = (import.meta as { env?: { SSR?: boolean } }).env?.SSR
let useStockKindNoteDialog: typeof import('../src/components/inventory/useStockKindNoteDialog.tsx').useStockKindNoteDialog
if (ssr) ({ useStockKindNoteDialog } = await import('../src/components/inventory/useStockKindNoteDialog.tsx'))

export function AskingPage({ tr, initial }: { tr: (key: string, fallback?: string) => string; initial?: { kind: 'lost'; note: string } }) {
  const { askStockKindNote, stockKindNoteDialog } = useStockKindNoteDialog(tr)
  const [answer, setAnswer] = useState('not asked')
  const ask = () => { void askStockKindNote({ title: 'Set No Stock', items: [{ label: 'Quantity', value: '14 → 0' }], confirmLabel: 'Set No Stock now', initial }).then((given) => setAnswer(JSON.stringify(given))) }
  return createElement('div', null, createElement('button', { onClick: ask }, 'Ask'), createElement('output', { 'data-answer': '' }, answer), stockKindNoteDialog)
}

if (!ssr) {
  const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
  const tr = (key: string, fallback?: string) => en[key] ?? fallback ?? key
  const harness = await createHarness()
  const app = { user: { id: 3, username: 'fixture', role_code: 'admin' }, t: (key: string) => en[key] ?? key, can: () => true, notify() {}, usdSymbol: '$', exchangeRate: 4100 }
  const kinds = (surface: MountedSurface) => surface.findAll((node) => propsOf(node).type === 'radio' && ['count', 'broken', 'lost'].includes(String(propsOf(node).value))).map((node) => propsOf(node).value)
  const choose = (surface: MountedSurface, kind: string) => surface.call(surface.find((node) => propsOf(node).type === 'radio' && propsOf(node).value === kind, kind), 'onChange', [{}])
  const note = (surface: MountedSurface): MemoryNode => surface.find((node) => node.tagName === 'INPUT' && propsOf(node).placeholder === en.stock_note_placeholder, 'the note')
  const answered = (surface: MountedSurface) => surface.find((node) => node.getAttribute('data-answer') !== null, 'the answer').textContent
  const says = (surface: MountedSurface, key: string) => surface.text().includes(en[key])

  try {
    {
      const surface = await harness.mount({ component: '../tests/stockKindShortConfirms.test.ts', exportName: 'AskingPage', props: { tr }, app, doubles: {} })
      await surface.click(surface.button('Ask'))
      assert.deepEqual(kinds(surface), ['count', 'broken', 'lost'], 'all three, nothing chosen')
      assert.ok(surface.text().includes('14 → 0'), 'what leaves is said')
      await surface.click(surface.button('Set No Stock now'))
      assert.deepEqual([answered(surface), says(surface, 'stock_kind_required'), says(surface, 'stock_note_required')], ['not asked', true, true], 'nothing goes on without the two')
      await choose(surface, 'lost'); await surface.type(note(surface), 'Not on the shelf')
      await surface.click(surface.button('Set No Stock now'))
      assert.equal(answered(surface), JSON.stringify({ kind: 'lost', note: 'Not on the shelf' }))
      assert.equal(kinds(surface).length, 0, 'the question is gone')
      await surface.click(surface.button('Ask'))
      assert.equal(propsOf(note(surface)).value, '', 'the next question starts empty')
      await surface.click(surface.button('Cancel'))
      assert.equal(answered(surface), 'null', 'going back answers nothing')
      await surface.unmount()
    }
    {
      const surface = await harness.mount({ component: '../tests/stockKindShortConfirms.test.ts', exportName: 'AskingPage', props: { tr, initial: { kind: 'lost', note: 'Not on the shelf' } }, app, doubles: {} })
      await surface.click(surface.button('Ask'))
      await surface.click(surface.button('Set No Stock now'))
      assert.equal(answered(surface), JSON.stringify({ kind: 'lost', note: 'Not on the shelf' }), 'an unanswered request comes back with its own words')
      await surface.unmount()
    }
    console.log('PASS Set No Stock asks Operation and Note, and goes on only with both')

    {
      const given: unknown[][] = []
      const surface = await harness.mount({
        component: 'components/products/MergeStockChoiceDialog.tsx', app: { ...app, user: { id: 4, username: 'cashier', role_code: 'cashier', role_permissions: {} } }, doubles: {},
        props: { t: app.t, keeperName: 'Serum', discardedName: 'Serum 30', needsChoice: true, working: false, onClose() {}, onConfirm: (...answer: unknown[]) => { given.push(answer) },
          impact: { productId: 8, totalQuantity: 4, lotCount: 1, branches: [{ branchId: 1, branchName: 'Main branch', quantity: 4, lotCount: 1 }] } },
      })
      const pick = (label: string) => surface.call(surface.find((node) => propsOf(node).name === 'merge-stock-choice' && String((node.parentNode as MemoryNode).textContent).includes(label), label), 'onChange', [{}])
      assert.deepEqual(kinds(surface), [], 'not before the stock is to be removed')
      await pick(en.merge_stock_choice_write_off)
      assert.deepEqual(kinds(surface), ['broken', 'lost'], 'stock a merge removes is a loss: a count is not offered')
      await surface.click(surface.button(/^Remove$/))
      assert.deepEqual([given.length, says(surface, 'stock_kind_required_loss'), says(surface, 'stock_note_required')], [0, true, true])
      await choose(surface, 'broken'); await surface.type(note(surface), 'Leaked in the box')
      await surface.click(surface.button(/^Remove$/))
      assert.deepEqual(given, [['write_off', undefined, { reason: 'Leaked in the box', removal_kind: 'broken' }]])
      await pick(en.merge_stock_choice_merge)
      assert.deepEqual(kinds(surface), [])
      await surface.click(surface.button(/^Merge$/))
      assert.deepEqual(given[1], ['merge', undefined, undefined], 'stock that moves to the kept product says neither')
      await surface.unmount()
      const hook = readFileSync(new URL('../src/components/products/useMergeStockChoice.tsx', import.meta.url), 'utf8')
      assert.match(hook, /mergePossiblySameProducts\(keeper\.id, other\.id, answer\.choice, undefined, answer\.costReview, answer\.removal\)/, 'and the words go out with the merge')
    }
    console.log('PASS a merge that removes stock asks Broken or Lost and a note')

    {
      const sent: Array<Record<string, unknown>> = [], notices: string[] = []
      const surface = await harness.mount({
        component: 'components/products/TaggedStockRows.tsx', exportName: 'TaggedStockActionModal', app,
        doubles: { 'api/damagedLotsTransport.ts': { disposeTaggedLot: async (body: Record<string, unknown>) => { sent.push(body) }, restoreTaggedLot: async (body: Record<string, unknown>) => { sent.push(body) } } },
        props: { action: { kind: 'dispose', row: { product_id: 7, product_name: 'Serum', branch_id: 1, branch_name: 'Main branch', condition_tag: 'Damaged', quantity: 3 } }, tr, notify: (text: string) => { notices.push(text) }, onClose() {}, onDone() {} },
      })
      assert.deepEqual(kinds(surface), [], 'damaged stock that goes is Broken, which is not asked')
      await surface.click(surface.button('Remove entirely'))
      assert.deepEqual([sent.length, says(surface, 'stock_note_required'), notices], [0, true, []], 'refused beside the field, not in a message over the page')
      await surface.type(note(surface), 'Thrown away')
      await surface.click(surface.button('Remove entirely'), { until: () => sent.length === 1 })
      assert.deepEqual([sent[0].reason, sent[0].quantity, 'removal_kind' in sent[0]], ['Thrown away', 3, false])
      await surface.unmount()
    }
    console.log('PASS damaged stock that goes asks only a note')
  } finally {
    await harness.close()
  }
}
