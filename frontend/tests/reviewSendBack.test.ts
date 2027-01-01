// Send back on the request cards (the REAL queue), and the counts that wait on Review & Logs (the REAL card).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, accessibleText, type MountedSurface, type MemoryNode } from './mountedComponentHarness.ts'

const words = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const harness = await createHarness({ observe: ['api/http.ts', 'components/review/messageRequests.ts', 'components/shared/waitingApprovals.ts'] })
const buttons = (surface: MountedSurface, name: string) => surface.findAll((node) => node.tagName === 'BUTTON' && accessibleText(node) === name)
const dialog = (surface: MountedSurface): MemoryNode => surface.find((node) => node.getAttribute('role') === 'dialog' || node.getAttribute('role') === 'alertdialog', 'the dialog')

const row = {
  id: 41, section: 'fees', action_type: 'delete', entity_type: 'fee', entity_id: 7, payload_json: '{}', summary: 'Delete fee #7: Staff lunch', status: 'open',
  requested_by: 2, requested_by_name: 'Cashier', reviewed_by: null, reviewed_by_name: null, reviewed_at: null, reject_reason: null,
  created_at: '2026-10-13T03:00:00Z', updated_at: '2026-10-13T03:00:00Z',
}
const sent = { ...row, reviewed_by: 1, reviewed_by_name: 'Dara', reviewed_at: '2026-10-13T04:00:00Z', reject_reason: 'Wrong fee' }

async function queue(userId: number, tier: 'full' | 'none', rows: unknown[], returned = 0) {
  const calls: unknown[][] = []
  const surface = await harness.mount({
    component: 'components/review/ReviewQueue.tsx', props: { messages: true, returned },
    app: {
      page: 'notes', t: (key: string) => words[key] || '', notify: () => {}, getPermissionTier: (key: string) => key === 'review' ? tier : 'full',
      can: () => true, hasPermission: () => tier === 'full', navigateTo: () => {}, user: { id: userId },
    },
    doubles: {
      'api/http.ts': { cacheInvalidate: () => {} },
      'components/review/messageRequests.ts': {
        getMessageRequests: async () => ({ data: rows }),
        sendBackRequest: async (id: number, reason: string) => { calls.push(['send-back', id, reason]) },
        sendRequestAgain: async (id: number) => { calls.push(['again', id]) },
        withdrawRequest: async (id: number) => { calls.push(['withdraw', id]) },
      },
      'components/shared/waitingApprovals.ts': { useNoApprovalPopups: () => {} },
      'api/reviewQueueTransport.ts': { getPendingActions: async () => ({ data: rows }) },
    },
  })
  return { surface, calls }
}

async function waitingCounts(may: boolean) {
  const calls: unknown[][] = [], reads: string[] = []
  const surface = await harness.mount({
    component: 'components/review/WaitingCounts.tsx', props: {},
    app: { page: 'review', t: (key: string) => words[key] || '', notify: () => {}, hasPermission: () => may, navigateTo: (page: string) => { calls.push(['go', page]) } },
    doubles: {
      'api/branchTransport.ts': { getBranches: async () => { reads.push('branches'); return [{ id: 1, name: 'Toul Kork' }, { id: 2, name: 'Riverside' }] } },
      'api/inventoryChecksTransport.ts': {
        readInventoryCheckTasks: async (ids: string) => {
          reads.push(`tasks ${ids}`)
          return { items: [
            { id: 'tk', task_no: 5, title: 'Shelf A', status: 'open', approval_state: 'waiting', waiting_at: '2026-10-13T03:00:00Z', branch_id: 2, revision: 3, can_approve: true },
            { id: 'mine', task_no: 6, title: 'Shelf B', status: 'open', approval_state: 'waiting', waiting_at: '2026-10-13T03:00:00Z', branch_id: 1, revision: 1, can_approve: false, approve_blocked: 'own_count' },
            { id: 'open', task_no: 7, title: 'Shelf C', status: 'open', approval_state: null, branch_id: 1, revision: 1 },
          ] }
        },
        readInventoryCheckSessions: async (params: { approval?: string }) => {
          reads.push(`counts ${params.approval}`)
          return { items: [
            { id: 'c1', title: 'Quick count', branch_id: 1, branch_name: 'Toul Kork', revision: 4, updated_at: '2026-10-13T02:00:00Z', review: { state: 'waiting', waiting_at: '2026-10-13T02:00:00Z', can_approve: true } },
            { id: 'c2', title: 'Stock count', branch_id: 1, branch_name: 'Toul Kork', revision: 2, updated_at: '2026-10-13T02:00:00Z', approval: { status: 'pending' }, review: { state: 'waiting', can_approve: false } },
          ] }
        },
        captureInventoryCheckWriteScope: () => ({}),
        approveInventoryCheckTask: async (_scope: unknown, id: string, requestId: string, seenAt: string) => { calls.push(['task', id, Boolean(requestId), seenAt]) },
        approveInventoryCheckCount: async (_scope: unknown, id: string, requestId: string, revision: number) => { calls.push(['count', id, Boolean(requestId), revision]) },
      },
    },
  })
  return { surface, calls, reads }
}

try {
  const reviewer = await queue(1, 'full', [row])
  for (const name of [words.approve, words.review_send_back, words.reject]) assert.equal(buttons(reviewer.surface, name).length, 1, name)
  await reviewer.surface.click(buttons(reviewer.surface, words.review_send_back)[0])
  const confirm = () => reviewer.surface.button(words.review_send_back, dialog(reviewer.surface))
  assert.equal(confirm().getAttribute('disabled') !== null, true, 'a reason is needed')
  assert.ok(reviewer.surface.text().includes(words.review_send_back_prompt))
  await reviewer.surface.type(reviewer.surface.find((node) => node.tagName === 'TEXTAREA', 'the note'), 'Wrong fee')
  await reviewer.surface.click(confirm())
  assert.deepEqual(reviewer.calls, [['send-back', 41, 'Wrong fee']])
  console.log('PASS a reviewer sends a request back with a note')
  await reviewer.surface.unmount()

  const after = await queue(1, 'full', [sent], 0)
  assert.ok(after.surface.text().includes(words.review_sent_back) && after.surface.text().includes('Wrong fee'), 'the note is in sight')
  assert.equal(buttons(after.surface, words.approve).length, 1, 'it may still be approved')
  assert.equal(buttons(after.surface, words.reject).length, 1)
  assert.equal(buttons(after.surface, words.review_send_back).length, 0, 'it is not sent back twice')
  assert.equal(buttons(after.surface, words.review_send_again).length, 0, 'only the person who asked sends it again')
  await after.surface.unmount()
  const own = await queue(1, 'full', [{ ...row, requested_by: 1 }])
  assert.equal(buttons(own.surface, words.review_send_back).length, 0, 'nobody sends their own request back')
  await own.surface.unmount()
  console.log('PASS a sent back request shows its note and is answered only as it should be')

  const asker = await queue(2, 'none', [sent])
  assert.equal(buttons(asker.surface, words.approve).length, 0)
  await asker.surface.click(buttons(asker.surface, words.review_send_again)[0])
  assert.deepEqual(asker.calls, [['again', 41]])
  await asker.surface.click(buttons(asker.surface, words.review_withdraw)[0])
  assert.deepEqual(asker.calls.length, 1, 'withdrawing asks first')
  assert.equal(asker.surface.findAll((node) => node.tagName === 'TEXTAREA').length, 0)
  await asker.surface.click(asker.surface.button(words.review_withdraw, dialog(asker.surface)))
  assert.deepEqual(asker.calls.at(-1), ['withdraw', 41])
  await asker.surface.unmount()
  console.log('PASS the person who asked sends it again or withdraws it')

  const dropped = await queue(2, 'none', [{ ...row, status: 'rejected', reviewed_by: 2, reviewed_by_name: 'Cashier' }])
  assert.ok(dropped.surface.text().includes(words.review_withdrawn))
  assert.ok(!dropped.surface.text().includes(words.reviewed_by), 'nobody reviewed it')
  await dropped.surface.unmount()
  const chips = await queue(1, 'full', [sent], 2)
  assert.equal(buttons(chips.surface, `${words.messages_mine} (2)`).length, 1, 'what came back to me is counted on Mine')
  await chips.surface.unmount()
  console.log('PASS a withdrawn request says so, and Mine counts what came back')

  const counts = await waitingCounts(true)
  await counts.surface.waitFor(() => counts.surface.text().includes('Shelf A'), 'the waiting counts')
  assert.deepEqual(counts.reads, ['branches', 'tasks 1,2', 'counts pending'])
  const text = counts.surface.text()
  for (const here of ['T-5 · Shelf A', 'Riverside', 'Quick count', 'Stock count', words.inventory_check_task_own_count]) assert.ok(text.includes(here), here)
  assert.ok(!text.includes('Shelf C'), 'a task still being counted does not wait')
  assert.equal(buttons(counts.surface, words.approve).length, 2, 'not the own count, and not the one with a stock approval')
  await counts.surface.click(buttons(counts.surface, words.approve)[0])
  assert.equal(counts.calls.length, 0, 'approving asks first')
  await counts.surface.click(counts.surface.button(words.approve, dialog(counts.surface)))
  assert.deepEqual(counts.calls.at(-1), ['task', 'tk', true, '2026-10-13T03:00:00Z'])
  await counts.surface.click(buttons(counts.surface, words.approve)[1])
  await counts.surface.click(counts.surface.button(words.approve, dialog(counts.surface)))
  assert.deepEqual(counts.calls.at(-1), ['count', 'c1', true, 4])
  await counts.surface.click(buttons(counts.surface, words.view_details)[0])
  assert.deepEqual(counts.calls.at(-1), ['go', 'inventory'])
  await counts.surface.unmount()
  console.log('PASS waiting counts are listed and approved by their own routes')

  const other = await waitingCounts(false)
  await other.surface.settle()
  assert.deepEqual(other.reads, [], 'nothing is read for a person who may not approve counts')
  assert.equal(other.surface.findAll((node) => node.tagName === 'SECTION').length, 0)
  await other.surface.unmount()
  console.log('PASS nobody else reads or sees them')
} finally {
  await harness.close()
}
