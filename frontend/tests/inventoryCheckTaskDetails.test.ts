// The facts and history of a task, shown in its sheet (owner, 4 Dec and 25 Dec 2026): date, products, counted, who picked it up, who created it, differences, how it ended, the history.
// Run: node tests/inventoryCheckTaskDetails.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { InventoryCheckTask, InventoryCheckTaskDetails } from '../src/api/inventoryChecksTransport.ts'
import { closedHowText, completeDetails, detailRows, eventText, historyLines, provisionalDetails } from '../src/components/inventory/inventoryCheckTaskDetailsText.ts'

const t = () => undefined
const base = { id: 'task-1', task_no: 4, title: 'Shelf A', status: 'open', approval_state: null, total: 5, done: 5, issued_at: '2026-12-01T01:00:00Z', issued_by: 'boss', picked_up_by: 'dara', picked_up_at: '2026-12-01T02:00:00Z', closed_at: null, can_approve: false } as unknown as InventoryCheckTask
const detailsOf = (over: Partial<InventoryCheckTaskDetails> = {}, task: Partial<InventoryCheckTask> = {}): InventoryCheckTaskDetails => ({
  ...provisionalDetails({ ...base, ...task } as InventoryCheckTask), ...over })
const value = (details: InventoryCheckTaskDetails, id: string) => detailRows(t, details).find(row => row.id === id)?.value

const FIRST_FRAME = ['date', 'products', 'counted', 'picked_up', 'created_by']
{ // the first frame is already full: everything the board row knows
  const rows = detailRows(t, provisionalDetails(base))
  assert.deepEqual(rows.map(row => row.id), FIRST_FRAME)
  assert.equal(value(provisionalDetails(base), 'products'), '5'); assert.equal(value(provisionalDetails(base), 'counted'), '5/5')
  assert.equal(value(provisionalDetails(base), 'created_by'), '@boss'); assert.match(value(provisionalDetails(base), 'picked_up') ?? '', /^@dara · /)
}
assert.equal(value(detailsOf({}, { picked_up_by: null, picked_up_at: null }), 'picked_up'), 'Nobody yet')
// the state is the sheet's chip and, with its time, a history line: not a fact row of its own
assert.deepEqual(detailRows(t, detailsOf({}, { approval_state: 'waiting', waiting_at: '2026-12-02T03:00:00Z' })).map(row => row.id), FIRST_FRAME)
assert.equal(detailRows(t, provisionalDetails(base), 2).find(row => row.id === 'differences')?.value, '2')
{ // approved: who and when
  const approved = detailsOf({ closed: { at: '2026-12-03T04:00:00Z', how: 'approval', by: 'boss' }, approval: { state: 'approved', waiting_at: null, approved_by: 'boss', approved_at: '2026-12-03T04:00:00Z' } }, { status: 'closed', approval_state: 'approved', closed_at: '2026-12-03T04:00:00Z' })
  assert.match(value(approved, 'closed') ?? '', /^Approved by @boss · /)
}
{ // closed by hand while waiting: NOT an approval, and said so with who and when
  const unapproved = detailsOf({ closed: { at: '2026-12-03T05:00:00Z', how: 'unapproved', by: 'sok' }, approval: { state: null, waiting_at: null, approved_by: null, approved_at: null } }, { status: 'closed', approval_state: null, closed_at: '2026-12-03T05:00:00Z' })
  assert.match(value(unapproved, 'closed') ?? '', /^Closed without approval · @sok · /)
  assert.doesNotMatch(value(unapproved, 'closed') ?? '', /Approved by/)
}
assert.match(closedHowText(t, { at: '2026-12-03T05:00:00Z', how: 'hand', by: 'boss' }, { state: null, waiting_at: null, approved_by: null, approved_at: null }), /^Closed by hand · @boss/)
assert.match(closedHowText(t, { at: '2026-12-03T05:00:00Z', how: 'auto', by: null }, { state: null, waiting_at: null, approved_by: null, approved_at: null }), /^Closed automatically/)
for (const [code, text] of [['issued', 'Issued'], ['picked_up', 'Picked up'], ['handed_back', 'Handed back'], ['waiting_for_approval', 'Attention!'], ['approved', 'Approved'], ['closed', 'Closed'], ['closed_without_approval', 'Closed without approval']] as const) {
  assert.match(eventText(t, { at: '2026-12-02T03:00:00Z', code, by: 'dara' }), new RegExp(`^${text} · @dara · `), code)
}
assert.match(eventText(t, { at: '2026-12-02T03:00:00Z', code: 'reopened', by: null, reason: 'count_reopened' }), /^Reopened: a count was taken back · /)
assert.match(eventText(t, { at: '2026-12-02T03:00:00Z', code: 'brand_new' as never, by: null }), /^brand_new · /, 'a code this screen does not know is shown, never dropped')

const taskList = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTasksList.tsx', import.meta.url), 'utf8')
assert.doesNotMatch(taskList, /canIssue|data-task-action="close"/, 'the row has no Close button and no permission name')
const sheet = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTaskDetails.tsx', import.meta.url), 'utf8')
assert.match(sheet, /current\.can_close \|\| \(blocked && canIssue\)[\s\S]{0,300}off: !current\.can_close/, 'Close is live only by the Worker flag can_close; the issue permission only decides whether a greyed one is drawn')
assert.match(sheet, /readInventoryCheckTaskDetails\(task\.id/, 'the sheet reads the details route')
assert.match(sheet, /current\.can_approve === true \|\| blocked \? button\('approve'/, 'Approve in the sheet follows the Worker flag, not the permission alone')
const page = fs.readFileSync(new URL('../src/components/inventory/InventoryChecksPage.tsx', import.meta.url), 'utf8')
assert.match(page, /onDetails=\{task => openSheet\('task', task\.id\)\}/, 'the board row opens the sheet'); assert.match(page, /setDetailsId\(kind === 'task' \? id : ''\); setCountId\(kind === 'count' \? id : ''\)/, 'one sheet at a time beside the list'); assert.match(page, /onMore=\{\(\) => setDetailsId\(taskRow\.id\)\}/, 'and so does the "..." of the task bar')
{ // one person completed the count and approved it: one line and one name (owner, 25 Dec)
  const events = [
    { at: '2026-12-03T04:00:00Z', code: 'approved', by: 'boss' }, { at: '2026-12-03T03:00:00Z', code: 'waiting_for_approval', by: 'boss' },
    { at: '2026-12-01T01:00:00Z', code: 'issued', by: 'boss' },
  ] as InventoryCheckTaskDetails['events']
  const lines = historyLines(t, events)
  assert.deepEqual(lines.map(line => line.code), ['approved', 'issued'])
  assert.match(lines[0].text, /^Counted and approved by @boss · /)
  const two = historyLines(t, events.map(event => event.code === 'waiting_for_approval' ? { ...event, by: 'dara' } : event))
  assert.deepEqual(two.map(line => line.code), ['approved', 'waiting_for_approval', 'issued'], 'two people keep two lines')
  const reopened = historyLines(t, [events[0], { at: '2026-12-03T03:30:00Z', code: 'reopened', by: 'boss' }, events[1]])
  assert.equal(reopened.length, 3, 'a count before a reopening is not the approved one')
  const closedAt = { closed: { at: '2026-12-03T04:00:00Z', how: 'approval' as const, by: 'boss' }, approval: { state: 'approved' as const, waiting_at: null, approved_by: 'boss', approved_at: '2026-12-03T04:00:00Z' } }
  assert.match(value(detailsOf({ ...closedAt, events }), 'closed') ?? '', /^Counted and approved by @boss · /)
  assert.match(value(detailsOf(closedAt), 'closed') ?? '', /^Approved by @boss · /, 'without the history nothing is claimed about the count')
}
{ // an answer without its fields must not reach the sheet (it threw and took the page down)
  assert.equal(completeDetails({}), false)
  assert.equal(completeDetails(null), false)
  assert.equal(completeDetails({ ...provisionalDetails(base), events: undefined }), false)
  assert.equal(completeDetails(provisionalDetails(base)), true)
  assert.match(sheet, /if \(completeDetails\(answer\)\) setDetails\(answer\); else setFailed\(true\)/, 'an incomplete answer is the error line with Retry')
  const controls = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckSalesControls.tsx', import.meta.url), 'utf8')
  assert.match(controls, /touch \? 'h-11 lg:h-10[^']*' : 'h-8/, 'the period buttons are finger-sized where the page asks')
}
console.log('PASS inventory check task details')
