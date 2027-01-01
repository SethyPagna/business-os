// "Open" on Review & Logs (utils/countOpenRequest.ts) lands on that task's or that count's sheet of the Inventory Tasks
// board, the real page, where Approve asks everything it must. Closing the sheet ends the request.
// Run: node tests/countOpenFromReview.test.ts
import assert from 'node:assert/strict'
import { createTasksWorld, open, pack, task, type Surface } from './inventoryCheckTasksWorld.ts'

const asker = globalThis as unknown as { __askCountOpen: (request: { kind: 'task' | 'count'; id: string; branchId?: string }) => void }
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

// The board was last left on another branch, with one day and "Mine" chosen.
{
  const shop = await createTasksWorld({ branches: [{ id: 1, name: 'Main' }, { id: 2, name: 'Second' }], mutateSource: (key, code) => (key === 'utils/countOpenRequest.ts' ? `${code}\n;globalThis.__askCountOpen = askCountOpen\n` : code) })
  const words = pack('en')
  shop.oneBranchRows = true
  shop.board = [task('away', { task_no: 8, branch_id: 2, total: 4, done: 4, picked_up_by: 'dara', can_pickup: false })]
  shop.outside = { active: [{ ...count, id: 'c-two', branch_id: 2, branch_name: 'Second' }], done: [] }
  const pick = async (surface: Surface, key: string) => {
    const menu = () => surface.findAll((node) => node.getAttribute('data-branch-pick-row') !== null).length > 0
    const chip = () => surface.find((node) => node.getAttribute('data-branch-pick') === 'chip', 'branch chip').querySelectorAll('button')[0]
    if (!menu()) await surface.click(chip())
    await surface.click(surface.find((node) => node.getAttribute('data-branch-pick-row') === key, `branch row ${key}`))
    if (menu()) await surface.click(chip())
  }
  const last = (route: string) => shop.ofRoute(route).at(-1)!.params
  open('tasks')
  const board = await shop.mount()
  await pick(board, '1')
  await board.click(board.find((node) => node.tagName === 'BUTTON' && node.textContent === words.today, words.today))
  await board.click(board.find((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.filters, 'Filters'))
  const creator = () => board.find((node) => node.getAttribute('data-filter-menu-section') === 'creator', 'created by')
  if (!creator().querySelectorAll('[role="option"]').length) await board.click(board.button(/./, creator()))
  await board.click(board.find((node) => node.getAttribute('role') === 'option' && creator().contains(node) && node.textContent === words.inventory_check_filter_creator_mine, 'Mine'))
  assert.deepEqual([String(last('tasks').branchId), last('tasks').mine, Boolean(last('tasks').startDate)], ['1', 1, true], 'the board as it was left')

  asker.__askCountOpen({ kind: 'count', id: 'c-two', branchId: '2' })
  await board.waitFor(() => sheets(board).join() === 'c-two', 'the count\'s sheet, whatever the board was left on')
  for (const route of ['tasks', 'outside']) assert.deepEqual([String(last(route).branchId), last(route).mine, last(route).startDate], ['2', undefined, undefined], route)
  await board.click(board.button(words.close))
  asker.__askCountOpen({ kind: 'task', id: 'away', branchId: '2' })
  await board.waitFor(() => sheets(board).join() === 'away', 'and a task\'s')
  await board.click(board.button(words.close))
  console.log('PASS Open shows the record whatever branch, day or creator the board was left on')

  // A record that is not listed (decided meanwhile): choosing anything on the board ends the request.
  asker.__askCountOpen({ kind: 'count', id: 'c-late', branchId: '2' })
  await board.settle()
  assert.deepEqual(sheets(board), [])
  await pick(board, '1')
  shop.outside.active.push({ ...count, id: 'c-late', branch_id: 2 })
  await pick(board, '2')
  await board.settle()
  assert.deepEqual(sheets(board), [], 'its sheet does not turn up later')
  console.log('PASS an Open that found nothing does not pop up later')
  await board.unmount()
  await shop.harness.close()
}
