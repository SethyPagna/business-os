import assert from 'node:assert/strict'
import { createTasksWorld, open, pack, task, taskRowOf, viewerUser, type BoardTask, type Surface } from './inventoryCheckTasksWorld.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'
import { splitSentences } from '../src/utils/sentences.ts'

// One list for tasks and counts (lead's six conditions, 25 Dec 2026): the Tasks page also lists the counts made outside a task, and "Count sessions" is gone.
const world = await createTasksWorld()
const words = pack('en')

const count = (id: string, over: Record<string, unknown> = {}) => ({ id, branch_id: 1, created_by: 7, title: '', status: 'closed', revision: 1, started_at: '2026-11-20T02:00:00.000Z',
  updated_at: '2026-11-20T03:00:00.000Z', closed_at: '2026-11-20T03:00:00.000Z', scope: { membership: 'submission' }, branch_name: 'Main', creator_name: 'sok',
  progress: { total: 4, done: 3, issue: 1, unstarted: 0 }, ...over })
const waiting = count('c-wait', { review: { state: 'waiting', waiting_at: '2026-11-20T03:00:00.000Z', approved_at: null, can_approve: true } })
const left = count('c-open', { status: 'open', closed_at: null, scope: { membership: 'own' }, started_at: '2026-11-10T02:00:00.000Z', updated_at: '2026-11-10T02:00:00.000Z' })
const approved = count('c-done', { review: { state: 'approved', waiting_at: null, approved_at: '2026-11-20T04:00:00.000Z', approved_by_name: 'boss', can_approve: false } })

const board = (): BoardTask[] => [
  task('held', { task_no: 7, total: 4, done: 2, picked_up_by: 'dara', can_pickup: false }),
  task('old', { task_no: 3, total: 4, done: 4, status: 'closed', closed_at: '2026-11-18T09:00:00.000Z', can_pickup: false }),
]
const reset = () => {
  forgetDeviceDrafts(); world.calls.length = 0; world.notices.length = 0; world.failures = {}; world.holdOutside = null; world.outsideDown = false
  world.board = board(); world.outside = { active: [waiting, left], done: [approved] }
}

const countRow = (surface: Surface, id: string) => surface.find(node => node.getAttribute('data-inventory-check-count') === id, `count ${id}`)
const countRows = (surface: Surface) => surface.findAll(node => node.getAttribute('data-inventory-check-count') !== null).map(node => node.getAttribute('data-inventory-check-count'))
/** Tasks and counts in the order they are drawn. */
const listed = (surface: Surface) => surface.findAll(node => node.getAttribute('data-inventory-check-task') !== null || node.getAttribute('data-inventory-check-count') !== null)
  .map(node => node.getAttribute('data-inventory-check-task') ?? node.getAttribute('data-inventory-check-count'))
const action = (scope: ReturnType<typeof taskRowOf>, name: string) => scope.querySelectorAll('[data-task-action]').find(node => node.getAttribute('data-task-action') === name)
const mount = async (section = 'tasks') => { open(section); return world.mount() }
/** A viewer of its own, so nothing is held from an earlier block. */
const newViewer = (id: number) => { world.user = { ...viewerUser('admin'), id } }

// ---- the order, the count row, and Approve on it ----
{
  reset()
  const surface = await mount()
  assert.deepEqual(listed(surface), ['held', 'c-wait', 'c-open', 'old', 'c-done'], 'open tasks, then the counts that wait or are open, then closed tasks, then closed counts')
  assert.equal(world.count('outside'), 1, 'the counts are read once')
  assert.equal(world.count('sessions'), 0, 'the old count list is not read')
  const row = countRow(surface, 'c-wait')
  assert.ok(row.textContent.includes(words.inventory_check_count), '"Count" stands where a task has its number')
  assert.ok(row.textContent.includes(words.inventory_check_approval_pending), 'a waiting count says Attention!')
  assert.equal(row.getAttribute('data-task-attention'), '', 'and is amber')
  assert.ok(action(row, 'approve'), 'an approver approves from the row')
  assert.equal(action(countRow(surface, 'c-open'), 'approve'), undefined, 'an open count has nothing to approve')
  await surface.click(action(row, 'approve')!)
  assert.equal(world.count('session'), 1, 'the count is read for its review')
  assert.ok(surface.text().includes(words.inventory_check_count_approve_review_title), 'the same review as from the count itself')
  await surface.unmount()
}

// ---- the open tasks are drawn at once; nothing below them until the counts answered, so no row moves ----
{
  reset(); newViewer(2)
  let answer: () => void = () => {}
  world.holdOutside = new Promise<void>(resolve => { answer = resolve })
  const surface = await mount()
  assert.deepEqual(listed(surface), ['held'], 'the open task at once, no closed one yet')
  answer(); world.holdOutside = null
  await surface.settle()
  assert.deepEqual(listed(surface), ['held', 'c-wait', 'c-open', 'old', 'c-done'])
  await surface.unmount()
}

// ---- a failed read: one line and Retry, the closed tasks still there ----
{
  reset(); newViewer(3)
  world.outsideDown = true
  const surface = await mount()
  assert.deepEqual(listed(surface), ['held', 'old'])
  assert.ok(surface.text().includes(words.inventory_check_counts_load_failed))
  world.outsideDown = false
  await surface.click(surface.button(words.retry, surface.find(node => node.getAttribute('data-counts-failed') !== null, 'the failed line')))
  assert.deepEqual(listed(surface), ['held', 'c-wait', 'c-open', 'old', 'c-done'], 'Retry reads them')
  await surface.unmount()
}

// ---- the old entry is gone: no chip, an old link lands on the tasks, nothing is read elsewhere ----
{
  reset()
  const surface = await mount('sessions')
  assert.deepEqual(countRows(surface), ['c-wait', 'c-open', 'c-done'], 'an old "Count sessions" link shows the one list')
  assert.ok(!surface.text().includes(words.inventory_check_sessions), 'no "Count sessions" anywhere')
  assert.equal(world.count('sessions'), 0)
  await surface.unmount()
  reset()
  const products = await mount('products')
  assert.equal(world.count('outside'), 0, 'the Inventory list asks for no counts')
  await products.unmount()
}

// ---- the count's sheet: its facts, Approve, Details, History; Details opens the count and leaving it comes back ----
{
  reset()
  const surface = await mount()
  await surface.click(action(countRow(surface, 'c-wait'), 'more')!)
  const sheet = () => surface.find(node => node.getAttribute('data-count-details') === 'c-wait', 'the sheet')
  assert.deepEqual(sheet().querySelectorAll('[data-task-action]').map(node => node.getAttribute('data-task-action')), ['approve', 'details', 'history'])
  assert.ok(sheet().textContent.includes('Main') && sheet().textContent.includes('@sok'), 'branch and who counted')
  await surface.click(action(sheet(), 'history')!)
  assert.deepEqual(world.ofRoute('history').map(call => call.params.id), ['c-wait'], 'its own history, not of an open count')
  await surface.click(surface.button(words.close))
  await surface.click(action(countRow(surface, 'c-wait'), 'more')!)
  await surface.click(action(sheet(), 'details')!)
  assert.equal(countRows(surface).length, 0, 'the count is open')
  await surface.click(surface.button(words.inventory_check_leave_session))
  assert.deepEqual(countRows(surface), ['c-wait', 'c-open', 'c-done'], 'leaving it goes back to the list')
  await surface.unmount()
}

// ---- the state filter takes several choices, All alone (owner, 27 Dec 2026); it never asks the server again ----
const chooseState = async (surface: Surface, option: string) => {
  if (!surface.findAll(node => node.getAttribute('data-filter-menu-section') !== null).length) await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.filters, 'Filters'))
  const header = () => surface.find(node => node.getAttribute('data-filter-menu-section') === 'state', 'state section')
  if (!header().querySelectorAll('[role="option"]').length) await surface.click(surface.button(/./, header()))
  await surface.click(surface.find(node => node.getAttribute('role') === 'option' && header().contains(node) && node.textContent === option, option))
}
{
  reset(); newViewer(9)
  const surface = await mount()
  const state = (option: string) => chooseState(surface, option)
  const reads = world.calls.length
  await state(words.inventory_check_approval_pending)
  assert.deepEqual(listed(surface), ['c-wait'], 'only what waits')
  await state(words.open)
  assert.deepEqual(listed(surface), ['held', 'c-wait', 'c-open'], 'two states together')
  await state(words.all)
  await state(words.shift_status_closed)
  assert.deepEqual(listed(surface), ['old', 'c-done'], 'the closed ones')
  await state(words.all)
  assert.deepEqual(listed(surface), ['held', 'c-wait', 'c-open', 'old', 'c-done'], 'All alone shows everything')
  assert.equal(world.calls.length, reads, 'nothing was read again')
  await surface.unmount()
  reset(); newViewer(10); world.board = []; world.outside = { active: [], done: [approved] }
  const none = await mount()
  await chooseState(none, words.inventory_check_approval_pending)
  assert.deepEqual(listed(none), [])
  assert.ok(none.text().includes(words.no_results), 'nothing matching is said, not left blank')
  await none.unmount()
}

// ---- approving never goes ahead without showing the count: a failed read stops it (review, 27 Dec) ----
{
  reset(); newViewer(11)
  const surface = await mount()
  world.failures.session = Object.assign(new Error('boom'), { status: 500 })
  await surface.click(action(countRow(surface, 'c-wait'), 'approve')!)
  assert.ok(!surface.text().includes(words.inventory_check_count_approve_review_title), 'no review without the count')
  assert.ok(surface.text().includes(words.inventory_check_load_failed), 'it says the count did not load')
  await surface.unmount()
}

// ---- a count with a stock approval is approved inside the count, never by the row's plain Approve ----
{
  reset(); newViewer(12)
  world.outside = { active: [count('c-stock', { approval: { status: 'pending', can_approve: true }, review: { state: 'waiting', waiting_at: '2026-11-20T03:00:00.000Z', approved_at: null, can_approve: true } })], done: [] }
  const surface = await mount()
  const row = countRow(surface, 'c-stock')
  assert.equal(row.getAttribute('data-task-attention'), '', 'it still waits')
  assert.equal(action(row, 'approve'), undefined, 'no plain Approve on the row')
  await surface.unmount()
}

// ---- a date range and "Mine" narrow the tasks and the counts at the server, so old ones can be found (lead, 27 Dec) ----
{
  reset(); newViewer(13)
  const surface = await mount()
  const asked = (route: string) => world.calls.filter(call => call.route === route).at(-1)!.params
  assert.equal(asked('outside').startDate, undefined, 'no date until one is chosen')
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.textContent === words.today, words.today))
  assert.ok(asked('outside').startDate && asked('outside').endDate, 'the counts are asked for those days')
  assert.equal(asked('tasks').startDate, asked('outside').startDate, 'and so are the tasks')
  assert.equal(asked('tasks').endDate, asked('outside').endDate)
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.filters, 'Filters'))
  const section = () => surface.find(node => node.getAttribute('data-filter-menu-section') === 'creator', 'created by')
  if (!section().querySelectorAll('[role="option"]').length) await surface.click(surface.button(/./, section()))
  await surface.click(surface.find(node => node.getAttribute('role') === 'option' && section().contains(node) && node.textContent === words.inventory_check_filter_creator_mine, 'Mine'))
  assert.equal(asked('outside').mine, 1, 'only my counts')
  assert.equal(asked('tasks').mine, 1, 'and only my tasks')
  assert.equal(asked('tasks').startDate, asked('outside').startDate, 'the days stay')
  await surface.unmount()
}

// ---- another closed page never shows the last page's counts under it ----
{
  reset(); newViewer(14); world.closedPages = 2
  const surface = await mount()
  assert.ok(countRows(surface).includes('c-done'))
  world.holdOutside = new Promise(() => {})
  await surface.click(surface.find(node => node.getAttribute('data-tasks-next') !== null, 'next page'))
  assert.ok(!countRows(surface).includes('c-done'), 'the counts of page 1 are not drawn under page 2')
  await surface.unmount()
  world.closedPages = 1
}

// ---- a finished stock approval is named on the row, not only "Closed" ----
{
  reset(); newViewer(15)
  world.outside = { active: [], done: [count('c-no', { status: 'closed', closed_at: '2026-11-19T03:00:00.000Z', approval: { status: 'rejected', can_approve: false } })] }
  const surface = await mount()
  assert.ok(countRow(surface, 'c-no').textContent.includes(words.inventory_check_approval_rejected), `rejected is said (${countRow(surface, 'c-no').textContent})`)
  await surface.unmount()
}

// ---- the old "Count sessions" address lands on the one list (lead, 27 Dec) ----
{
  reset(); newViewer(16)
  const surface = await mount('sessions')
  assert.deepEqual(listed(surface), ['held', 'c-wait', 'c-open', 'old', 'c-done'], 'the single list, not an empty or other page')
  assert.equal(window.location.hash, '#hub:inventory:tasks', 'and the address says where one is')
  await surface.unmount()
}

// ---- who may only look still sees every count in the one list; buttons stay behind their own rights ----
{
  reset(); world.user = { ...viewerUser('neither'), id: 17 }
  const surface = await mount('sessions')
  assert.deepEqual(countRows(surface), ['c-wait', 'c-open', 'c-done'], 'every count is there')
  assert.equal(surface.findAll(node => node.getAttribute('data-task-action') === 'pickup').length, 0, 'no pickup without the Tasks right')
  assert.equal(surface.findAll(node => node.getAttribute('data-task-issue') !== null).length, 0, 'no Issue either')
  await surface.unmount()
}

// ---- rights and help texts no longer send anyone to "Sessions" ----
for (const language of ['en', 'km'] as const) {
  const said = pack(language) as Record<string, string>
  for (const key of ['perm_section_inventory_desc', 'perm_hint_issue_count_tasks', 'perm_short_all_sessions', 'perm_inventory_checks', 'perm_act_inventory_checks_view', 'inventory_check_count_review_title', 'inventory_check_close_review_title']) {
    assert.ok(!/session|វគ្គ/i.test(said[key]), `${language} ${key}: ${said[key]}`)
  }
}

// ---- more open counts than are listed: it says so ----
{
  reset(); newViewer(18); world.outsideMore = true
  const surface = await mount()
  for (const sentence of splitSentences(words.inventory_check_counts_more)) assert.ok(surface.text().includes(sentence), 'the cut is said')
  await surface.unmount()
  world.outsideMore = false
}

// ---- an approval sent again after a lost answer still names the figures that were seen (review, 27 Dec) ----
{
  reset(); newViewer(19)
  world.outside = { active: [count('c-again', { revision: 3, review: { state: 'waiting', waiting_at: '2026-11-20T03:00:00.000Z', approved_at: null, can_approve: true } })], done: [] }
  const surface = await mount()
  const press = async () => {
    await surface.click(action(countRow(surface, 'c-again'), 'approve')!)
    const confirm = surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_task_approve)
    if (surface.text().includes(words.inventory_check_count_approve_review_title)) await surface.click(confirm.at(-1)!)
  }
  world.failures['approve-count'] = Object.assign(new TypeError('network'), { outcome: 'unknown' })
  await press()
  assert.equal(world.ofRoute('approve-count').length, 1, 'sent once, answer lost')
  world.outside = { active: [count('c-again', { revision: 9, review: { state: 'waiting', waiting_at: '2026-11-20T03:00:00.000Z', approved_at: null, can_approve: true } })], done: [] }
  await press()
  const sent = world.ofRoute('approve-count').map(call => call.params)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].requestId, sent[0].requestId, 'the same request')
  assert.equal(sent[1].expectedRevision, 3, 'for the figures that were seen, so the server can refuse a changed count')
  await surface.unmount()
}

// ---- a new filter never shows the old filter's rows under it ----
{
  reset(); newViewer(20)
  const surface = await mount()
  world.hold = new Promise(() => {})
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.textContent === words.today, words.today))
  assert.ok(!listed(surface).includes('held') && !listed(surface).includes('old'), `unfiltered tasks are not drawn as today's (${listed(surface)})`)
  await surface.unmount()
  world.hold = null
}

forgetDeviceDrafts()
await world.harness.close()
console.log('inventoryCheckOneList passed: one list, one row design, counts added without rows moving, the old entry gone')
