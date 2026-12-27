import assert from 'node:assert/strict'
import { createTasksWorld, open, openSheet, pack, task, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'

// A task the board no longer lists (an old, closed one, further down the closed list): the task bar says what the list answered about it, and stops pulsing.
// Before: it pulsed for ever, waiting for a progress the board would never send.
const words = pack('en')
const world = await createTasksWorld()
world.user = viewerUser('employee'); world.hideIssuer = true
const bar =(surface: Surface) => surface.find(node => node.getAttribute('data-inventory-check-task-bar') !== null, 'task bar')
const pulsing = (surface: Surface) => bar(surface).querySelectorAll('span').filter(node => (node.getAttribute('class') ?? '').includes('animate-pulse')).length
const openOldTask = async () => {
  forgetDeviceDrafts(); world.calls.length = 0; world.taskProducts.set('t9', [2, 4])
  world.board = [task('t9', { status: 'closed', closed_at: '2026-11-01T02:00:00.000Z', total: 2, done: 2, can_pickup: false })]
  open('tasks'); const surface = await world.mount()
  await openSheet(surface, 't9')
  // The next read of the board no longer lists it.
  world.board = []
  await surface.click(surface.find(node => node.getAttribute('data-task-action') === 'details', 'Details'))
  return surface
}

// the board answered without this task: the list's own words about it, no pulse
let surface = await openOldTask()
assert.equal(pulsing(surface), 0, 'the board answered without the task: nothing pulses')
const line = surface.find(node => node.getAttribute('data-task-off-board') !== null, 'plain line')
assert.ok(line.textContent.includes(words.shift_status_closed) && line.textContent.includes(`${words.products}: 2`), `the plain line: the task is closed and holds 2 products (${line.textContent})`)
assert.ok(!/\d+\/\d+/.test(line.textContent), 'and it shows no progress figures')
assert.equal(surface.findAll(node => node.getAttribute('data-task-action') !== null && bar(surface).contains(node)).length, 0, 'and no task action (there is no board row to act on)')
await surface.unmount()

// the list answers the task without a total: never "Products: " with nothing after it (and never "Products: undefined")
world.omitTaskTotal = true
surface = await openOldTask()
const bare = surface.find(node => node.getAttribute('data-task-off-board') !== null, 'plain line').textContent
assert.ok(bare.includes(words.shift_status_closed), `the plain line still says the task is closed (${bare})`)
assert.ok(!bare.includes(`${words.products}:`) && !bare.includes('undefined') && !bare.includes('NaN'), `a missing total draws no Products figure (${bare})`)
world.omitTaskTotal = false
await surface.unmount()

forgetDeviceDrafts()
await world.harness.close()
console.log('inventoryCheckTaskOffBoard passed: a task off the board shows the list\'s words, never a pulse that does not end')
