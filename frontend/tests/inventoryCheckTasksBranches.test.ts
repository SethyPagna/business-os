import assert from 'node:assert/strict'
import { createTasksWorld, open, pack, task, taskRowOf, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'

// Owner, 27 Dec 2026 (A240): the Tasks page looks at All branches, one or several, chosen on its header row. Issuing a task needs exactly one branch.
const world = await createTasksWorld({ branches: [{ id: 1, name: 'Main' }, { id: 2, name: 'Second' }] })
const words = pack('en')
world.user = viewerUser('admin')

const listed = (surface: Surface) => surface.findAll(node => node.getAttribute('data-inventory-check-task') !== null).map(node => node.getAttribute('data-inventory-check-task'))
const asked = () => String(world.ofRoute('tasks').at(-1)!.params.branchId)
const pick = async (surface: Surface, key: string) => {
  if (!surface.findAll(node => node.getAttribute('data-branch-pick-row') !== null).length) await surface.click(surface.find(node => node.getAttribute('data-branch-pick') === 'chip', 'branch chip').querySelectorAll('button')[0])
  await surface.click(surface.find(node => node.getAttribute('data-branch-pick-row') === key, `branch row ${key}`))
  // A tick is sent when the menu closes; All closes it by itself.
  if (surface.findAll(node => node.getAttribute('data-branch-pick-row') !== null).length) await surface.click(surface.find(node => node.getAttribute('data-branch-pick') === 'chip', 'branch chip').querySelectorAll('button')[0])
}
const issue = (surface: Surface) => surface.find(node => node.getAttribute('data-task-issue') !== null, 'Issue')

forgetDeviceDrafts(); world.calls.length = 0
world.board = [task('a', { task_no: 2, total: 4, done: 1 }), task('b', { task_no: 1, branch_id: 2, total: 3, done: 0 })]
open('tasks')
const surface = await world.mount()
const header = surface.find(node => node.getAttribute('data-inventory-check-tasks-header') !== null, 'tasks header')
assert.equal(header.querySelectorAll('[data-branch-pick]').length, 1, 'the branch chip is on the header row')
assert.equal(asked(), '1,2', 'All branches until one is chosen')
assert.deepEqual(listed(surface), ['a', 'b'])
assert.ok(taskRowOf(surface, 'b').textContent.includes('Second'), 'a row says its branch when several are shown')
assert.equal(issue(surface).getAttribute('aria-disabled'), 'true', 'nothing is issued across branches')
assert.equal(String(world.ofRoute('outside').at(-1)?.params.branchId), '', 'All branches names none for the counts: a branch disabled since is listed too')

const reads = world.ofRoute('tasks').length
await surface.click(surface.find(node => node.getAttribute('data-branch-pick') === 'chip', 'branch chip').querySelectorAll('button')[0])
await surface.click(surface.find(node => node.getAttribute('data-branch-pick-row') === '2', 'branch row 2'))
assert.equal(world.ofRoute('tasks').length, reads, 'a tick reads nothing while the menu is open')
await pick(surface, '2')
await pick(surface, '2')
assert.equal(asked(), '2', 'one branch')
assert.deepEqual(listed(surface), ['a', 'b'].filter(id => id === 'b' || listed(surface).includes('a')), 'the list follows the server')
assert.ok(!taskRowOf(surface, 'b').textContent.includes('Second'), 'one branch: the header names it, the row does not')
assert.notEqual(issue(surface).getAttribute('aria-disabled'), 'true', 'and a task can be issued')

await pick(surface, 'all')
assert.equal(asked(), '1,2', 'All alone')
await surface.unmount()

// ---- acting on a task from the All list uses that task's branch, not the (empty) choice ----
{
  forgetDeviceDrafts(); world.calls.length = 0; world.user = { ...viewerUser('admin'), id: 41 }
  world.board = [task('a', { task_no: 2, total: 4, done: 1 }), task('b', { task_no: 1, branch_id: 2, total: 3, done: 0, issued_at: '2026-11-19T03:00:00.000Z' })]
  world.taskProducts.set('b', [1, 2, 3])
  open('tasks')
  const all = await world.mount()
  assert.deepEqual(listed(all), ['b', 'a'], 'newest first across the branches, not branch by branch')
  await all.click(taskRowOf(all, 'b').querySelectorAll('[data-task-action]').find(node => node.getAttribute('data-task-action') === 'pickup')!)
  assert.ok(all.text().includes('Second'), 'the question names the task branch')
  await all.click(all.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_task_pickup).at(-1)!)
  await new Promise(resolve => setTimeout(resolve, 40))
  const opened = world.ofRoute('list').at(-1)!.params
  assert.equal(String(opened.taskId), 'b', 'the task opens for counting')
  assert.equal(String(opened.branchId), '2', 'on its own branch')
  await all.unmount()
}

// ---- leaving a task or a count returns to the same board: All branches and the chosen state (review, 27 Dec) ----
{
  forgetDeviceDrafts(); world.calls.length = 0; world.user = { ...viewerUser('admin'), id: 51 }
  world.board = [task('a', { task_no: 2, total: 4, done: 1 }), task('b', { task_no: 1, branch_id: 2, total: 3, done: 0, issued_at: '2026-11-19T03:00:00.000Z' })]
  world.taskProducts.set('b', [1, 2, 3])
  open('tasks')
  const surface = await world.mount()
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.filters, 'Filters'))
  const section = () => surface.find(node => node.getAttribute('data-filter-menu-section') === 'state', 'state section')
  if (!section().querySelectorAll('[role="option"]').length) await surface.click(surface.button(/./, section()))
  await surface.click(surface.find(node => node.getAttribute('role') === 'option' && section().contains(node) && node.textContent === words.open, 'Open'))
  await surface.click(taskRowOf(surface, 'b').querySelectorAll('[data-task-action]').find(node => node.getAttribute('data-task-action') === 'pickup')!)
  await surface.click(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_task_pickup).at(-1)!)
  await new Promise(resolve => setTimeout(resolve, 40))
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.back, words.back))
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(String(world.ofRoute('tasks').at(-1)!.params.branchId), '1,2', 'the board looks at both branches again')
  assert.deepEqual(listed(surface), ['b', 'a'], 'both branches are listed')
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.filters, 'Filters'))
  if (!section().querySelectorAll('[role="option"]').length) await surface.click(surface.button(/./, section()))
  assert.equal(surface.find(node => node.getAttribute('role') === 'option' && section().contains(node) && node.textContent === words.open, 'Open').getAttribute('aria-selected'), 'true', 'the chosen state is kept')
  await surface.unmount()
}

// ---- the closed page belongs to its branch choice, and a cold All view comes back whole (review, 27 Dec) ----
{
  forgetDeviceDrafts(); world.calls.length = 0; world.user = { ...viewerUser('admin'), id: 61 }; world.closedPages = 3
  world.board = [task('a', { task_no: 2, total: 4, done: 1 }), task('b', { task_no: 1, branch_id: 2, total: 3, done: 0 })]
  world.taskProducts.set('b', [1, 2, 3])
  open('tasks')
  const surface = await world.mount()
  const next = () => surface.find(node => node.getAttribute('data-tasks-next') !== null, 'next page')
  const closedPage = () => world.ofRoute('tasks').at(-1)!.params.closedPage
  await surface.click(next())
  assert.equal(closedPage(), 2)
  await surface.click(taskRowOf(surface, 'b').querySelectorAll('[data-task-action]').find(node => node.getAttribute('data-task-action') === 'pickup')!)
  await surface.click(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_task_pickup).at(-1)!)
  await new Promise(resolve => setTimeout(resolve, 40))
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.back, words.back))
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(closedPage(), 2, 'back on the closed page that was left')
  assert.equal(asked(), '1,2')
  await pick(surface, '2')
  assert.equal(closedPage(), 1, 'another branch starts at its first closed page')
  await surface.unmount()
  world.closedPages = 1
}

// ---- a count made at a branch disabled since is still listed, named as such, under All and in a shop with one active branch (M3) ----
const gone = { id: 'old-1', branch_id: 3, branch_name: 'Old Shop', created_by: 7, creator_name: 'sok', title: '', status: 'closed', revision: 1, started_at: '2026-11-19T01:00:00.000Z', updated_at: '2026-11-19T01:00:00.000Z', closed_at: '2026-11-19T01:00:00.000Z',
  scope: { membership: 'submission' }, review: { state: 'waiting', waiting_at: '2026-11-19T01:00:00.000Z', can_approve: true }, progress: { total: 1, done: 0, issue: 1, unstarted: 0 } }
for (const others of [[{ id: 1, name: 'Main' }, { id: 2, name: 'Second' }], [{ id: 1, name: 'Main' }]]) {
  forgetDeviceDrafts(); world.calls.length = 0; world.user = { ...viewerUser('admin'), id: 70 + others.length }
  world.branches.splice(0, world.branches.length, ...others, { id: 3, name: 'Old Shop', is_active: 0 } as { id: number; name: string })
  world.board = [task('a', { task_no: 2, total: 4, done: 1 })]
  world.outside.active = [gone]
  open('tasks')
  const surface = await world.mount()
  await new Promise(resolve => setTimeout(resolve, 60))
  await surface.settle()
  assert.equal(String(world.ofRoute('outside').at(-1)?.params.branchId), '', `${others.length} active: the counts of every branch are asked`)
  const row = surface.find(node => node.getAttribute('data-inventory-check-count') === 'old-1', 'the count of the disabled branch')
  assert.ok(row.textContent.includes(`Old Shop (${words.inactive})`), 'and its row says which branch, and that it is inactive: ' + row.textContent)
  await surface.unmount()
}
world.outside.active = []
world.branches.splice(0, world.branches.length, { id: 1, name: 'Main' }, { id: 2, name: 'Second' })

forgetDeviceDrafts()
await world.harness.close()
console.log('inventoryCheckTasksBranches passed: All, one or several branches on the Tasks header, issuing needs one')
