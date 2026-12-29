import assert from 'node:assert/strict'
import { actionIn, createTasksWorld, open, openSheet, pack, task, taskRowOf, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'

// Owner, 29 Dec 2026 (A283): a sent count that waits is handed back for a recount, from the row or the sheet; the row says when stock moved since the count.
const world = await createTasksWorld()
world.user = viewerUser('admin')
const unit = (product: number, moved: boolean) => ({ product_id: product, name: `Item ${product}`, scope: 'lot', batch_id: product * 10, counted: 5, stock_now: 3, seen: 5, counted_at: '2026-11-18T04:00:00.000Z', moved_since_count: moved })
const reset = (moved: boolean) => {
  world.calls.length = 0; world.notices.length = 0; world.failures = {}; world.details.clear()
  world.board = [
    task('sent', { task_no: 8, total: 4, done: 4, approval_state: 'waiting', can_approve: true, can_recount: true, can_release: true, can_pickup: false, picked_up_by: 'dara', can_close: true }),
    task('held', { task_no: 7, total: 4, done: 2, picked_up_by: 'dara', can_pickup: false, can_release: true }),
  ]
  world.details.set('sent', { stock_differences: [unit(2, moved), unit(4, moved), unit(6, false)] })
}
const dialogField = (surface: Surface) => surface.findAll(node => node.getAttribute('data-recount-reason') !== null)[0] ?? null
const confirm = async (surface: Surface, words: Record<string, string>) => { await surface.click(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_task_release).at(-1)!) }
const stockLine = (surface: Surface, id: string) => taskRowOf(surface, id).querySelector('[data-task-stock-changed]')?.textContent ?? null

for (const language of ['en', 'km'] as const) {
  const words = pack(language)
  world.language = language
  // ---- stock moved: the row says so, the reason is written in, nothing is sent before the answer ----
  reset(true); open('tasks')
  let surface = await world.mount(); await surface.settle()
  assert.equal(stockLine(surface, 'sent'), words.inventory_check_task_stock_changed_many.replace('{count}', '2'), `${language}: the products that moved, not every difference`)
  assert.equal(stockLine(surface, 'held'), null, `${language}: only a task that waits`)
  assert.deepEqual(world.ofRoute('details').map(call => call.params.id), ['sent'], `${language}: one details read, of the waiting task only`)
  const back = actionIn(surface, taskRowOf(surface, 'sent'), 'recount')!
  assert.equal(back.getAttribute('aria-label'), words.inventory_check_task_release)
  await surface.click(back)
  assert.equal(world.count('recount'), 0, `${language}: nothing is sent before the answer`)
  assert.equal(world.count('list'), 0, `${language}: the press does not open the task`)
  assert.ok(surface.text().includes(words.inventory_check_task_recount_review_title) && surface.text().includes(words.inventory_check_task_recount_review_message), `${language}: the question says what happens`)
  assert.equal((dialogField(surface) as unknown as { value: string }).value, words.inventory_check_task_recount_default, `${language}: the reason is written in beforehand`)
  await confirm(surface, words); await surface.settle()
  assert.deepEqual(world.ofRoute('recount').map(call => [call.params.id, call.params.reason]), [['sent', words.inventory_check_task_recount_default]], `${language}: one request with the reason`)
  assert.match(String(world.ofRoute('recount')[0].params.requestId), /^[A-Za-z0-9_-]{8,120}$/)
  assert.equal(world.count('release'), 0, `${language}: it is not the plain hand back`)
  assert.equal(actionIn(surface, taskRowOf(surface, 'sent'), 'recount'), null, `${language}: the board is read again: the task is open`)
  assert.equal(stockLine(surface, 'sent'), null)
  await surface.unmount()

  // ---- nothing moved: no line, no reason written in, and an empty one is not sent ----
  reset(false); open('tasks')
  surface = await world.mount(); await surface.settle()
  assert.equal(stockLine(surface, 'sent'), null, `${language}: no line when nothing moved`)
  const sheet = await openSheet(surface, 'sent')
  await surface.click(actionIn(surface, sheet, 'recount')!)
  assert.equal((dialogField(surface) as unknown as { value: string }).value, '', `${language}: nothing is assumed`)
  await confirm(surface, words)
  assert.equal(world.count('recount'), 0, `${language}: a reason is asked`)
  assert.equal(dialogField(surface)!.getAttribute('aria-invalid'), 'true', `${language}: the field is marked`)
  await surface.type(dialogField(surface)!, 'Shelf moved')
  await confirm(surface, words); await surface.settle()
  assert.deepEqual(world.ofRoute('recount').map(call => call.params.reason), ['Shelf moved'])
  await surface.unmount()
}

// ---- someone approved first: the sentence, and the board is read again ----
{
  const words = pack('en'); world.language = 'en'
  reset(true); world.failures.recount = Object.assign(new Error('late'), { status: 409, code: 'inventory_check_task_not_waiting' }); open('tasks')
  const surface = await world.mount(); await surface.settle()
  await surface.click(actionIn(surface, taskRowOf(surface, 'sent'), 'recount')!)
  await confirm(surface, words); await surface.settle()
  assert.ok(surface.text().includes(words.inventory_check_error_task_not_waiting) || world.notices.some(notice => notice.text === words.inventory_check_error_task_not_waiting), 'the other person is told in one sentence')
  assert.equal(world.count('tasks'), 2, 'and the board is read again')
  await surface.unmount()
}

await world.harness.close()
console.log('inventoryCheckTaskRecount passed: the row says stock moved, Hand back asks why, one request, refusals say their sentence')
