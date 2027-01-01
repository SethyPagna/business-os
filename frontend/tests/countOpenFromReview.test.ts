// "Open" on Review & Logs (utils/countOpenRequest.ts) lands on that task's or that count's sheet of the Inventory Tasks
// board, the real page, where Approve asks everything it must. Closing the sheet ends the request.
// Run: node tests/countOpenFromReview.test.ts
import assert from 'node:assert/strict'
import { createTasksWorld, open, pack, task, type Surface } from './inventoryCheckTasksWorld.ts'

const asker = globalThis as unknown as { __askCountOpen: (request: { kind: 'task' | 'count'; id: string }) => void }
const world = await createTasksWorld({ mutateSource: (key, code) => (key === 'utils/countOpenRequest.ts' ? `${code}\n;globalThis.__askCountOpen = askCountOpen\n` : code) })
const count = { id: 'c-wait', branch_id: 1, created_by: 7, title: 'Quick count', status: 'closed', revision: 1, started_at: '2026-11-20T02:00:00.000Z',
  updated_at: '2026-11-20T03:00:00.000Z', closed_at: '2026-11-20T03:00:00.000Z', scope: { membership: 'submission' }, branch_name: 'Main', creator_name: 'sok',
  progress: { total: 4, done: 3, issue: 1, unstarted: 0 }, review: { state: 'waiting', waiting_at: '2026-11-20T03:00:00.000Z', approved_at: null, can_approve: true } }
world.board = [task('held', { task_no: 7, total: 4, done: 4, picked_up_by: 'dara', can_pickup: false })]
world.outside = { active: [count], done: [] }

const sheets = (surface: Surface) => surface.findAll((node) => node.getAttribute('data-count-details') !== null || node.getAttribute('data-task-details') !== null)
  .map((node) => node.getAttribute('data-count-details') ?? node.getAttribute('data-task-details'))
const mount = async () => { open('tasks'); return world.mount() }

const first = await mount()
assert.deepEqual(sheets(first), [], 'nothing is open by itself')
asker.__askCountOpen({ kind: 'count', id: 'c-wait' })
await first.waitFor(() => sheets(first).join() === 'c-wait', 'the count\'s sheet, asked while the board shows')
await first.unmount()

asker.__askCountOpen({ kind: 'task', id: 'held' })
const second = await mount()
await second.waitFor(() => sheets(second).join() === 'held', 'the task\'s sheet, asked before the page was there (one branch: the board draws again)')
await second.settle()
assert.deepEqual(sheets(second), ['held'], 'and it stays')
await second.click(second.button(pack('en').close))
await second.unmount()

const third = await mount()
assert.deepEqual(sheets(third), [], 'closed, it is not asked for again')
await third.unmount()
await world.harness.close()
console.log('PASS Open on Review & Logs lands on that task or count, until its sheet is closed')
