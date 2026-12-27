import assert from 'node:assert/strict'
import { act } from 'react'
import { advanceSourceTimers, installSteppedClock } from './mountedComponentHarness.ts'
import { actionIn, countInput, createTasksWorld, open, openTask, pack, task, taskRowOf, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'

// The request-count sequence of the Tasks screens (spec section 8): each action costs exactly these requests, and nothing polls.
const words = pack('en')
const world = await createTasksWorld()
world.user = viewerUser('employee'); world.hideIssuer = true
world.taskProducts.set('t1', [2, 4])
world.board = [task('t1', { total: 2, can_pickup: true })]
const routes = () => world.calls.map(call => call.route).join(',')
const confirm = async (surface: Surface, label: string) => { await surface.click(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === label).at(-1)!) }
const foreground = async (surface: Surface) => { await act(async () => { document.dispatchEvent(new Event('visibilitychange')) }); await surface.settle() }

// open Tasks: ONE board read and ONE read of the counts listed with it, no list, no overlay; reopening: one of each again
world.fixedVersion = 'v-open'; open('tasks'); let surface = await world.mount()
assert.equal(routes(), 'branches,tasks,outside', 'a cold open with no branch known: the branch list, then ONE board read and ONE read of the counts')
await surface.unmount(); world.reset(); open('tasks'); surface = await world.mount()
assert.equal(routes(), 'branches,tasks,outside', 'reopening the page: the branch is found again, then ONE of each (the held rows draw at once)')
world.fixedVersion = null
// Pick up -> the view: 1 pickup, 1 /tasks, 1 /list, 1 /overlay
world.reset()
await surface.click(actionIn(surface, taskRowOf(surface, 't1'), 'pickup')!); await confirm(surface, words.inventory_check_task_pickup)
assert.deepEqual(routes().split(',').sort(), ['list', 'overlay', 'pickup', 'tasks'], 'pick up -> the view: 1 pickup, 1 board read, 1 list, 1 overlay')
// the app returns to the foreground: one board read
world.reset(); await foreground(surface)
assert.equal(routes(), 'tasks', 'visible: ONE board read')
// Submit in the view: the submission, the reload (list + overlay) and one board read
await surface.type(countInput(surface, 2), '5'); world.reset()
for (const field of surface.findAll(node => node.getAttribute('data-check-reason') !== null)) if (!(field as unknown as { value: string }).value) await surface.type(field, 'Counted again')
await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await confirm(surface, words.inventory_check_submit)
assert.deepEqual(routes().split(',').sort(), ['list', 'overlay', 'submissions', 'tasks'], 'Submit in the view: 1 submission, the reload, 1 board read')
// Back: one board read and the counts
world.reset(); await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.back, 'Back'))
assert.equal(routes(), 'tasks,outside', 'Back: ONE board read and ONE read of the counts')
// A Submit that finishes the task reads the board ONCE: the board it returns to reads itself (it used to be read here as well)
await openTask(surface, 't1')
await surface.type(countInput(surface, 4), '5'); world.reset()
for (const field of surface.findAll(node => node.getAttribute('data-check-reason') !== null)) if (!(field as unknown as { value: string }).value) await surface.type(field, 'Counted again')
await surface.click(surface.find(node => node.getAttribute('data-selection-action') === 'submit', 'Submit')); await confirm(surface, words.inventory_check_submit)
assert.equal(routes(), 'submissions,tasks,outside', 'a Submit that closes the task: the submission, ONE board read and ONE read of the counts')
assert.equal(taskRowOf(surface, 't1').getAttribute('data-task-status'), 'open', 'a count never closes a task (owner rule of 4 Dec)')
assert.ok(taskRowOf(surface, 't1').querySelector('[data-task-waiting]'), 'the board shows it waiting for approval')
assert.equal(taskRowOf(surface, 't1').querySelectorAll('[data-task-waiting]').length + taskRowOf(surface, 't1').querySelectorAll('[data-session-status]').length, 1, 'a waiting task shows ONE state chip: Attention!, not Open beside it')
// nothing polls: ten minutes on fake timers (every timeout and interval the page set runs, in order, with Date moving too) with the board shown send nothing
const tenMinutes = async () => {
  const clock = installSteppedClock()
  try { await act(async () => { await advanceSourceTimers(10 * 60 * 1000, clock) }); await surface.settle() } finally { clock.restore() }
}
// The counts are read again only when the board says something changed: with an unchanged version, ten minutes read the board alone.
world.fixedVersion = 'v-still'; await foreground(surface)
world.reset(); await tenMinutes()
// Owner rule of 4 Dec (D2) replaced "nothing polls": the open board asks again every 30 s, board reads only, nothing else.
assert.ok(world.count('tasks') >= 18 && world.count('tasks') <= 21, `ten minutes with the board shown: one board read per 30 s, got ${world.count('tasks')}`)
assert.equal(new Set(routes().split(',')).size, 1, 'and no other request')
{ // an unchanged board version redraws nothing; a new version draws the new rows
  world.fixedVersion = 'v-same'; await foreground(surface)
  world.board.find(row => row.id === 't1')!.title = 'Changed on the Worker'; world.reset(); await tenMinutes()
  assert.ok(world.count('tasks') >= 18); assert.ok(!taskRowOf(surface, 't1').textContent.includes('Changed on the Worker'), 'same version: the rows are kept as they are')
  world.fixedVersion = 'v-new'; await tenMinutes()
  assert.ok(taskRowOf(surface, 't1').textContent.includes('Changed on the Worker'), 'a new version draws the new rows'); world.fixedVersion = null
}
{ // closed tasks come by page: Next reads page 2 of the closed tasks, Previous goes back; one page holding all draws no pager
  assert.equal(surface.findAll(node => node.getAttribute('data-tasks-pager') !== null).length, 0, 'one page: no pager')
  world.closedPages = 2; await foreground(surface); world.reset()
  await surface.click(surface.find(node => node.getAttribute('data-tasks-next') !== null, 'Next'))
  assert.equal(world.ofRoute('tasks').at(-1)?.params.closedPage, 2, 'Next asks the Worker for closed page 2')
  assert.equal(world.ofRoute('outside').at(-1)?.params.page, 2, 'and the same page of the closed counts')
  assert.equal(surface.find(node => node.getAttribute('data-tasks-next') !== null, 'Next').hasAttribute('disabled'), true, 'no page after the last')
  await surface.click(surface.find(node => node.getAttribute('data-tasks-prev') !== null, 'Previous'))
  assert.equal(world.ofRoute('tasks').at(-1)?.params.closedPage, 1, 'Previous goes back to page 1'); world.closedPages = 1; await foreground(surface)
}
// a pickup answered 409 "mine: true" opens the task I already hold: ONE board read (the view reads it when it opens), not two
world.taskProducts.set('t2', [6, 8]); world.board.push(task('t2', { total: 2, can_pickup: true }))
await foreground(surface); world.reset()
world.failures.pickup = Object.assign(new Error('mine'), { status: 409, code: 'inventory_check_task_picked_up', mine: true })
await surface.click(actionIn(surface, taskRowOf(surface, 't2'), 'pickup')!); await confirm(surface, words.inventory_check_task_pickup)
assert.deepEqual(routes().split(',').sort(), ['list', 'overlay', 'pickup', 'tasks'], 'pickup answered mine: the pickup, the list, the overlay and ONE board read')
world.reset(); await tenMinutes()
assert.ok(world.count('tasks') >= 18 && world.count('tasks') <= 21, `ten minutes in a task view: board reads only, got ${world.count('tasks')}`)
assert.equal(new Set(routes().split(',')).size, 1, 'and no other request')
await surface.unmount()
await world.harness.close()

// The proof has teeth: a poll written as setTimeout, or as setInterval, planted in the board hook is caught by the same ten minutes.
const AFTER = 'useEffect(() => { if (enabled) void refresh() }, [enabled, refresh])'
const planted = {
  setTimeout: `${AFTER}\n  useEffect(() => { if (!enabled) return; let timer: ReturnType<typeof setTimeout>; const loop = () => { void refresh(); timer = setTimeout(loop, 2000) }; timer = setTimeout(loop, 2000); return () => clearTimeout(timer) }, [enabled, refresh])`,
  setInterval: `${AFTER}\n  useEffect(() => { if (!enabled) return; const timer = setInterval(() => { void refresh() }, 2000); return () => clearInterval(timer) }, [enabled, refresh])`,
}
for (const [kind, code] of Object.entries(planted)) {
  const bad = await createTasksWorld({ mutateSource: (key, source) => key.endsWith('useInventoryCheckTasks.ts') ? (source.includes(AFTER) ? source.replace(AFTER, code) : (() => { throw new Error('the planted poll found no anchor') })()) : source })
  bad.user = viewerUser('employee'); bad.hideIssuer = true; bad.board = [task('t1', { total: 2, can_pickup: true })]
  open('tasks'); const board = await bad.mount()
  bad.reset()
  const clock = installSteppedClock()
  try { await act(async () => { await advanceSourceTimers(10 * 60 * 1000, clock) }); await board.settle() } finally { clock.restore() }
  assert.ok(bad.count('tasks') > 40, `a ${kind} poll every 2 seconds on top of the 30-second refresh is caught: ${bad.count('tasks')} board reads in ten minutes`)
  await board.unmount(); await bad.harness.close()
}
console.log('inventoryCheckTasksSequence passed: the request count of every task action, and one board read per 30 s while the board is open (ten minutes of fake timers; a planted extra setTimeout or setInterval poll fails the bound)')
