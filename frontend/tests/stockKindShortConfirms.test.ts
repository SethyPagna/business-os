// The short confirms that take stock away: Set No Stock, a merge that removes stock, and damaged stock that goes (owner, A263 and A274, 28 Dec 2026).
// The stock window has its own test (stockSessionKindNote), the lowered stock-in line too (stockInLineEdit).
// Run: node tests/stockKindShortConfirms.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement, useState } from 'react'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'
import { chooseReason, offeredReasons, reasonButton, reasonsDouble } from './stockReasonPick.ts'

const ssr = (import.meta as { env?: { SSR?: boolean } }).env?.SSR
let useStockKindNoteDialog: typeof import('../src/components/inventory/useStockKindNoteDialog.tsx').useStockKindNoteDialog
let StockKindNote: unknown, ResolveModal: unknown
if (ssr) {
  ({ useStockKindNoteDialog } = await import('../src/components/inventory/useStockKindNoteDialog.tsx'))
  StockKindNote = (await import('../src/components/inventory/StockKindNote.tsx')).default
  ResolveModal = (await import('../src/components/shared/ResolveModal.tsx')).default
}

export function AskingPage({ tr, initial }: { tr: (key: string, fallback?: string) => string; initial?: Words }) {
  const { askStockKindNote, stockKindNoteDialog } = useStockKindNoteDialog(tr)
  const [answer, setAnswer] = useState('not asked')
  const ask = () => { void askStockKindNote({ title: 'Set No Stock', items: [{ label: 'Quantity', value: '14 → 0' }], confirmLabel: 'Set No Stock now', initial }).then((given) => setAnswer(JSON.stringify(given))) }
  return createElement('div', null, createElement('button', { onClick: ask }, 'Ask'), createElement('output', { 'data-answer': '' }, answer), stockKindNoteDialog)
}

type Words = { reason: string; note: string }
export function ResolvingPage({ tr, written }: { tr: (key: string, fallback?: string) => string; written: unknown[] }) {
  const [adapter] = useState(() => ({
    load: async () => ({}), initialSelection: () => ({ selection: {}, columns: {} }), isStale: () => false,
    columns: () => ['1', '2'].map((id) => ({ id, title: `Serum ${id}`, disposition: 'include', dispositions: ['include'] })),
    rows: () => [{ key: 'stock', label: 'Stock', kind: 'computed', cells: { 1: { text: '3' }, 2: { text: '4' } }, final: { text: '3' }, identical: false }],
    review: async () => ({ changes: [], token: { request: 'frozen' }, undoable: true, question: {
      initial: { reason: '', note: '' }, missing: (value: unknown) => !(value as Words).reason || !(value as Words).note, answered: (token: object, value: unknown) => ({ ...token, words: value }),
      render: (props: object) => createElement(StockKindNote as never, { ...props, asks: 'reason-note', lossOnly: true, tr } as never),
    } }),
    apply: async (token: unknown) => { written.push(token); return { after: [], done: 1, total: 1 } },
  }))
  return createElement(ResolveModal as never, { title: 'Serum', adapter, onClose() {} })
}

if (!ssr) {
  const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
  const tr = (key: string, fallback?: string) => en[key] ?? fallback ?? key
  const harness = await createHarness()
  const app = { user: { id: 3, username: 'fixture', role_code: 'admin' }, t: (key: string) => en[key] ?? key, can: () => true, notify() {}, usdSymbol: '$', exchangeRate: 4100 }
  const LOSSES = ['Broken', 'Missing', 'Water damage']
  const note = (surface: MountedSurface): MemoryNode => surface.find((node) => node.tagName === 'INPUT' && propsOf(node).placeholder === en.stock_note_placeholder, 'the note')
  const answered = (surface: MountedSurface) => surface.find((node) => node.getAttribute('data-answer') !== null, 'the answer').textContent
  const says = (surface: MountedSurface, key: string) => surface.text().includes(en[key])

  try {
    {
      const surface = await harness.mount({ component: '../tests/stockKindShortConfirms.test.ts', exportName: 'AskingPage', props: { tr }, app, doubles: reasonsDouble })
      await surface.click(surface.button('Ask'))
      assert.deepEqual(await offeredReasons(surface), ['Broken', 'Correction', 'Missing', 'Water damage'], 'every saved reason')
      assert.equal(reasonButton(surface)!.textContent, en.stock_reason_choose, 'nothing chosen')
      assert.ok(surface.text().includes('14 → 0'), 'what leaves is said')
      await surface.click(surface.button('Set No Stock now'))
      assert.deepEqual([answered(surface), says(surface, 'stock_reason_required'), says(surface, 'stock_note_required')], ['not asked', true, true], 'nothing goes on without the two')
      await chooseReason(surface, 'Missing'); await surface.type(note(surface), 'Not on the shelf')
      await surface.click(surface.button('Set No Stock now'))
      assert.equal(answered(surface), JSON.stringify({ reason: 'Missing', note: 'Not on the shelf' }))
      assert.equal(reasonButton(surface), undefined, 'the question is gone')
      await surface.click(surface.button('Ask'))
      assert.equal(propsOf(note(surface)).value, '', 'the next question starts empty')
      await surface.type(note(surface), 'x'.repeat(500)); await chooseReason(surface, 'Water damage')
      assert.equal(String(propsOf(note(surface)).value).length, 500 - 'Water damage: '.length, 'a full note makes room for the reason in the same record, where the person sees it')
      await surface.click(surface.button('Cancel'))
      assert.equal(answered(surface), 'null', 'going back answers nothing')
      await surface.unmount()
    }
    {
      const surface = await harness.mount({ component: '../tests/stockKindShortConfirms.test.ts', exportName: 'AskingPage', props: { tr, initial: { reason: 'Missing', note: 'Not on the shelf' } }, app, doubles: reasonsDouble })
      await surface.click(surface.button('Ask'))
      await surface.click(surface.button('Set No Stock now'))
      assert.equal(answered(surface), JSON.stringify({ reason: 'Missing', note: 'Not on the shelf' }), 'an unanswered request comes back with its own words')
      await surface.unmount()
    }
    console.log('PASS Set No Stock asks Reason and Note, and goes on only with both')

    {
      const given: unknown[][] = []
      const surface = await harness.mount({
        component: 'components/products/MergeStockChoiceDialog.tsx', app: { ...app, user: { id: 4, username: 'cashier', role_code: 'cashier', role_permissions: {} } }, doubles: reasonsDouble,
        props: { t: app.t, keeperName: 'Serum', discardedName: 'Serum 30', needsChoice: true, working: false, onClose() {}, onConfirm: (...answer: unknown[]) => { given.push(answer) },
          impact: { productId: 8, totalQuantity: 4, lotCount: 1, branches: [{ branchId: 1, branchName: 'Main branch', quantity: 4, lotCount: 1 }] } },
      })
      const pick = (label: string) => surface.call(surface.find((node) => propsOf(node).name === 'merge-stock-choice' && String((node.parentNode as MemoryNode).textContent).includes(label), label), 'onChange', [{}])
      assert.equal(reasonButton(surface), undefined, 'not before the stock is to be removed')
      await pick(en.merge_stock_choice_write_off)
      assert.deepEqual(await offeredReasons(surface), LOSSES, 'stock a merge removes is a loss: a reason marked as no loss is not offered')
      await surface.click(surface.button(/^Remove$/))
      assert.deepEqual([given.length, says(surface, 'stock_reason_required'), says(surface, 'stock_note_required')], [0, true, true])
      await chooseReason(surface, 'Broken'); await surface.type(note(surface), 'Leaked in the box')
      await surface.click(surface.button(/^Remove$/))
      assert.deepEqual(given, [['write_off', undefined, { reason: 'Leaked in the box', stock_reason: 'Broken' }]])
      await pick(en.merge_stock_choice_merge)
      assert.equal(reasonButton(surface), undefined)
      await surface.click(surface.button(/^Merge$/))
      assert.deepEqual(given[1], ['merge', undefined, undefined], 'stock that moves to the kept product says neither')
      await surface.unmount()
      const hook = readFileSync(new URL('../src/components/products/useMergeStockChoice.tsx', import.meta.url), 'utf8')
      assert.match(hook, /mergePossiblySameProducts\(keeper\.id, other\.id, answer\.choice, undefined, answer\.costReview, answer\.removal\)/, 'and the words go out with the merge')
    }
    console.log('PASS a merge that removes stock asks the reason of a loss and a note')

    {
      // The resolve window with an adapter whose review asks the two fields, as the product one does (productResolveAdapter.test.ts).
      const written: unknown[] = []
      const surface = await harness.mount({ component: '../tests/stockKindShortConfirms.test.ts', exportName: 'ResolvingPage', props: { tr, written }, app, doubles: reasonsDouble })
      await surface.waitFor(() => surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === en.resolve).length === 1, 'the grid')
      const review = async () => { await surface.click(surface.button(en.resolve)); await surface.waitFor(() => surface.text().includes(en.resolve_confirm_title), 'the review') }
      const write = () => surface.click(surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent === en.resolve).at(-1)!)
      await review()
      assert.deepEqual(await offeredReasons(surface), LOSSES)
      await write()
      assert.deepEqual([written.length, says(surface, 'stock_reason_required')], [0, true], 'nothing is written without them')
      await chooseReason(surface, 'Missing'); await surface.type(note(surface), 'Not found')
      await surface.click(surface.button(en.back))
      await review()
      assert.equal(propsOf(note(surface)).value, 'Not found', 'Back and review again keeps the words')
      await write()
      await surface.waitFor(() => written.length === 1, 'the write')
      assert.deepEqual(written, [{ request: 'frozen', words: { reason: 'Missing', note: 'Not found' } }])
      await surface.unmount()
      const tab = readFileSync(new URL('../src/components/products/ProductDuplicatesTab.tsx', import.meta.url), 'utf8')
      assert.match(tab, /removalFields: \(fields\) => <StockKindNote \{\.\.\.fields\} asks="reason-note" lossOnly /, 'the Duplicates tab gives the product adapter the shared fields')
    }
    console.log('PASS Resolve asks them beside its review, and keeps them over Back')

    {
      const sent: Array<Record<string, unknown>> = [], notices: string[] = []
      const surface = await harness.mount({
        component: 'components/products/TaggedStockRows.tsx', exportName: 'TaggedStockActionModal', app,
        doubles: { 'api/damagedLotsTransport.ts': { disposeTaggedLot: async (body: Record<string, unknown>) => { sent.push(body) }, restoreTaggedLot: async (body: Record<string, unknown>) => { sent.push(body) } } },
        props: { action: { kind: 'dispose', row: { product_id: 7, product_name: 'Serum', branch_id: 1, branch_name: 'Main branch', condition_tag: 'Damaged', quantity: 3 } }, tr, notify: (text: string) => { notices.push(text) }, onClose() {}, onDone() {} },
      })
      assert.equal(reasonButton(surface), undefined, 'damaged stock that goes is Broken, which is not asked')
      await surface.click(surface.button('Remove entirely'))
      assert.deepEqual([sent.length, says(surface, 'stock_note_required'), notices], [0, true, []], 'refused beside the field, not in a message over the page')
      await surface.type(note(surface), 'Thrown away')
      await surface.click(surface.button('Remove entirely'), { until: () => sent.length === 1 })
      assert.deepEqual([sent[0].reason, sent[0].quantity, 'stock_reason' in sent[0]], ['Thrown away', 3, false])
      await surface.unmount()
    }
    console.log('PASS damaged stock that goes asks only a note')
  } finally {
    await harness.close()
  }
}
