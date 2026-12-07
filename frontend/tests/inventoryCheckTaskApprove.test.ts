// D5 + D6 (owner, 4 Dec 2026): a fully counted task waits for approval; Approve closes it and moves no stock; the screen then asks AGAIN before setting stock.
// Run: node tests/inventoryCheckTaskApprove.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { InventoryCheckTask, InventoryCheckTaskDetails } from '../src/api/inventoryChecksTransport.ts'
import { isWaitingForApproval, SET_REVIEW_ROWS, taskStateChip, stockSetBody, stockSetResultText, stockSetReview } from '../src/components/inventory/inventoryCheckTaskApproval.ts'
import { taskSubmitOutcome } from '../src/components/inventory/inventoryCheckTaskText.ts'
import { approveThenOfferSet, type ApproveFlowDeps } from '../src/components/inventory/inventoryCheckTaskApproveFlow.ts'

const t = () => undefined
const tr = (_key: string, fallback: string) => fallback
const task = { id: 'task-1', task_no: 4, title: 'Shelf A', issued_at: '2026-12-01T01:00:00Z', selection: null, total: 3, done: 3, status: 'open', approval_state: 'waiting', can_approve: true } as unknown as InventoryCheckTask
const line = (product_id: number, name: string, counted: number, stock_now: number, moved = false) => ({ product_id, name, counted, stock_now, seen: stock_now, counted_at: '2026-12-02T01:00:00Z', moved_since_count: moved })
const rows = [line(11, 'Soap', 5, 7), line(12, 'Cream', 0, 2)]

assert.equal(isWaitingForApproval({ status: 'open', approval_state: 'waiting' }), true)
assert.equal(isWaitingForApproval({ status: 'closed', approval_state: 'approved' }), false)
assert.equal(isWaitingForApproval({ status: 'open', approval_state: null }), false)
assert.equal(isWaitingForApproval({ status: 'open' }), false, 'an older Worker sends no state: nothing waits')

function run(over: Partial<ApproveFlowDeps> & { differences?: InventoryCheckTaskDetails['stock_differences']; confirms?: boolean[]; failProduct?: number }) {
  const log = { approved: 0, reads: 0, asks: [] as string[], requests: [] as Array<{ title?: unknown; items?: Array<{ label: unknown; value: unknown }> }>, sets: [] as Array<ReturnType<typeof stockSetBody>>, notes: [] as string[] }
  const confirms = over.confirms ?? [true]
  const deps: ApproveFlowDeps = {
    task, branchId: 2, branchName: 'Main', t, tr, canSet: true, current: () => true,
    approve: async () => { log.approved += 1; return { kind: 'done', result: null } },
    readDetails: async () => { log.reads += 1; return { stock_differences: over.differences === undefined ? rows : over.differences } as InventoryCheckTaskDetails },
    askToConfirm: async request => { log.asks.push(String(request.title)); log.requests.push(request); return confirms[Math.min(log.asks.length - 1, confirms.length - 1)] },
    setStock: async body => { log.sets.push(body); if (body.productId === over.failProduct) throw new Error('x'); return {} },
    notify: message => { log.notes.push(message) },
    ...over,
  }
  return { log, result: approveThenOfferSet(deps) }
}

{ // approved, asked again, confirmed: exactly one Set per differing product, through the Set body
  const { log, result } = run({})
  assert.equal((await result).kind, 'done')
  assert.equal(log.approved, 1); assert.equal(log.reads, 1); assert.deepEqual(log.asks, ['Set stock to these counts?'])
  assert.deepEqual(log.sets.map(({ client_request_id, ...rest }) => rest), [
    { type: 'set', setScope: 'branch', productId: 11, branchId: 2, quantity: 5, expectedBranchQuantity: 7, reason: 'Inventory check' },
    { type: 'set', setScope: 'branch', productId: 12, branchId: 2, quantity: 0, expectedBranchQuantity: 2, reason: 'Inventory check' }])
  assert.ok(log.sets.every(body => typeof body.client_request_id === 'string' && body.client_request_id.length >= 8))
  assert.equal(new Set(log.sets.map(body => body.client_request_id)).size, 2, 'each product has its own request id')
  assert.deepEqual(log.notes, ['Task approved', 'Stock set for 2 products'])
}
{ // declined: the task stays approved and no stock request is sent
  const { log, result } = run({ confirms: [false] })
  assert.equal((await result).kind, 'done'); assert.equal(log.sets.length, 0); assert.equal(log.asks.length, 1); assert.deepEqual(log.notes, ['Task approved'])
}
{ // no Set permission: no second step, no read of the differences
  const { log, result } = run({ canSet: false })
  await result; assert.equal(log.reads, 0); assert.equal(log.asks.length, 0); assert.equal(log.sets.length, 0)
}
for (const none of [null, [] as InventoryCheckTaskDetails['stock_differences']]) { // stock hidden from the viewer, or nothing differs: nothing to ask
  const { log, result } = run({ differences: none })
  await result; assert.equal(log.asks.length, 0); assert.equal(log.sets.length, 0)
}
{ // a refused approval sends nothing further
  const { log, result } = run({ approve: async () => ({ kind: 'refused', message: 'no', tone: 'error', code: 'inventory_check_task_not_waiting' }) })
  assert.equal((await result).kind, 'refused'); assert.equal(log.reads, 0); assert.equal(log.sets.length, 0); assert.deepEqual(log.notes, [])
}
{ // one Set fails: the others still go and the line says how many were not set
  const { log, result } = run({ failProduct: 11 })
  await result; assert.equal(log.sets.length, 2); assert.equal(log.notes.at(-1), 'Stock set for 1 products. 1 not set.')
}
{ // stale count guard: a line whose stock moved after the count is never sent; the others are
  const { log, result } = run({ differences: [line(11, 'Soap', 5, 7), line(12, 'Cream', 0, 2, true), line(13, 'Oil', 3, 9)] })
  await result
  assert.deepEqual(log.sets.map(body => body.productId), [11, 13], 'no request for the moved line')
  assert.equal(log.notes.at(-1), 'Stock set for 2 products. 1 need a new count: stock changed.')
}
{ // every line moved: nothing is sent; the one dialog explains it and offers Close, not Set
  const { log, result } = run({ differences: [line(11, 'Soap', 5, 7, true)] })
  await result; assert.equal(log.sets.length, 0); assert.equal(log.asks.length, 1)
  const shown = log.requests.at(-1)
  assert.equal(shown?.confirmLabel, 'Close'); assert.equal(shown?.title, 'No stock to set')
  assert.deepEqual(shown?.items?.slice(0, 2), [{ label: 'Not set: stock changed since the count', value: '1' }, { label: 'Soap', value: 'counted 5' }])
}
for (const code of ['stock_conflict', 'stock_changed']) { // the Set is refused because stock moved between the read and the write: that line needs a new count, the others go through
  const { log, result } = run({ setStock: async body => { log.sets.push(body); if (body.productId === 11) throw Object.assign(new Error('x'), { code }); return {} } })
  await result; assert.equal(log.sets.length, 2); assert.equal(log.notes.at(-1), 'Stock set for 1 products. 1 need a new count: stock changed.')
  const shown = log.requests.at(-1)
  assert.equal(log.asks.length, 2, 'a result dialog follows the Sets')
  assert.deepEqual(shown?.items, [{ label: 'Soap', value: 'Stock changed: count again' }], 'the refused Set shows on its own line, naming the product')
}
{ // a Set that fails for another reason also gets its own line
  const { log, result } = run({ failProduct: 12 })
  await result; assert.deepEqual(log.requests.at(-1)?.items, [{ label: 'Cream', value: 'Not set' }])
}
for (const unknownFlag of [undefined, null, 'false', 0]) { // a line whose flag is missing or not a boolean counts as MOVED: never set
  const odd = { ...line(11, 'Soap', 5, 7), moved_since_count: unknownFlag } as unknown as ReturnType<typeof line>
  const { log, result } = run({ differences: [odd, line(13, 'Oil', 3, 9)] })
  await result; assert.deepEqual(log.sets.map(body => body.productId), [13], `flag ${String(unknownFlag)}: no request for the line`)
}
{ // what a submission answer says about its task: new Worker waiting, older Worker closed, nothing otherwise
  assert.equal(taskSubmitOutcome({ task: { id: 'a', closed: false, waiting: true } }), 'waiting')
  assert.equal(taskSubmitOutcome({ task: { id: 'a', closed: false, waiting: false } }), null)
  assert.equal(taskSubmitOutcome({ task: { id: 'a', closed: true } }), 'closed', 'an older Worker closed the task itself')
  assert.equal(taskSubmitOutcome({ item: {} }), null); assert.equal(taskSubmitOutcome(null), null)
}
{ // the second review lists the two groups
  const review2 = stockSetReview(t, [line(11, 'Soap', 5, 7), line(12, 'Cream', 0, 2, true)], 'Main')
  assert.deepEqual(review2.items?.map(item => item.label), ['Soap', 'Not set: stock changed since the count', 'Cream', 'Branch'])
  assert.equal(review2.message, '1 product will be set. Cancel changes no stock.')
  assert.deepEqual(review2.items?.map(item => item.value), ['7 → 5', '1', 'counted 0', 'Main'], 'a set line shows stock now → counted; a skipped line shows only what was counted, no arrow')
  assert.equal(review2.confirmLabel, 'Set')
  assert.equal(stockSetReview(t, [line(11, 'Soap', 5, 7), line(13, 'Oil', 3, 9)], 'Main').message, '2 products will be set. Cancel changes no stock.')
  assert.ok(!review2.items?.slice(2, 3).some(item => String(item.value).includes('→')), 'no arrow under Not set')
}
{ // the differences cannot be read: the task is approved, nothing is set, the person is told
  const { log, result } = run({ readDetails: async () => { throw new Error('offline') } })
  assert.equal((await result).kind, 'done'); assert.equal(log.sets.length, 0); assert.match(log.notes.at(-1) ?? '', /Could not check/)
}

const many = Array.from({ length: SET_REVIEW_ROWS + 3 }, (_, index) => ({ product_id: index + 1, name: `P${index}`, counted: index, stock_now: index + 1, seen: index + 1, counted_at: null, moved_since_count: false }))
const review = stockSetReview(t, many, 'Main')
assert.equal(review.items?.length, SET_REVIEW_ROWS + 2, 'the listed products, one "and N more" row, the branch')
assert.equal(review.items?.[0].value, '1 → 0', 'stock now → counted')
assert.equal(review.items?.[SET_REVIEW_ROWS].label, 'and 3 more')
assert.equal(stockSetResultText(t, 4, 0), 'Stock set for 4 products')

{ // Approve answered 409 incomplete: nothing further is asked or sent, and the board is read again (the Worker returned the task to open)
  const { log, result } = run({ approve: async () => ({ kind: 'refused', message: 'Something is left to count.', tone: 'error', code: 'inventory_check_task_incomplete' }) })
  assert.equal((await result).kind, 'refused'); assert.equal(log.reads, 0); assert.equal(log.sets.length, 0); assert.equal(log.asks.length, 0)
  const hook = fs.readFileSync(new URL('../src/components/inventory/useInventoryCheckTasks.ts', import.meta.url), 'utf8')
  assert.match(hook, /outcome\.kind === 'done' \|\| \(outcome\.kind === 'refused' && outcome\.code !== 'offline'\)\) void refresh\(\)\r?\n\s*return outcome\r?\n\s*\}\r?\n\s*return \{|approve:\$\{task\.id\}[\s\S]{0,200}refresh\(\)/, 'a refused approve reads the board again')
}

const list = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTasksList.tsx', import.meta.url), 'utf8')
assert.match(list, /task\.can_approve === true && onApprove/, 'Approve is drawn only where the Worker flag allows')
const page = fs.readFileSync(new URL('../src/components/inventory/InventoryChecksPage.tsx', import.meta.url), 'utf8')
assert.match(page, /taskSubmitOutcome\(answer\)/, 'the submit reads the answer through the outcome helper (waiting, or closed from an older Worker)')
assert.match(page, /taskOutcome === 'closed' \? tr\('inventory_check_task_done_closed'/, 'an older Worker keeps the old closed wording')
assert.match(page, /canSet: canWriteToServer && rights\.can\('inventory', 'adjust'\)/, 'the second step needs the Set permission')
{ // one state chip: waiting wins over open; open and closed keep their own
  assert.equal(taskStateChip({ status: 'open', approval_state: 'waiting' }), 'waiting')
  assert.equal(taskStateChip({ status: 'open', approval_state: null }), 'open')
  assert.equal(taskStateChip({ status: 'open', approval_state: 'approved' }), 'open')
  assert.equal(taskStateChip({ status: 'closed', approval_state: 'waiting' }), 'closed', 'a closed task is never waiting')
}
console.log('PASS inventory check task approve')
