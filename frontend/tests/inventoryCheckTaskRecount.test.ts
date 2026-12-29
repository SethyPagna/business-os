import assert from 'node:assert/strict'
import { actionIn, createTasksWorld, open, openSheet, pack, task, taskRowOf, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'

// Owner, 29 Dec 2026 (A283): a sent count that waits is handed back for a recount, from the row or the sheet. The question and the sheet say when stock moved since the count; no row read is spent on it.
const world = await createTasksWorld()
world.user = viewerUser('admin')
const unit = (product: number, moved: boolean) => ({ product_id: product, name: `Item ${product}`, scope: 'lot', batch_id: product * 10, counted: 5, stock_now: 3, seen: 5, counted_at: '2026-11-18T04:00:00.000Z', moved_since_count: moved })
const reset = (moved: boolean) => {
  world.calls.length = 0; world.notices.length = 0; world.failures = {}; world.details.clear(); world.history = []
  world.board = [
    task('sent', { task_no: 8, total: 4, done: 4, approval_state: 'waiting', can_approve: true, can_recount: true, can_release: true, can_pickup: false, picked_up_by: 'dara', can_close: true }),
    task('held', { task_no: 7, total: 4, done: 2, picked_up_by: 'dara', can_pickup: false, can_release: true }),
  ]
  world.details.set('sent', { stock_differences: [unit(2, moved), unit(4, moved), unit(6, false)] })
}
const inDialog = (surface: Surface, attribute: string) => surface.findAll(node => node.getAttribute(attribute) !== null)[0] ?? null
const dialogField = (surface: Surface) => inDialog(surface, 'data-recount-reason')
const fieldValue = (surface: Surface) => (dialogField(surface) as unknown as { value: string }).value
const confirm = async (surface: Surface, words: Record<string, string>) => { await surface.click(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_task_release && node.getAttribute('data-task-action') === null).at(-1)!) }

for (const language of ['en', 'km'] as const) {
  const words = pack(language)
  const two = words.inventory_check_task_stock_changed_many.replace('{count}', '2')
  world.language = language
  // ---- stock moved: the question says so and the reason is written in; nothing is sent before the answer ----
  reset(true); open('tasks')
  let surface = await world.mount(); await surface.settle()
  assert.equal(world.count('details'), 0, `${language}: the list reads no task's details`)
  assert.equal(inDialog(surface, 'data-task-stock-changed'), null, `${language}: no line on a row`)
  const back = actionIn(surface, taskRowOf(surface, 'sent'), 'recount')!
  assert.equal(back.getAttribute('aria-label'), words.inventory_check_task_release)
  await surface.click(back); await surface.settle()
  assert.equal(world.count('recount'), 0, `${language}: nothing is sent before the answer`)
  assert.equal(world.count('list'), 0, `${language}: the press does not open the task`)
  assert.deepEqual(world.ofRoute('details').map(call => call.params.id), ['sent'], `${language}: one read, on the press`)
  assert.ok(surface.text().includes(words.inventory_check_task_recount_review_title) && surface.text().includes(words.inventory_check_task_recount_review_message), `${language}: the question says what happens`)
  assert.equal(inDialog(surface, 'data-task-stock-changed')?.textContent, two, `${language}: the products that moved, not every difference`)
  assert.equal(fieldValue(surface), words.inventory_check_task_recount_default, `${language}: the reason is written in beforehand`)
  await confirm(surface, words); await surface.settle()
  assert.deepEqual(world.ofRoute('recount').map(call => [call.params.id, call.params.reason]), [['sent', words.inventory_check_task_recount_default]], `${language}: one request with the reason`)
  assert.match(String(world.ofRoute('recount')[0].params.requestId), /^[A-Za-z0-9_-]{8,120}$/)
  assert.equal(world.count('release'), 0, `${language}: it is not the plain hand back`)
  assert.equal(actionIn(surface, taskRowOf(surface, 'sent'), 'recount'), null, `${language}: the board is read again: the task is open`)
  await surface.unmount()

  // ---- the opened task says the same ----
  reset(true); open('tasks')
  surface = await world.mount(); await surface.settle()
  let sheet = await openSheet(surface, 'sent'); await surface.settle()
  assert.equal(sheet.querySelector('[data-task-stock-changed]')?.textContent, two, `${language}: the sheet says it`)
  await surface.unmount()

  // ---- nothing moved: no line, no reason written in, and an empty one is not sent ----
  reset(false); open('tasks')
  surface = await world.mount(); await surface.settle()
  sheet = await openSheet(surface, 'sent'); await surface.settle()
  assert.equal(sheet.querySelector('[data-task-stock-changed]'), null, `${language}: no line when nothing moved`)
  await surface.click(actionIn(surface, sheet, 'recount')!); await surface.settle()
  assert.equal(inDialog(surface, 'data-task-stock-changed'), null)
  assert.equal(fieldValue(surface), '', `${language}: nothing is assumed`)
  await confirm(surface, words)
  assert.equal(world.count('recount'), 0, `${language}: a reason is asked`)
  assert.equal(dialogField(surface)!.getAttribute('aria-invalid'), 'true', `${language}: the field is marked`)
  await surface.type(dialogField(surface)!, 'Shelf moved')
  await confirm(surface, words); await surface.settle()
  assert.deepEqual(world.ofRoute('recount').map(call => call.params.reason), ['Shelf moved'])
  await surface.unmount()

  // ---- after a hand back, the sheet's history leads to the old figures ----
  reset(false)
  world.board[0] = task('sent', { task_no: 8, total: 4, done: 0, picked_up_by: 'dara', can_pickup: false, can_release: true })
  world.details.set('sent', { events: [{ at: '2026-12-29T02:00:00.000Z', code: 'reopened', by: 'boss', reason: 'recount', note: 'Shelf moved', counts: ['count-1'] }] })
  world.history = [{ id: 9, session_id: 'count-1', product_id: 2, product_name: 'Item 2', actor_id: 1, actor_name: 'boss', action: 'observe', created_at: '2026-12-29T02:00:00.000Z',
    before: { state: 'done', counted_quantity: 7 }, after: { state: 'unstarted', cause: 'recount' } }]
  open('tasks')
  surface = await world.mount(); await surface.settle()
  sheet = await openSheet(surface, 'sent')
  await surface.click(actionIn(surface, sheet, 'history')!); await surface.settle()
  const old = sheet.querySelector('[data-task-count-history="count-1"]')!
  assert.equal(old.textContent, words.inventory_check_task_old_counts)
  await surface.click(old as never); await surface.settle()
  assert.deepEqual(world.ofRoute('history').map(call => call.params.id), ['count-1'], `${language}: the history of the count that was taken back`)
  const row = surface.findAll(node => node.getAttribute('data-inventory-check-history') === '9')[0]
  assert.ok(row.textContent!.includes(words.inventory_check_event_handed_back) && row.textContent!.includes(words.inventory_check_task_counted_line.replace('{count}', '7')), `${language}: ${row.textContent}`)
  await surface.unmount()
}

// ---- each refusal says its own sentence, and the board is read again ----
for (const [code, key] of [['inventory_check_task_not_waiting', 'inventory_check_error_task_not_waiting'], ['inventory_check_recount_closed', 'inventory_check_error_recount_closed'],
  ['inventory_check_recount_set', 'inventory_check_error_recount_set'], ['inventory_check_recount_no_count', 'inventory_check_error_recount_no_count']]) {
  const words = pack('en'); world.language = 'en'
  reset(true); world.failures.recount = Object.assign(new Error('late'), { status: 409, code }); open('tasks')
  const surface = await world.mount(); await surface.settle()
  await surface.click(actionIn(surface, taskRowOf(surface, 'sent'), 'recount')!); await surface.settle()
  await confirm(surface, words); await surface.settle()
  assert.ok(words[key] && (surface.text().includes(words[key]) || world.notices.some(notice => notice.text === words[key])), `${code} says its sentence`)
  assert.equal(world.count('tasks'), 2, `${code}: the board is read again`)
  await surface.unmount()
}

await world.harness.close()
console.log('inventoryCheckTaskRecount passed: the question says stock moved, Hand back asks why, one request, the old figures stay readable, refusals say their sentence')
