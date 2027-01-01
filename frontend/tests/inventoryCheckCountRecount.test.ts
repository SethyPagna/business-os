import assert from 'node:assert/strict'
import { actionIn, createTasksWorld, open, pack, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'

// Owner, 1 Jan 2027: a waiting count made without a task has Hand back too, on its row and in its sheet, with the task's own question.
// Run: node tests/inventoryCheckCountRecount.test.ts
const world = await createTasksWorld()
world.user = viewerUser('admin')
const count = (id: string, over: Record<string, unknown> = {}) => ({ id, branch_id: 1, created_by: 7, title: '', status: 'closed', revision: 1, started_at: '2026-12-31T02:00:00.000Z',
  updated_at: '2026-12-31T03:00:00.000Z', closed_at: '2026-12-31T03:00:00.000Z', scope: { membership: 'submission' }, branch_name: 'Main', creator_name: 'dara',
  progress: { total: 2, done: 1, issue: 1, unstarted: 0 }, ...over })
const review = (over: Record<string, unknown> = {}) => ({ state: 'waiting', waiting_at: '2026-12-31T03:00:00.000Z', approved_at: null, can_approve: true, can_recount: true, ...over })
const unit = { product_id: 2, name: 'Item 2', scope: 'branch', batch_id: null, counted: 5, stock_now: 3, seen: 5, counted_at: '2026-12-31T02:00:00.000Z', moved_since_count: true }
const reset = () => {
  world.calls.length = 0; world.notices.length = 0; world.failures = {}; world.details.clear(); world.board = []
  world.outside.active = [count('c-wait', { review: review() }), count('c-mine', { review: review({ can_approve: false, can_recount: undefined }) }),
    count('c-set', { review: review(), approval: { status: 'pending', lines: 2, applied: 1, submitted_at: '2026-12-31T03:00:00.000Z', can_approve: true } })]
  world.details.set('c-wait', { stock_differences: [unit] })
}
const countRow = (surface: Surface, id: string) => surface.find(node => node.getAttribute('data-inventory-check-count') === id, `count ${id}`)
const inDialog = (surface: Surface, attribute: string) => surface.findAll(node => node.getAttribute(attribute) !== null)[0] ?? null
const confirm = async (surface: Surface, words: Record<string, string>) => { await surface.click(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_task_release && node.getAttribute('data-task-action') === null).at(-1)!) }

for (const language of ['en', 'km'] as const) {
  const words = pack(language)
  world.language = language
  for (const from of ['row', 'sheet'] as const) {
    reset(); open('tasks')
    const surface = await world.mount(); await surface.settle()
    assert.equal(actionIn(surface, countRow(surface, 'c-mine'), 'recount'), null, `${language}: not for a viewer who may not`)
    assert.equal(actionIn(surface, countRow(surface, 'c-set'), 'recount'), null, `${language}: not once stock was set from the count`)
    let scope = countRow(surface, 'c-wait')
    assert.equal(actionIn(surface, scope, 'recount')!.getAttribute('aria-label'), words.inventory_check_task_release, `${language}: named, also when only the icon shows`)
    if (from === 'sheet') {
      await surface.click(surface.find(node => node.getAttribute('data-task-open') !== null && countRow(surface, 'c-wait').contains(node), 'row c-wait'))
      scope = surface.find(node => node.getAttribute('data-count-details') === 'c-wait', 'sheet')
    }
    await surface.click(actionIn(surface, scope, 'recount')!); await surface.settle()
    assert.equal(world.count('recount-count'), 0, `${language} ${from}: nothing is sent before the answer`)
    assert.ok(surface.text().includes(words.inventory_check_task_recount_review_title) && surface.text().includes(words.inventory_check_task_recount_review_message), `${language} ${from}: the task's question`)
    assert.equal((inDialog(surface, 'data-recount-reason') as unknown as { value: string }).value, words.inventory_check_task_recount_default, `${language} ${from}: stock moved, so the reason is written in`)
    await confirm(surface, words); await surface.settle()
    assert.deepEqual(world.ofRoute('recount-count').map(call => [call.params.sessionId, call.params.reason]), [['c-wait', words.inventory_check_task_recount_default]], `${language} ${from}: one request with the reason`)
    assert.equal(surface.findAll(node => node.getAttribute('data-inventory-check-count') === 'c-wait').length, 0, `${language} ${from}: the count has left the list`)
    const handed = surface.find(node => node.getAttribute('data-inventory-check-task') === 'back', 'the task that stands for it')
    assert.ok(handed.textContent.includes(words.inventory_check_task_recount_default), `${language} ${from}: it says why (${handed.textContent})`)
    await surface.unmount()
  }
}

// a refusal says its own sentence and nothing is left on the screen as done
const words = pack('en'); world.language = 'en'
reset(); world.failures['recount-count'] = Object.assign(new Error('late'), { status: 409, code: 'inventory_check_count_recount_set' }); open('tasks')
const surface = await world.mount(); await surface.settle()
await surface.click(actionIn(surface, countRow(surface, 'c-wait'), 'recount')!); await surface.settle()
await confirm(surface, words); await surface.settle()
assert.ok(words.inventory_check_error_count_recount_set && (surface.text().includes(words.inventory_check_error_count_recount_set) || world.notices.some(notice => notice.text === words.inventory_check_error_count_recount_set)), 'the refusal says its sentence')
await surface.unmount()

// the opened count has the button too, beside Approve
reset(); open('tasks'); world.failures.olderList = true
const opened = await world.mount(); await opened.settle()
await opened.click(opened.find(node => node.getAttribute('data-task-open') !== null && countRow(opened, 'c-wait').contains(node), 'row c-wait'))
await opened.click(actionIn(opened, opened.find(node => node.getAttribute('data-count-details') === 'c-wait', 'sheet'), 'details')!); await opened.settle()
const bar = opened.find(node => node.getAttribute('data-count-approval') === 'waiting', 'the bar of the opened count')
await opened.click(actionIn(opened, bar, 'recount')!); await opened.settle()
await confirm(opened, words); await opened.settle()
assert.deepEqual(world.ofRoute('recount-count').map(call => call.params.sessionId), ['c-wait'], 'one request from the opened count')
await opened.unmount()

// switched-off products leave nothing to count too, so the refusal does not name other counts as the reason
assert.equal(words.inventory_check_error_recount_nothing, 'Nothing to count again.')

await world.harness.close()
console.log('inventoryCheckCountRecount passed: Hand back on a waiting count, from the row and the sheet, asks why and sends one request')
