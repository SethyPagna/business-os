// D4 (owner, 4 Dec 2026): the details of a task: who issued it and when, who is doing it, progress, approval, how it ended, the history.
// Run: node tests/inventoryCheckTaskDetails.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { InventoryCheckTask, InventoryCheckTaskDetails } from '../src/api/inventoryChecksTransport.ts'
import { closedHowText, detailRows, eventText, provisionalDetails } from '../src/components/inventory/inventoryCheckTaskDetailsText.ts'

const t = () => undefined
const base = { id: 'task-1', task_no: 4, title: 'Shelf A', status: 'open', approval_state: null, total: 5, done: 5, issued_at: '2026-12-01T01:00:00Z', issued_by: 'boss', picked_up_by: 'dara', picked_up_at: '2026-12-01T02:00:00Z', closed_at: null, can_approve: false } as unknown as InventoryCheckTask
const detailsOf = (over: Partial<InventoryCheckTaskDetails> = {}, task: Partial<InventoryCheckTask> = {}): InventoryCheckTaskDetails => ({
  ...provisionalDetails({ ...base, ...task } as InventoryCheckTask), ...over })
const value = (details: InventoryCheckTaskDetails, id: string) => detailRows(t, details).find(row => row.id === id)?.value

{ // the first frame is already full: everything the board row knows
  const rows = detailRows(t, provisionalDetails(base))
  assert.deepEqual(rows.map(row => row.id), ['state', 'issued', 'doing', 'progress'])
  assert.equal(value(provisionalDetails(base), 'state'), 'Open'); assert.equal(value(provisionalDetails(base), 'progress'), '5/5')
  assert.match(value(provisionalDetails(base), 'issued') ?? '', /^@boss · /); assert.match(value(provisionalDetails(base), 'doing') ?? '', /^@dara · since /)
}
assert.equal(value(detailsOf({}, { picked_up_by: null, picked_up_at: null }), 'doing'), 'Nobody yet')
{ // waiting for approval
  const waiting = detailsOf({}, { approval_state: 'waiting', waiting_at: '2026-12-02T03:00:00Z' })
  assert.equal(value(waiting, 'state'), 'Waiting for approval'); assert.match(value(waiting, 'approval') ?? '', /^Waiting for approval · /)
}
{ // approved: who and when
  const approved = detailsOf({ closed: { at: '2026-12-03T04:00:00Z', how: 'approval', by: 'boss' }, approval: { state: 'approved', waiting_at: null, approved_by: 'boss', approved_at: '2026-12-03T04:00:00Z' } }, { status: 'closed', approval_state: 'approved', closed_at: '2026-12-03T04:00:00Z' })
  assert.equal(value(approved, 'state'), 'Approved'); assert.match(value(approved, 'closed') ?? '', /^Approved by @boss · /)
}
{ // closed by hand while waiting: NOT an approval, and said so with who and when
  const unapproved = detailsOf({ closed: { at: '2026-12-03T05:00:00Z', how: 'unapproved', by: 'sok' }, approval: { state: null, waiting_at: null, approved_by: null, approved_at: null } }, { status: 'closed', approval_state: null, closed_at: '2026-12-03T05:00:00Z' })
  assert.match(value(unapproved, 'closed') ?? '', /^Closed without approval · @sok · /); assert.equal(value(unapproved, 'state'), 'Closed')
  assert.doesNotMatch(value(unapproved, 'closed') ?? '', /Approved by/)
}
assert.match(closedHowText(t, { at: '2026-12-03T05:00:00Z', how: 'hand', by: 'boss' }, { state: null, waiting_at: null, approved_by: null, approved_at: null }), /^Closed by hand · @boss/)
assert.match(closedHowText(t, { at: '2026-12-03T05:00:00Z', how: 'auto', by: null }, { state: null, waiting_at: null, approved_by: null, approved_at: null }), /^Closed automatically/)
for (const [code, text] of [['issued', 'Issued'], ['picked_up', 'Picked up'], ['handed_back', 'Handed back'], ['waiting_for_approval', 'Waiting for approval'], ['approved', 'Approved'], ['closed', 'Closed'], ['closed_without_approval', 'Closed without approval']] as const) {
  assert.match(eventText(t, { at: '2026-12-02T03:00:00Z', code, by: 'dara' }), new RegExp(`^${text} · @dara · `), code)
}
assert.match(eventText(t, { at: '2026-12-02T03:00:00Z', code: 'reopened', by: null, reason: 'count_reopened' }), /^Reopened: a count was taken back · /)
assert.match(eventText(t, { at: '2026-12-02T03:00:00Z', code: 'brand_new' as never, by: null }), /^brand_new · /, 'a code this screen does not know is shown, never dropped')

const taskList = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTasksList.tsx', import.meta.url), 'utf8')
assert.match(taskList, /\{task\.can_close \? <button[^>]*data-task-action="close"/, 'Close is drawn from the Worker flag can_close alone, never from the issue permission')
assert.doesNotMatch(taskList, /canIssue/, 'no permission name in the task actions')
const sheet = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTaskDetails.tsx', import.meta.url), 'utf8')
assert.match(sheet, /readInventoryCheckTaskDetails\(task\.id/, 'the sheet reads the details route')
assert.match(sheet, /canApprove && onApprove/, 'Approve in the sheet follows the details can_approve, not the permission alone')
const page = fs.readFileSync(new URL('../src/components/inventory/InventoryChecksPage.tsx', import.meta.url), 'utf8')
assert.match(page, /onDetails=\{task => setDetailsId\(task\.id\)\}/, 'the board row opens the sheet'); assert.match(page, /onDetails=\{\(\) => setDetailsId\(taskRow\.id\)\}/, 'and so does the task bar')
console.log('PASS inventory check task details')
