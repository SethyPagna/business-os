// D5 + D6 (owner, 4 Dec 2026): a fully counted task waits for approval; Approve closes it and moves no stock; the screen then asks AGAIN before setting stock.
// Set units (8 Dec): one Set per received-date unit, each carrying its batchId; figures re-read when the person presses Set.
// Run: node tests/inventoryCheckTaskApprove.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { InventoryCheckStockDifference, InventoryCheckTask, InventoryCheckTaskDetails } from '../src/api/inventoryChecksTransport.ts'
import { isWaitingForApproval, SET_REVIEW_ROWS, taskStateChip, stockSetBody, stockSetResultText, stockSetReview } from '../src/components/inventory/inventoryCheckTaskApproval.ts'
import type { ConfirmRequest } from '../src/components/shared/useConfirmDialog.tsx'
import { taskSubmitOutcome } from '../src/components/inventory/inventoryCheckTaskText.ts'
import { approveThenOfferSet, type ApproveFlowDeps } from '../src/components/inventory/inventoryCheckTaskApproveFlow.ts'

const t = () => undefined
const tr = (_key: string, fallback: string) => fallback
const TASK_BRANCH = 7
const task = { id: 'task-1', task_no: 4, title: 'Shelf A', issued_at: '2026-12-01T01:00:00Z', selection: null, total: 3, done: 3, status: 'open', approval_state: 'waiting', can_approve: true, branch_id: TASK_BRANCH } as unknown as InventoryCheckTask
const base = { seen: 0, counted_at: '2026-12-02T01:00:00Z' }
const branchUnit = (product_id: number, name: string, counted: number, stock_now: number, batch_id: number | null = 900 + product_id, moved = false): InventoryCheckStockDifference =>
  ({ ...base, product_id, name, scope: 'branch', batch_id, received_at: batch_id === null ? null : '2026-11-01', counted, stock_now, moved_since_count: moved })
const lotUnit = (product_id: number, name: string, batch_id: number, received_at: string, counted: number, stock_now: number, moved = false): InventoryCheckStockDifference =>
  ({ ...base, product_id, name, scope: 'lot', batch_id, received_at, counted, stock_now, branch_now: 16, moved_since_count: moved })
const rows = [branchUnit(11, 'Soap', 5, 7), branchUnit(12, 'Cream', 0, 2)]
const detailsOf = (differences: InventoryCheckStockDifference[] | null) => ({ stock_differences: differences, task: { ...task, branch_id: TASK_BRANCH } }) as unknown as InventoryCheckTaskDetails

assert.equal(isWaitingForApproval({ status: 'open', approval_state: 'waiting' }), true)
assert.equal(isWaitingForApproval({ status: 'closed', approval_state: 'approved' }), false)
assert.equal(isWaitingForApproval({ status: 'open', approval_state: null }), false)
assert.equal(isWaitingForApproval({ status: 'open' }), false, 'an older Worker sends no state: nothing waits')

/** A request as the test reads it: one date (batchId) or several (lots). */
type Sent = { productId: number; batchId?: number; quantity?: number; client_request_id: string }
type RunOver =Partial<ApproveFlowDeps> & { differences?: InventoryCheckStockDifference[] | null; fresh?: Array<InventoryCheckStockDifference[] | null | 'fail'>; confirms?: boolean[]; failProduct?: number }
function run(over: RunOver) {
  const log = { approved: 0, reads: 0, asks: [] as string[], requests: [] as ConfirmRequest[], sets: [] as Sent[], notes: [] as string[] }
  const confirms = over.confirms ?? [true]
  const first = over.differences === undefined ? rows : over.differences
  const { differences: _d, fresh: _f, confirms: _c, failProduct: _p, ...deps0 } = over
  const deps: ApproveFlowDeps = {
    task, branchName: 'Main', t, tr, canSet: true, current: () => true,
    approve: async () => { log.approved += 1; return { kind: 'done', result: null } },
    readDetails: async () => {
      log.reads += 1
      if (log.reads === 1) return detailsOf(first)
      const next = over.fresh ? over.fresh[Math.min(log.reads - 2, over.fresh.length - 1)] : first
      if (next === 'fail') throw new Error('offline')
      return detailsOf(next)
    },
    askToConfirm: async request => { log.asks.push(String(request.title)); log.requests.push(request); return confirms[Math.min(log.asks.length - 1, confirms.length - 1)] },
    setStock: async body => { log.sets.push(body); if (body.productId === over.failProduct) throw new Error('x'); return {} },
    // These units carry no counter's reason, so it is asked.
    askCauses: async lines => new Map(lines.map(line => [line.id, { reason: 'Correction', note: 'Recount' }])),
    notify: message => { log.notes.push(message) },
    ...deps0,
  }
  return { log, result: approveThenOfferSet(deps) }
}
const withoutId = ({ client_request_id: _id, ...rest }: Sent) => rest

{ // approved, asked again, confirmed, figures read again at Set: exactly one Set per unit, each with its batchId, on the TASK's branch
  const { log, result } = run({})
  assert.equal((await result).kind, 'done')
  assert.equal(log.approved, 1); assert.equal(log.reads, 2, 'details read once for the dialog and once when Set is pressed'); assert.deepEqual(log.asks, ['Set stock to these counts?'])
  assert.deepEqual(log.sets.map(withoutId), [
    { type: 'set', setScope: 'branch', productId: 11, branchId: TASK_BRANCH, batchId: 911, quantity: 5, expectedBranchQuantity: 7, stock_reason: 'Correction', reason: 'Inventory check: Recount' },
    { type: 'set', setScope: 'branch', productId: 12, branchId: TASK_BRANCH, batchId: 912, quantity: 0, expectedBranchQuantity: 2, stock_reason: 'Correction', reason: 'Inventory check: Recount' }])
  assert.ok(log.sets.every(body => typeof body.client_request_id === 'string' && body.client_request_id.length >= 8))
  assert.equal(new Set(log.sets.map(body => body.client_request_id)).size, 2, 'each unit has its own request id')
  assert.deepEqual(log.notes, ['Task approved', 'Stock set for 2 products'])
}
{ // two dates of one product are ONE request with both lines, their shown quantities and the shown branch quantity; one product
  const { log, result } = run({ differences: [lotUnit(11, 'Soap', 31, '2026-10-01', 4, 6), lotUnit(11, 'Soap', 32, '2026-11-01', 9, 3)] })
  await result
  assert.deepEqual(log.sets.map(withoutId), [
    { type: 'set', setScope: 'lot', productId: 11, branchId: TASK_BRANCH, lots: [{ batchId: 31, quantity: 4, expectedLotQuantity: 6 }, { batchId: 32, quantity: 9, expectedLotQuantity: 3 }], expectedBranchQuantity: 16, reason: 'Inventory check: Recount' }])
  assert.ok(log.sets[0].client_request_id.length >= 8)
  assert.equal(log.requests[0].message, '1 product will be set. Cancel changes no stock.', 'products are counted, not units')
  assert.deepEqual(log.notes, ['Task approved', 'Stock set for 1 products'])
}
{ // a figure above stock is asked its note where the counter gave no words (owner, 31 Dec 2026); a counter's note or reason is enough, and nothing is sent when the person goes back
  const up = (product_id: number, more: object) => ({ ...branchUnit(product_id, `Item ${product_id}`, 9, 7), ...more })
  const asked: unknown[] = [], differences = [up(11, { note: null }), up(12, { note: 'Two boxes' }), up(13, { stock_reason: 'Correction', note: null })]
  const { log, result } = run({ differences, askCauses: async lines => { asked.push(...lines.map(({ id, asks }) => [id, asks])); return new Map([[11, { reason: '', note: 'Behind the shelf' }]]) } })
  await result
  assert.deepEqual(asked, [[11, 'note']])
  assert.deepEqual(log.sets.map(body => [body.productId, (body as { reason?: string }).reason, 'stock_reason' in body]), [[12, 'Inventory check: Two boxes', false], [13, 'Inventory check: Correction', false], [11, 'Inventory check: Behind the shelf', false]])
  const back = run({ differences: [differences[0]], askCauses: async () => null })
  await back.result
  assert.deepEqual(back.log.sets, [])
}
{ // one date of a product has a single request, as before
  const { log, result } = run({ differences: [lotUnit(11, 'Soap', 31, '2026-10-01', 4, 6)] })
  await result
  assert.deepEqual(log.sets.map(withoutId), [{ type: 'set', setScope: 'lot', productId: 11, branchId: TASK_BRANCH, batchId: 31, quantity: 4, expectedLotQuantity: 6, stock_reason: 'Correction', reason: 'Inventory check: Recount' }])
}
{ // the request id of a product's dates: kept after a lost answer, renewed when the figures differ
  const two = [lotUnit(41, 'Gum', 71, '2026-10-01', 4, 6), lotUnit(41, 'Gum', 72, '2026-11-01', 9, 3)]
  const sent: string[] = []
  const send = async (differences: InventoryCheckStockDifference[]) => { const r = run({ differences, setStock: async body => { sent.push(body.client_request_id); throw new Error('lost') } }); await r.result }
  await send(two); await send(two); await send([two[0], { ...two[1], counted: 8 }])
  assert.equal(sent[0], sent[1]); assert.notEqual(sent[1], sent[2])
}
{ // one date of a product moved since the count: NO date of that product is sent, the other product is
  const { log, result } = run({ differences: [lotUnit(11, 'Soap', 31, '2026-10-01', 4, 6), lotUnit(11, 'Soap', 32, '2026-11-01', 9, 3, true), branchUnit(13, 'Oil', 3, 9)] })
  await result
  assert.deepEqual(log.sets.map(body => body.productId), [13])
  assert.equal(log.notes.at(-1), 'Stock set for 1 products. 1 need a new count: stock changed.')
  assert.deepEqual(log.requests[0].items?.filter(item => String(item.value).startsWith('counted')).map(item => item.label), ['Soap · 01/10/2026', 'Soap · 01/11/2026'])
}
{ // the write of a product's dates is refused "stock changed": that product needs a new count (every date listed), no other product is affected
  const { log, result } = run({ differences: [lotUnit(11, 'Soap', 31, '2026-10-01', 4, 6), lotUnit(11, 'Soap', 32, '2026-11-01', 9, 3), branchUnit(13, 'Oil', 3, 9)],
    setStock: async body => { log.sets.push(body); if (body.productId === 11) throw Object.assign(new Error('x'), { code: 'stock_conflict' }); return {} } })
  await result
  assert.equal(log.sets.length, 2)
  assert.equal(log.notes.at(-1), 'Stock set for 1 products. 1 need a new count: stock changed.')
  assert.deepEqual(log.requests.at(-1)?.items, [{ label: 'Soap · 01/10/2026', value: 'Stock changed: count again' }, { label: 'Soap · 01/11/2026', value: 'Stock changed: count again' }])
}
{ // more dates than one Set takes: the line says what to do
  const { log, result } = run({ differences: [lotUnit(11, 'Soap', 31, '2026-10-01', 4, 6), lotUnit(11, 'Soap', 32, '2026-11-01', 9, 3)], setStock: async () => { throw Object.assign(new Error('x'), { code: 'stock_set_too_many_dates' }) } })
  await result
  assert.equal(log.requests.at(-1)?.items?.[0].value, 'Too many dates. Set them on Products.')
  assert.equal(log.notes.at(-1), 'Stock set for 0 products. 1 not set.')
}
{ // the request id of one unit is stable on a retry of the same unit (a lost answer), and is renewed once it went through
  const lost = () => Promise.reject(Object.assign(new Error('lost'), { code: 'network' }))
  const unit = [branchUnit(21, 'Oil', 3, 9)]
  const first = run({ differences: unit, setStock: lost }); await first.result
  const sent: string[] = []
  const retry = run({ differences: unit, setStock: async body => { sent.push(body.client_request_id); return {} } }); await retry.result
  const again = run({ differences: unit, setStock: async body => { sent.push(body.client_request_id); return {} } }); await again.result
  assert.equal(sent.length, 2); assert.notEqual(sent[0], sent[1], 'after a Set went through, the next Set of that unit has a new id')
  const a = run({ differences: unit, setStock: async body => { sent.push(`a:${body.client_request_id}`); throw new Error('lost') } }); await a.result
  const b = run({ differences: unit, setStock: async body => { sent.push(`a:${body.client_request_id}`); throw new Error('lost') } }); await b.result
  assert.equal(sent[2], sent[3], 'a retry after a failed Set reuses the id')
}
{ // the connection dropped during a Set: the same request is sent once more under the same id, and its answer is the true result
  const ids: string[] = []
  const { log, result } = run({ differences: [branchUnit(41, 'Soap', 5, 7)], setStock: async body => { ids.push(body.client_request_id); if (ids.length === 1) throw Object.assign(new TypeError('Failed to fetch'), { outcome: 'unknown' }); return {} } })
  await result
  assert.equal(ids.length, 2); assert.equal(ids[0], ids[1])
  assert.equal(log.notes.at(-1), 'Stock set for 1 products')
}
// Still no answer, or an answer that cannot say: the result is unknown, never "not set".
for (const second of [{ outcome: 'unknown' }, { code: 'stock_request_partially_applied', status: 409 }, {}]) {
  const ids: string[] = []
  const { log, result } = run({ differences: [branchUnit(42, 'Soap', 5, 7)], setStock: async body => { ids.push(body.client_request_id); throw Object.assign(new Error('x'), ids.length === 1 ? { outcome: 'unknown' } : second) } })
  await result
  assert.equal(ids.length, 2, 'sent once more, no further')
  assert.equal(log.notes.at(-1), 'Stock set for 0 products. 1 result unknown.')
  assert.equal(log.requests.at(-1)?.items?.[0].value, 'Result unknown. Check the stock before trying again.')
  const next: string[] = []
  await run({ differences: [branchUnit(42, 'Soap', 5, 7)], setStock: async body => { next.push(body.client_request_id); return {} } }).result
  assert.equal(next[0], ids[0], 'the person trying again repeats the same request')
}
{ // the second send says the stock is another figure: nothing was written the first time either
  let sends = 0
  const { log, result } = run({ differences: [branchUnit(43, 'Soap', 5, 7)], setStock: async () => { sends += 1; throw Object.assign(new Error('x'), sends === 1 ? { outcome: 'unknown' } : { code: 'stock_conflict', status: 409 }) } })
  await result
  assert.equal(log.requests.at(-1)?.items?.[0].value, 'Stock changed: count again')
}
{ // declined: the task stays approved and no stock request is sent
  const { log, result } = run({ confirms: [false] })
  assert.equal((await result).kind, 'done'); assert.equal(log.sets.length, 0); assert.equal(log.asks.length, 1); assert.deepEqual(log.notes, ['Task approved']); assert.equal(log.reads, 1, 'no re-read without a Set')
}
{ // no Set permission: no second step, no read of the differences
  const { log, result } = run({ canSet: false })
  await result; assert.equal(log.reads, 0); assert.equal(log.asks.length, 0); assert.equal(log.sets.length, 0)
}
for (const none of [null, [] as InventoryCheckStockDifference[]]) { // stock hidden from the viewer, or nothing differs: nothing to ask
  const { log, result } = run({ differences: none })
  await result; assert.equal(log.asks.length, 0); assert.equal(log.sets.length, 0)
}
{ // a refused approval sends nothing further
  const { log, result } = run({ approve: async () => ({ kind: 'refused', message: 'no', tone: 'error', code: 'inventory_check_task_not_waiting' }) })
  assert.equal((await result).kind, 'refused'); assert.equal(log.reads, 0); assert.equal(log.sets.length, 0); assert.deepEqual(log.notes, [])
}
{ // one Set fails (400 or anything else): the others still go; the failed product is "not set", never counted as set
  const { log, result } = run({ failProduct: 11 })
  await result; assert.equal(log.sets.length, 2); assert.equal(log.notes.at(-1), 'Stock set for 1 products. 1 not set.')
}
{ // a unit that moved, and a unit with no received date, are never sent; the others are
  const { log, result } = run({ differences: [branchUnit(11, 'Soap', 5, 7), branchUnit(12, 'Cream', 0, 2, 912, true), branchUnit(13, 'Oil', 3, 9), branchUnit(14, 'Gel', 1, 4, null)] })
  await result
  assert.deepEqual(log.sets.map(body => body.productId), [11, 13], 'no request for the moved unit or the unit without a received date')
  assert.ok(log.sets.every(body => typeof body.batchId === 'number'))
  assert.equal(log.notes.at(-1), 'Stock set for 2 products. 1 need a new count: stock changed.')
}
{ // every unit moved: nothing is sent; the one dialog explains it and offers Close, not Set
  const { log, result } = run({ differences: [branchUnit(11, 'Soap', 5, 7, 911, true)] })
  await result; assert.equal(log.sets.length, 0); assert.equal(log.asks.length, 1); assert.equal(log.reads, 1)
  const shown = log.requests.at(-1)
  assert.equal(shown?.title, 'No stock to set')
  assert.deepEqual(shown?.items?.slice(0, 2), [{ label: 'Not set: stock changed since the count', value: '1' }, { label: 'Soap · Branch total', value: 'counted 5' }])
}
{ // only units without a received date: its own explanation and group, nothing sent
  const { log, result } = run({ differences: [branchUnit(14, 'Gel', 1, 4, null)] })
  await result; assert.equal(log.sets.length, 0)
  assert.equal(log.requests[0].message, 'These products have no received date, so stock cannot be set here.')
  assert.deepEqual(log.requests[0].items?.slice(0, 2), [{ label: 'Not set: no received date', value: '1' }, { label: 'Gel · Branch total', value: 'counted 1' }])
}
for (const code of ['stock_conflict', 'stock_changed']) { // refused because stock moved between the read and the write: that unit needs a new count, the others go through
  const { log, result } = run({ setStock: async body => { log.sets.push(body); if (body.productId === 11) throw Object.assign(new Error('x'), { code }); return {} } })
  await result; assert.equal(log.sets.length, 2); assert.equal(log.notes.at(-1), 'Stock set for 1 products. 1 need a new count: stock changed.')
  const shown = log.requests.at(-1)
  assert.equal(log.asks.length, 2, 'a result dialog follows the Sets')
  assert.deepEqual(shown?.items, [{ label: 'Soap · Branch total', value: 'Stock changed: count again' }], 'the refused Set shows on its own line, naming the product')
}
{ // a Set that fails for another reason also gets its own line
  const { log, result } = run({ failProduct: 12 })
  await result; assert.deepEqual(log.requests.at(-1)?.items, [{ label: 'Cream · Branch total', value: 'Not set' }])
}
{ // the one-total Set whose newest date is too small says what to do (both packs); the same code on one date keeps the date's sentence
  const refuse = async () => { throw Object.assign(new Error('x'), { code: 'selected_lot_unavailable', status: 409 }) }
  const total = run({ differences: [branchUnit(11, 'Soap', 5, 7)], setStock: refuse }); await total.result
  assert.deepEqual(total.log.requests.at(-1)?.items, [{ label: 'Soap · Branch total', value: 'Newest date is too small. Set the dates on Products.' }])
  const dated = run({ differences: [lotUnit(11, 'Soap', 31, '2026-10-01', 4, 6)], setStock: refuse }); await dated.result
  assert.deepEqual(dated.log.requests.at(-1)?.items, [{ label: 'Soap · 01/10/2026', value: 'This received date no longer has that stock. Nothing was changed.' }])
  for (const pack of ['en', 'km']) {
    const words = JSON.parse(fs.readFileSync(new URL(`../src/lang/${pack}.json`, import.meta.url), 'utf8'))
    assert.ok(words.inventory_check_error_newest_date_small && words.inventory_check_error_too_many_dates, `${pack} pack has both`)
    assert.equal(words.inventory_check_task_set_partly, undefined, 'nothing can set a product partly any more')
  }
}
for (const [code, sentence] of [
  ['inventory_check_count_pending', 'This is blocked while a count of this product is waiting for approval. Approve or reject that count first.'],
]) { // the writer refused one unit for its own reason: that line says it; the product is not counted as set; the other units still go through
  const { log, result } = run({ setStock: async body => { log.sets.push(body); if (body.productId === 11) throw Object.assign(new Error('x'), { code, status: 409 }); return {} } })
  await result
  assert.equal(log.sets.length, 2, `${code}: the other unit is still sent`)
  assert.equal(log.notes.at(-1), 'Stock set for 1 products. 1 not set.', `${code}: not counted as set`)
  assert.deepEqual(log.requests.at(-1)?.items, [{ label: 'Soap · Branch total', value: sentence }], `${code}: its own sentence on its own line`)
  const refusals = (await import('../src/components/inventory/inventoryCheckRefusals.ts')).REFUSAL_MESSAGES
  assert.equal(refusals[code].fallback, sentence, `${code}: the same sentence the count screens use`)
}
{ // any other code keeps the plain failure line
  const { log, result } = run({ setStock: async body => { if (body.productId === 11) throw Object.assign(new Error('x'), { code: 'something_else' }); return {} } })
  await result; assert.deepEqual(log.requests.at(-1)?.items, [{ label: 'Soap · Branch total', value: 'Not set' }])
}
{ // one product, two dates, the request fails: the product is not set, both dates are listed; it is never set partly
  const { log, result } = run({ differences: [lotUnit(11, 'Soap', 31, '2026-10-01', 4, 6), lotUnit(11, 'Soap', 32, '2026-11-01', 9, 3)], setStock: async body => { log.sets.push(body); throw new Error('x') } })
  await result
  assert.equal(log.sets.length, 1)
  assert.equal(log.notes.at(-1), 'Stock set for 0 products. 1 not set.')
  assert.deepEqual(log.requests.at(-1)?.items, [{ label: 'Soap · 01/10/2026', value: 'Not set' }, { label: 'Soap · 01/11/2026', value: 'Not set' }])
}
{ // the dialog's own read is offered at the Set step: details are read once for the dialog and once when Set is pressed, never a third time
  const { log, result } = run({ heldUnits: () => ({ differences: rows, branchId: TASK_BRANCH }) })
  assert.equal((await result).kind, 'done')
  assert.equal(log.reads, 1, 'only the press of Set read the details'); assert.deepEqual(log.asks, ['Set stock to these counts?'])
  assert.equal(log.sets.length, 2)
  const changed = run({ heldUnits: () => ({ differences: rows, branchId: TASK_BRANCH }), differences: [branchUnit(11, 'Soap', 6, 7), rows[1]], confirms: [true, false] })
  await changed.result
  assert.equal(changed.log.sets.length, 0, 'a changed answer at the press sends nothing'); assert.equal(changed.log.asks.length, 2, 'and shows the dialog again')
  const none = run({ heldUnits: () => null })
  await none.result
  assert.equal(none.log.reads, 2, 'no held units: the Set step reads them itself')
}
for (const unknownFlag of [undefined, null, 'false', 0]) { // a unit whose flag is missing or not a boolean counts as MOVED: never set
  const odd = { ...branchUnit(11, 'Soap', 5, 7), moved_since_count: unknownFlag } as unknown as InventoryCheckStockDifference
  const { log, result } = run({ differences: [odd, branchUnit(13, 'Oil', 3, 9)] })
  await result; assert.deepEqual(log.sets.map(body => body.productId), [13], `flag ${String(unknownFlag)}: no request for the unit`)
}
{ // fresh re-read: a changed counted figure, stock, lot, or an added or gone unit sends NOTHING and shows the dialog again with the fresh lines
  const changes: Array<[string, InventoryCheckStockDifference[]]> = [
    ['counted', [branchUnit(11, 'Soap', 6, 7), branchUnit(12, 'Cream', 0, 2)]],
    ['stock_now', [branchUnit(11, 'Soap', 5, 8), branchUnit(12, 'Cream', 0, 2)]],
    ['batch', [branchUnit(11, 'Soap', 5, 7, 555), branchUnit(12, 'Cream', 0, 2)]],
    ['unit added', [...rows, branchUnit(13, 'Oil', 3, 9)]],
    ['unit gone', [rows[0]]],
    ['unit moved', [branchUnit(11, 'Soap', 5, 7, 911, true), rows[1]]],
  ]
  for (const [what, fresh] of changes) {
    const { log, result } = run({ fresh: [fresh], confirms: [true, false] })
    await result
    assert.equal(log.sets.length, 0, `${what}: nothing sent`); assert.equal(log.asks.length, 2, `${what}: the dialog is shown again`); assert.equal(log.reads, 2)
    const again = log.requests[1]
    assert.deepEqual(again.items?.slice(0, fresh.filter(row => row.moved_since_count === false).length).map(item => item.label), fresh.filter(row => row.moved_since_count === false).map(row => `${row.name} · Branch total`), `${what}: the fresh lines`)
  }
  const second = run({ fresh: [[branchUnit(11, 'Soap', 6, 7)], [branchUnit(11, 'Soap', 6, 7)]], confirms: [true, true] })
  await second.result
  assert.equal(second.log.reads, 3, 'pressing Set on the new dialog reads once more'); assert.deepEqual(second.log.sets.map(body => body.quantity), [6], 'then sends the fresh figures')
  const gone = run({ fresh: [[]], confirms: [true] }); await gone.result
  assert.equal(gone.log.sets.length, 0); assert.equal(gone.log.asks.length, 1); assert.equal(gone.log.notes.at(-1), 'No stock to set')
}
{ // the re-read fails: nothing is sent, and the person is told
  const { log, result } = run({ fresh: ['fail'] })
  assert.equal((await result).kind, 'done'); assert.equal(log.sets.length, 0); assert.match(log.notes.at(-1) ?? '', /Could not check/)
}
{ // the task's branch is missing from the fresh answer: nothing is sent
  const { log, result } = run({ readDetails: async () => ({ stock_differences: rows }) as unknown as InventoryCheckTaskDetails })
  await result; assert.equal(log.sets.length, 0); assert.match(log.notes.at(-1) ?? '', /Could not check/)
}
{ // an older Worker (items with no scope): offered as information only; no Set, no request; the line says to use the Inventory list
  const old = [{ product_id: 11, name: 'Soap', counted: 5, stock_now: 7, seen: 7, counted_at: '2026-12-02T01:00:00Z', moved_since_count: false }] as unknown as InventoryCheckStockDifference[]
  const { log, result } = run({ differences: old })
  await result
  assert.equal(log.sets.length, 0); assert.equal(log.asks.length, 1); assert.equal(log.reads, 1)
  assert.equal(log.requests[0].message, 'Stock can be set from the Inventory list.')
  assert.deepEqual(log.requests[0].items?.[0], { label: 'Soap', value: 'counted 5' })
  assert.throws(() => stockSetBody(old[0], 7, 'r', 'abcdefgh'), 'a body without batchId is never built')
  assert.throws(() => stockSetBody(branchUnit(14, 'Gel', 1, 4, null), 7, 'r', 'abcdefgh'))
}
{ // what a submission answer says about its task: new Worker waiting, older Worker closed, nothing otherwise
  assert.equal(taskSubmitOutcome({ task: { id: 'a', closed: false, waiting: true } }), 'waiting')
  assert.equal(taskSubmitOutcome({ task: { id: 'a', closed: false, waiting: false } }), null)
  assert.equal(taskSubmitOutcome({ task: { id: 'a', closed: true } }), 'closed', 'an older Worker closed the task itself')
  assert.equal(taskSubmitOutcome({ item: {} }), null); assert.equal(taskSubmitOutcome(null), null)
}
{ // the second review lists the three groups
  const review2 = stockSetReview(t, [lotUnit(11, 'Soap', 31, '2026-10-01', 5, 7), branchUnit(12, 'Cream', 0, 2, 912, true), branchUnit(14, 'Gel', 1, 4, null)], 'Main')
  assert.deepEqual(review2.items?.map(item => item.label), ['Soap · 01/10/2026', 'Not set: stock changed since the count', 'Cream · Branch total', 'Not set: no received date', 'Gel · Branch total', 'Branch'])
  assert.equal(review2.message, '1 product will be set. Cancel changes no stock.')
  assert.deepEqual(review2.items?.map(item => item.value), ['7 → 5', '1', 'counted 0', '1', 'counted 1', 'Main'], 'a set line shows stock now → counted; a skipped line shows only what was counted, no arrow')
  assert.equal(review2.confirmLabel, 'Set')
  assert.equal(stockSetReview(t, [branchUnit(11, 'Soap', 5, 7), branchUnit(13, 'Oil', 3, 9)], 'Main').message, '2 products will be set. Cancel changes no stock.')
}

const many = Array.from({ length: SET_REVIEW_ROWS + 3 }, (_, index) => branchUnit(index + 1, `P${index}`, index, index + 1))
const review = stockSetReview(t, many, 'Main')
assert.equal(review.items?.length, SET_REVIEW_ROWS + 2, 'the listed products, one "and N more" row, the branch')
assert.equal(review.items?.[0].value, '1 → 0', 'stock now → counted')
assert.equal(review.items?.[SET_REVIEW_ROWS].label, 'and 3 more')
assert.equal(stockSetResultText(t, 4, 0), 'Stock set for 4 products')
assert.equal(stockSetResultText(t, 1, 1, 1), 'Stock set for 1 products. 1 need a new count: stock changed. 1 not set.')

{ // Approve answered 409 incomplete: nothing further is asked or sent, and the board is read again (the Worker returned the task to open)
  const { log, result } = run({ approve: async () => ({ kind: 'refused', message: 'Something is left to count.', tone: 'error', code: 'inventory_check_task_incomplete' }) })
  assert.equal((await result).kind, 'refused'); assert.equal(log.reads, 0); assert.equal(log.sets.length, 0); assert.equal(log.asks.length, 0)
  const hook = fs.readFileSync(new URL('../src/components/inventory/useInventoryCheckTasks.ts', import.meta.url), 'utf8')
  assert.match(hook, /outcome\.kind === 'done' \|\| \(outcome\.kind === 'refused' && outcome\.code !== 'offline'\)\) void refresh\(\)\r?\n\s*return outcome\r?\n\s*\}\r?\n\s*return \{|approve:\$\{task\.id\}[\s\S]{0,200}refresh\(\)/, 'a refused approve reads the board again')
}

const source = fs.readFileSync(new URL('../src/components/inventory/inventoryCheckTaskApproval.ts', import.meta.url), 'utf8')
for (const word of ['batchId', 'expectedLotQuantity', 'expectedBranchQuantity']) assert.ok(source.includes(word), `the Set body names ${word}`)
const list = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTasksList.tsx', import.meta.url), 'utf8')
assert.match(list, /const approve = task\.can_approve === true \|\| blocked/, 'Approve is drawn only where the Worker flag allows, or greyed where only the own-count rule stops it')
assert.match(list, /if \(blocked\) onMore\(\); else onApprove\(\)/, 'and the greyed one opens the sheet: it never approves')
const page = fs.readFileSync(new URL('../src/components/inventory/InventoryChecksPage.tsx', import.meta.url), 'utf8')
// R7: the task approve sends the newest count instant of the figures it showed; the Worker refuses (409) a task whose counts changed since, and the refusal is told in plain words in both packs.
assert.match(page, /seenAt = \[\.\.\.\(details\.counted_units \?\? details\.counted_figures \?\? \[\]\)\]/, 'the dialog remembers the newest count instant of what it read')
assert.match(page, /tasks\.approve\(target, review, seenAt\)/, 'and the approve sends it')
const transport = fs.readFileSync(new URL('../src/api/inventoryChecksTransport.ts', import.meta.url), 'utf8')
assert.match(transport, /seenAt \? \{ requestId, seenAt \} : \{ requestId \}/, 'the body names seenAt only when there is one')
const refusals = fs.readFileSync(new URL('../src/components/inventory/inventoryCheckRefusals.ts', import.meta.url), 'utf8')
assert.match(refusals, /inventory_check_task_counts_changed: \{ key: 'inventory_check_error_task_counts_changed'/, 'the refusal has its own message')
for (const pack of ['en', 'km']) assert.ok(JSON.parse(fs.readFileSync(new URL(`../src/lang/${pack}.json`, import.meta.url), 'utf8')).inventory_check_error_task_counts_changed, `${pack} pack has it`)
assert.match(page, /taskSubmitOutcome\(answer\)/,'the submit reads the answer through the outcome helper (waiting, or closed from an older Worker)')
assert.match(page, /taskOutcome === 'closed' \? tr\('inventory_check_task_done_closed'/, 'an older Worker keeps the old closed wording')
assert.match(page, /canSet: canWriteToServer && rights\.can\('inventory', 'adjust'\)/, 'the second step needs the Set permission')
{ // one state chip: waiting wins over open; open and closed keep their own
  assert.equal(taskStateChip({ status: 'open', approval_state: 'waiting' }), 'waiting')
  assert.equal(taskStateChip({ status: 'open', approval_state: null }), 'open')
  assert.equal(taskStateChip({ status: 'open', approval_state: 'approved' }), 'open')
  assert.equal(taskStateChip({ status: 'closed', approval_state: 'waiting' }), 'closed', 'a closed task is never waiting')
}
// One total spread over the received dates (owner A203): the units carry `spread`, the question lists each date, one request carries the lines and the total.
const spreadUnit = (product_id: number, name: string, counted: number, stock_now: number, dates: Array<[number, string, number, number, string?]>): InventoryCheckStockDifference =>
  ({ ...branchUnit(product_id, name, counted, stock_now, dates[0][0]), spread: dates.map(([batch_id, received_at, from, to, expiry_date]) => ({ batch_id, received_at, expiry_date: expiry_date ?? null, from, to })) })
const gum = () => spreadUnit(61, 'Gum', 12, 16, [[81, '2026-09-01', 2, 0, '2020-01-31'], [82, '2026-11-01', 6, 4]])
const lines = (request: ConfirmRequest) => (request.items ?? []).map(item => [String(item.label).replace(/\u00a0/g, ' ').trim(), String(item.value)])
{
  const { log, result } = run({ differences: [gum()] })
  await result
  assert.deepEqual(lines(log.requests[0]), [['Gum · Branch total', '16 → 12'], ['01/09/2026 · Expired', '2 → 0'], ['01/11/2026', '6 → 4'], ['branch', 'Main']].map(([name, value]) => [name === 'branch' ? 'Branch' : name, value]))
  assert.equal(log.requests[0].message, '1 product will be set. Cancel changes no stock.')
  assert.deepEqual(log.sets.map(withoutId), [{ type: 'set', setScope: 'lot', productId: 61, branchId: TASK_BRANCH, total: 12, expectedBranchQuantity: 16,
    lots: [{ batchId: 81, quantity: 0, expectedLotQuantity: 2 }, { batchId: 82, quantity: 4, expectedLotQuantity: 6 }], stock_reason: 'Correction', reason: 'Inventory check: Recount' }])
}
{ // what the counter said goes with the Set, is listed in the question and is not asked again
  const said = { ...branchUnit(71, 'Jam', 5, 7), stock_reason: 'Broken', note: 'Lid split' }
  let asked = 0
  const { log, result } = run({ differences: [said], askCauses: async () => { asked += 1; return null } })
  await result
  assert.equal(asked, 0)
  assert.deepEqual(lines(log.requests[0]).slice(0, 2), [['Jam · Branch total', '7 → 5'], ['Broken', 'Lid split']])
  assert.deepEqual(log.sets.map(withoutId), [{ type: 'set', setScope: 'branch', productId: 71, branchId: TASK_BRANCH, batchId: 971, quantity: 5, expectedBranchQuantity: 7, stock_reason: 'Broken', reason: 'Inventory check: Lid split' }])
}
const wrote = (sets: readonly unknown[]) => (sets as Array<Record<string, unknown>>).map(body => [body.productId, body.stock_reason, body.reason])
{ // stock that goes down with no reason: one question for all of them, each starting from its counter's note; what needs none is set first
  const questions: Array<Parameters<ApproveFlowDeps['askCauses']>[0]> = []
  const { log, result } = run({ differences: [{ ...branchUnit(72, 'Tea', 3, 9), note: 'Box empty' }, branchUnit(73, 'Rice', 1, 4), { ...branchUnit(74, 'Salt', 9, 4), note: 'Behind the shelf' }],
    askCauses: async asked => { questions.push(asked); return new Map([[72, { reason: 'Missing', note: ' Not on the shelf ' }], [73, { reason: 'Broken', note: 'Bag torn' }]]) } })
  await result
  assert.deepEqual(questions, [[{ id: 72, asks: 'reason-note', rows: [{ label: 'Tea · Branch total', value: '9 → 3' }], says: { reason: '', note: 'Box empty' }, refusals: 0 }, { id: 73, asks: 'reason-note', rows: [{ label: 'Rice · Branch total', value: '4 → 1' }], says: { reason: '', note: '' }, refusals: 0 }]], 'a raised product with a note is not asked')
  assert.deepEqual(wrote(log.sets), [[74, undefined, 'Inventory check: Behind the shelf'], [72, 'Missing', 'Inventory check: Not on the shelf'], [73, 'Broken', 'Inventory check: Bag torn']])
  assert.equal(log.notes.at(-1), 'Stock set for 3 products')
}
{ // going back from that question: what is set stays set, and the result names what is still open
  const { log, result } = run({ differences: [branchUnit(78, 'Fish', 1, 4), { ...branchUnit(79, 'Nuts', 9, 4), note: 'Two bags' }], askCauses: async () => null })
  await result
  assert.deepEqual(wrote(log.sets), [[79, undefined, 'Inventory check: Two bags']])
  assert.equal(log.notes.at(-1), 'Stock set for 1 products. 1 not set.')
  assert.ok(lines(log.requests.at(-1)!).some(([name]) => name.startsWith('Fish')), JSON.stringify(log.requests.at(-1)))
}
{ // the reason left the list since the count: refused, asked again red with what was said, and sent under a new id; the product before it is not sent again
  const questions: Array<Parameters<ApproveFlowDeps['askCauses']>[0]> = [], sent: Array<Record<string, unknown>> = []
  const { log, result } = run({ differences: [{ ...branchUnit(76, 'Milk', 2, 5), stock_reason: 'Broken', note: 'Torn' }, { ...branchUnit(77, 'Corn', 2, 5), stock_reason: 'Rats', note: 'Bag open' }],
    askCauses: async asked => { questions.push(asked); return new Map([[77, { reason: 'Broken', note: asked[0].says.note }]]) },
    setStock: async body => { sent.push(body); if ((body as { stock_reason?: string }).stock_reason === 'Rats') throw Object.assign(new Error('x'), { status: 400, code: 'stock_reason_required' }); return {} } })
  await result
  assert.deepEqual(questions.map(asked => asked.map(line => [line.id, line.says, line.refusals])), [[[77, { reason: 'Rats', note: 'Bag open' }, 1]]])
  assert.deepEqual(wrote(sent), [[76, 'Broken', 'Inventory check: Torn'], [77, 'Rats', 'Inventory check: Bag open'], [77, 'Broken', 'Inventory check: Bag open']])
  assert.notEqual(sent[1].client_request_id, sent[2].client_request_id)
  assert.equal(log.notes.at(-1), 'Stock set for 2 products')
}
{ // the sentence the server recorded when a counter gave no note is not a note, so it is asked
  const { log, result } = run({ differences: [{ ...branchUnit(75, 'Oil', 9, 4), note: 'Count differs from stock' }] })
  await result
  assert.equal((log.sets[0] as unknown as { reason: string }).reason, 'Inventory check: Recount')
}
{ // one date holds the whole difference: the same shape
  const { log, result } = run({ differences: [spreadUnit(62, 'Tea', 19, 16, [[91, '2026-09-01', 2, 5]])] })
  await result
  assert.deepEqual(log.sets.map(withoutId), [{ type: 'set', setScope: 'lot', productId: 62, branchId: TASK_BRANCH, total: 19, expectedBranchQuantity: 16, lots: [{ batchId: 91, quantity: 5, expectedLotQuantity: 2 }], reason: 'Inventory check: Recount' }])
}
{ // the listed-products limit never cuts a product's dates
  const several = Array.from({ length: SET_REVIEW_ROWS + 1 }, (_, index) => spreadUnit(100 + index, `Q${index}`, 1, 5, [[1000 + index * 2, '2026-09-01', 2, 0], [1001 + index * 2, '2026-10-01', 3, 1]]))
  const shown = lines(stockSetReview(t, several, 'Main'))
  assert.equal(shown.length, SET_REVIEW_ROWS * 3 + 2); assert.deepEqual(shown.at(-2), ['and 1 more', ''])
}
{ // figures the same but the spread changed by the second read: asked again, the first spread never sent
  const changed = spreadUnit(61, 'Gum', 12, 16, [[81, '2026-09-01', 1, 0], [82, '2026-11-01', 7, 4]])
  const { log, result } = run({ differences: [gum()], fresh: [[changed]], confirms: [true, false] })
  await result
  assert.equal(log.asks.length, 2); assert.equal(log.sets.length, 0)
}
{ // the request id of a spread carries its figures
  const sent: string[] = []
  const send = async (differences: InventoryCheckStockDifference[]) => { await run({ differences, setStock: async body => { sent.push(body.client_request_id); throw new Error('lost') } }).result }
  await send([gum()]); await send([gum()]); await send([spreadUnit(61, 'Gum', 12, 16, [[81, '2026-09-01', 1, 0], [82, '2026-11-01', 7, 4]])])
  assert.equal(sent[0], sent[1]); assert.notEqual(sent[1], sent[2])
}

console.log('PASS inventory check task approve')
