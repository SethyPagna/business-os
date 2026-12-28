// a124 (owner, 10 Dec 2026): every submitted count waits for approval; the approver sees every counted figure before approving, and is offered Set after.
// Run: node tests/inventoryCheckCountApprove.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { InventoryCheckSessionItem, InventoryCheckStockDifference } from '../src/api/inventoryChecksTransport.ts'
import { approveFiguresReview, figuresFromCounted, figuresFromItems, figuresFromUnits } from '../src/components/inventory/inventoryCheckTaskApproval.ts'
import { approveThenOfferSubject, type ApproveSubject } from '../src/components/inventory/inventoryCheckTaskApproveFlow.ts'
import type { ConfirmRequest } from '../src/components/shared/useConfirmDialog.tsx'

const t = () => undefined
const tr = (_key: string, fallback: string) => fallback
const head = { title: 'Approve this count?', message: '10/12/2026 · Main', note: 'Approving does not change stock.', confirmLabel: 'Approve' }
const item = (product_id: number, name: string, counted: number | null, baseline: number | null, state: 'done' | 'issue' | 'unstarted', superseded = false) =>
  ({ product_id, counted_quantity: counted, baseline_quantity: baseline, state, superseded, product_snapshot: { id: product_id, name } }) as unknown as InventoryCheckSessionItem

const unitOf = (over: Partial<InventoryCheckStockDifference> & { differs: boolean }) => ({ product_id: 1, name: 'Soap', scope: 'lot', batch_id: 5, received_at: '2026-11-01', counted: 4, stock_now: 6, seen: 6, counted_at: null, moved_since_count: false, ...over }) as InventoryCheckStockDifference & { differs: boolean }

{ // a count (units read with all=1): differing lines first, then matching ones; every line is listed, none is cut; stock is the stock NOW
  const many = Array.from({ length: 40 }, (_, index) => unitOf({ product_id: index + 1, name: `P${index + 1}`, scope: 'branch', batch_id: null, received_at: null, counted: 5, stock_now: 5, differs: false }))
  many.push(unitOf({ product_id: 99, name: 'Odd', scope: 'branch', batch_id: null, received_at: null, counted: 2, stock_now: 9, differs: true }))
  const review = approveFiguresReview(t, head, figuresFromUnits(t, many), 'Main', true)
  assert.equal(review.items.length, 1 + 1 + 41, 'a summary row, the branch row and every counted line')
  assert.equal(review.items[0].label, '41 counted · 1 differ')
  assert.deepEqual(review.items[1], { label: 'Branch', value: 'Main' }, 'the branch row is there')
  assert.deepEqual(review.items[2], { label: 'Odd · Branch total', value: 'Counted 2 · Now 9' }, 'the differing line comes first, against the stock now')
  assert.deepEqual(review.items[3], { label: 'P1 · Branch total', value: 'Counted 5 · Now 5' })
  assert.ok(!review.items.some(row => /more/.test(String(row.label))), 'no "and N more" row')
}
{ // a line whose stock moved since the count carries the mark and is not in the differ total (the second step will not set it)
  const review = approveFiguresReview(t, head, figuresFromUnits(t, [unitOf({ differs: true, moved_since_count: true }), unitOf({ product_id: 2, name: 'Cream', scope: 'branch', batch_id: null, received_at: null, differs: true })]), 'Main', true)
  assert.equal(review.items[0].label, '2 counted · 1 differ', 'the summary agrees with what the second step will offer')
  assert.equal(review.items[2].value, 'Counted 4 · Now 6', 'the settable line first')
  assert.equal(review.items[3].value, 'Counted 4 · Now 6 · Stock changed: count again', 'the moved line carries the mark')
}
{ // a replaced line says so; without the stock field only the counted figure shows and nothing says "differ"
  const replaced = approveFiguresReview(t, head, figuresFromItems([item(1, 'A', 3, 3, 'done', true), item(2, 'B', null, null, 'unstarted'), item(3, 'C', 4, 4, 'done', false)], true), 'Main', false)
  assert.equal(replaced.items.length, 3, 'summary, branch and the one replaced line')
  assert.equal(replaced.items[2].value, 'Counted 3 · A newer count exists')
  const blind = approveFiguresReview(t, head, figuresFromItems([item(1, 'A', 3, 8, 'issue')]), 'Main', false)
  assert.equal(blind.items[0].label, '1 counted', 'no "differ" figure without the stock field')
  assert.equal(blind.items[2].value, 'Counted 3', 'no stock figure without the stock field')
}
{ // a task: units become lines, lots carry their received date
  const figures = figuresFromUnits(t, [unitOf({ differs: false, counted: 6 }), unitOf({ differs: true })])
  assert.equal(figures.length, 2)
  assert.match(figures[0].name, /^Soap · /)
  const review = approveFiguresReview(t, head, figures, 'Main', true)
  assert.equal(review.items[0].label, '2 counted · 1 differ')
  assert.equal(review.items[2].value, 'Counted 4 · Now 6', 'the differing unit is first')
}

{ // a task approver without the stock field: counted figures only, no summary of differences, no stock
  const figures = figuresFromCounted(t, [{ product_id: 1, name: 'Soap', scope: 'lot', received_at: '2026-11-01', counted: 4 }, { product_id: 2, name: 'Cream', scope: 'branch', counted: 0 }])
  const review = approveFiguresReview(t, head, figures, 'Main', false)
  assert.equal(review.items[0].label, '2 counted')
  assert.deepEqual(review.items.slice(1).map(row => row.value), ['Main', 'Counted 4', 'Counted 0'])
  assert.ok(!JSON.stringify(review).includes('Stock'))
}

type Differences = InventoryCheckStockDifference[]
const lot = (product_id: number, counted: number, stock_now: number): InventoryCheckStockDifference =>
  ({ product_id, name: `P${product_id}`, scope: 'lot', batch_id: 70 + product_id, received_at: '2026-11-01', counted, stock_now, seen: stock_now, counted_at: '2026-12-10T01:00:00Z', moved_since_count: false })
function run(differences: Differences | null, over: { canSet?: boolean; confirms?: boolean[]; approved?: boolean } = {}) {
  const log = { approvals: 0, asks: [] as ConfirmRequest[], sets: [] as unknown[], notes: [] as string[] }
  const subject: ApproveSubject = {
    id: 'count-1',
    review: async () => approveFiguresReview(t, head, [], 'Main', true),
    approve: async () => { log.approvals += 1; return over.approved === false ? { kind: 'cancelled' } : { kind: 'done', result: null } },
    read: async () => ({ differences, branchId: 7 }),
    approvedText: 'Count approved',
  }
  const confirms = over.confirms ?? [true]
  const result = approveThenOfferSubject(subject, {
    branchName: 'Main', t, tr, canSet: over.canSet ?? true, current: () => true,
    askToConfirm: async request => { log.asks.push(request); return confirms[Math.min(log.asks.length - 1, confirms.length - 1)] },
    setStock: async body => { log.sets.push(body); return {} },
    // These units carry no counter's reason, so it is asked.
    askCauses: async lines => new Map(lines.map(line => [line.id, { reason: 'Correction', note: 'Recount' }])),
    notify: message => { log.notes.push(message) },
  })
  return { log, result }
}

{ // every line matches: approved, nothing offered, one toast says so
  const { log, result } = run([])
  assert.equal((await result).kind, 'done')
  assert.deepEqual(log.notes, ['Approved. Nothing to set.']); assert.equal(log.asks.length, 0); assert.equal(log.sets.length, 0)
}
{ // the units read gave nothing because the viewer has no stock field: the toast says approved, never "Nothing to set"
  const { log, result } = run(null)
  assert.equal((await result).kind, 'done')
  assert.deepEqual(log.notes, ['Count approved']); assert.equal(log.asks.length, 0); assert.equal(log.sets.length, 0)
}
{ // a differing line: approved, then asked again, then one Set with the lot
  const { log, result } = run([lot(1, 4, 6)])
  await result
  assert.equal(log.notes[0], 'Count approved'); assert.deepEqual(log.asks.map(ask => ask.title), ['Set stock to these counts?'])
  assert.equal(log.sets.length, 1)
  assert.deepEqual(log.sets[0] && { productId: (log.sets[0] as { productId: number }).productId, batchId: (log.sets[0] as { batchId: number }).batchId, quantity: (log.sets[0] as { quantity: number }).quantity }, { productId: 1, batchId: 71, quantity: 4 })
}
{ // declining the second step leaves the count approved and stock unchanged
  const { log, result } = run([lot(1, 4, 6)], { confirms: [false] })
  assert.equal((await result).kind, 'done'); assert.equal(log.approvals, 1); assert.equal(log.sets.length, 0)
}
{ // without the Set permission the second step does not exist
  const { log, result } = run([lot(1, 4, 6)], { canSet: false })
  await result
  assert.deepEqual(log.notes, ['Count approved']); assert.equal(log.asks.length, 0)
}
{ // a cancelled first dialog approves nothing and says nothing
  const { log, result } = run([lot(1, 4, 6)], { approved: false })
  assert.equal((await result).kind, 'cancelled'); assert.deepEqual(log.notes, []); assert.equal(log.asks.length, 0)
}

{ // units the review already read are offered without a second read; pressing Set reads once, and a changed answer shows the dialog again and sends nothing
  const counts = { reads: 0 }
  const answers: Differences[] = [[lot(1, 5, 6)], [lot(1, 5, 6)]]
  const asks: ConfirmRequest[] = []
  const sets: unknown[] = []
  const subject: ApproveSubject = {
    id: 'count-1',
    review: async () => approveFiguresReview(t, head, [], 'Main', true),
    approve: async () => ({ kind: 'done', result: null }),
    read: async () => ({ differences: answers[counts.reads++] ?? answers[0], branchId: 7 }),
    held: () => ({ differences: [lot(1, 4, 6)], branchId: 7 }),
    approvedText: 'Count approved',
  }
  const outcome = await approveThenOfferSubject(subject, {
    branchName: 'Main', t, tr, canSet: true, current: () => true,
    askToConfirm: async request => { asks.push(request); return asks.length === 1 },
    setStock: async body => { sets.push(body); return {} },
    askCauses: async () => null,
    notify: () => undefined,
  })
  assert.equal(outcome.kind, 'done')
  assert.equal(counts.reads, 1, 'the offer used what the review read; only pressing Set read again')
  assert.equal(asks.length, 2, 'the figures changed between the review and the press (4 counted, then 5): the dialog is shown again')
  assert.equal(sets.length, 0, 'and nothing is sent on a changed answer')
}
{ // no held units (the review read none): the Set step reads them itself, as before
  const { log, result } = run([lot(1, 4, 6)])
  await result
  assert.equal(log.sets.length, 1)
}

// the page and the strings
const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const read = (file: string) => fs.readFileSync(`${root}${file}`, 'utf8')
const page = read('src/components/inventory/InventoryChecksPage.tsx')
assert.match(page, /tr\('inventory_check_submitted_waiting', 'Counts submitted\. Waiting for approval\.'\)/, 'Submit says the count waits')
assert.match(page, /session\.review\.state === 'waiting' && session\.review\.can_approve/, 'only a waiting count shows Approve, only to an approver')
assert.match(page, /!session\.review\.task_open/, 'a count of an open task has no second Approve: the task decides it')
const list = read('src/components/inventory/InventoryCheckSessionsList.tsx')
assert.match(list, /item\.review && !item\.review\.task_open/, 'a task-open submission shows no second chip')
const en = JSON.parse(read('src/lang/en.json')), km = JSON.parse(read('src/lang/km.json'))
for (const key of ['inventory_check_submitted_waiting', 'inventory_check_count_approve_review_title', 'inventory_check_count_approve_note', 'inventory_check_count_approved', 'inventory_check_approved_nothing_to_set', 'inventory_check_figures_summary', 'inventory_check_figures_summary_plain', 'inventory_check_figures_counted', 'inventory_check_figures_line', 'inventory_check_figures_newer', 'inventory_check_error_count_not_waiting', 'inventory_check_error_task_open', 'inventory_check_error_task_products_only']) {
  assert.ok(typeof en[key] === 'string' && typeof km[key] === 'string', `${key} is in both packs`)
  assert.deepEqual(en[key].match(/\{\w+\}/g) ?? [], km[key].match(/\{\w+\}/g) ?? [], `${key} keeps the same placeholders in both packs`)
}
console.log('PASS count approval: figures dialog (count and task), Set offer, no-op toast, page wiring, both packs')
