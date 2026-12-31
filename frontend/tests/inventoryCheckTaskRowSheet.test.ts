import assert from 'node:assert/strict'
import { actionIn, createTasksWorld, open, openSheet, pack, sheetOf, sheetOpen, task, taskRowOf, viewerUser, type BoardTask, type Surface } from './inventoryCheckTasksWorld.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'

// The count tasks page (owner A195 and A198, 25 Dec 2026): one short row per task (number, state, the one main button, Hand back since 29 Dec, one "..."), one sheet for a press
// anywhere on the row (a bottom sheet on a phone, the shared dialog on a PC), the reason when Approve is greyed, and inside a task Back and "..." before the search.
const world = await createTasksWorld()
const fill = (text: string, values: Record<string, string | number>) => Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, String(value)), text)
const classOf = (node: { getAttribute: (name: string) => string | null }) => node.getAttribute('class') ?? ''
const actionsIn = (scope: ReturnType<typeof taskRowOf>) => scope.querySelectorAll('[data-task-action]').map(node => node.getAttribute('data-task-action'))
/** Every element of the screen, in the order it is drawn. */
const order = (surface: Surface) => surface.findAll(() => true)
const indexOf = (surface: Surface, node: unknown) => order(surface).indexOf(node as never)

const board = (): BoardTask[] => [
  task('wait', { task_no: 5, total: 20, done: 20, approval_state: 'waiting', can_approve: true, picked_up_by: 'sok', can_pickup: false, can_release: true, can_recount: true, can_close: true }),
  task('own', { task_no: 4, total: 20, done: 20, approval_state: 'waiting', can_approve: false, approve_blocked: 'own_count', picked_up_by: 'dara', can_pickup: false, can_release: true, can_recount: true, can_close: false }),
  task('free', { task_no: 6, total: 4, done: 0, can_close: true }),
  task('held', { task_no: 7, total: 4, done: 2, picked_up_by: 'dara', can_pickup: false, can_release: true, can_close: true }),
  task('done', { task_no: 3, total: 4, done: 4, status: 'closed', closed_at: '2026-11-18T09:00:00.000Z', can_pickup: false, at_close: true }),
]
const reset = () => {
  forgetDeviceDrafts(); world.calls.length = 0; world.notices.length = 0; world.failures = {}; world.details.clear()
  world.board = board(); world.taskProducts.set('wait', [2, 4]); world.taskProducts.set('held', [6, 8])
}
const phone = (on: boolean) => {
  Object.assign(window, { innerWidth: on ? 390 : 1280 })
  window.matchMedia = ((query: string) => ({ matches: on && query === '(max-width: 767px)', media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia
  globalThis.matchMedia = window.matchMedia
}
/** Where a sheet is drawn: a bottom sheet hugs the bottom edge; the shared dialog is the modal panel. */
const shapeOf = (node: ReturnType<typeof sheetOf>) => {
  for (let current = node.parentNode; current; current = current.parentNode) {
    const value = (current as unknown as { getAttribute?: (name: string) => string | null }).getAttribute?.('class') ?? ''
    if (/\bitems-end\b/.test(value)) return 'bottom sheet'
    if (/\bmodal-panel-safe\b/.test(value)) return 'dialog'
  }
  return 'neither'
}

world.user = viewerUser('admin')

// ---- Hand back is on the row (owner, 29 Dec 2026): beside "...", when the Worker lets this viewer hand the task back and it is not waiting for approval; it asks what the sheet's button asks ----
{
  const red: string[] = []
  const check = async (what: string, run: () => unknown) => { try { await run() } catch (error) { red.push(`${what}: ${(error as Error).message.split('\n')[0]}`) } }
  for (const language of ['en', 'km'] as const) {
    const words = pack(language)
    world.language = language; reset()
    world.board = [...board(),
      task('theirs', { task_no: 8, picked_up_by: 'dara', can_pickup: false, can_release: false }),
      task('sent', { task_no: 9, done: 4, approval_state: 'waiting', picked_up_by: 'boss', mine: true, can_pickup: false, can_release: true }),
    ]
    open('tasks')
    const surface = await world.mount()
    const handBack = (id: string) => actionIn(surface, taskRowOf(surface, id), 'release')
    await check(`${language}: Hand back is on the row of a held task`, () => {
      assert.deepEqual(actionsIn(taskRowOf(surface, 'held')), ['release', 'more'])
      const button = handBack('held')!
      assert.equal(button.tagName, 'BUTTON')
      assert.equal(button.textContent, words.inventory_check_task_release, 'with the word')
      assert.equal(button.getAttribute('aria-label'), words.inventory_check_task_release); assert.equal(button.getAttribute('title'), words.inventory_check_task_release)
      assert.ok(button.querySelectorAll('svg').length === 1 && /\blucide-undo-?2\b/.test(classOf(button.querySelectorAll('svg')[0])), 'and the Undo2 icon')
      for (const token of ['btn-secondary', 'min-h-11', 'lg:min-h-10']) assert.ok(classOf(button).split(/\s+/).includes(token), `a small secondary button, as tall as its neighbours: ${token}`)
    })
    await check(`${language}: no Hand back where the Worker does not allow it`, () => {
      assert.ok(handBack('held'), 'positive control: a task that may be handed back has it')
      for (const id of ['theirs', 'free', 'done']) assert.equal(handBack(id), null, `${id}: can_release is false`)
    })
    await check(`${language}: no Hand back on a task that waits for approval`, () => {
      assert.ok(handBack('held'), 'positive control: a task that does not wait has it')
      for (const id of ['wait', 'own', 'sent']) assert.equal(handBack(id), null, `${id}: waits, though can_release is true`)
    })
    await check(`${language}: Hand back asks its review, not the sheet, and the confirmation releases that task`, async () => {
      const button = handBack('held')
      assert.ok(button, 'Hand back is on the row')
      await surface.click(button)
      assert.equal(sheetOpen(surface), false, 'the row\'s sheet does not open')
      assert.ok(surface.text().includes(words.inventory_check_task_release_review_title), 'the review of the sheet\'s Hand back')
      assert.equal(world.count('release'), 0, 'nothing is sent before the answer')
      await surface.click(surface.findAll(node => node.tagName === 'BUTTON' && node.textContent === words.inventory_check_task_release).at(-1)!)
      assert.deepEqual(world.ofRoute('release').map(call => call.params.id), ['held'])
      assert.equal(sheetOpen(surface), false)
      assert.deepEqual(actionsIn(taskRowOf(surface, 'held')), ['pickup', 'more'], 'the task is free again')
    })
    await surface.unmount()
  }
  world.language = 'en'
  assert.deepEqual(red, [], `Hand back on the row:\n${red.join('\n')}`)
}

// ---- the row: number then state, its buttons and one "...", nothing else; the amber row is the one that needs approval ----
for (const language of ['en', 'km'] as const) {
  const words = pack(language)
  world.language = language; reset(); open('tasks')
  const surface = await world.mount()
  assert.deepEqual(actionsIn(taskRowOf(surface, 'wait')), ['approve', 'recount', 'more'], `${language}: a task that waits: Approve, Hand back for a recount and "..."`)
  assert.deepEqual(actionsIn(taskRowOf(surface, 'own')), ['approve', 'recount', 'more'], `${language}: own count: Approve is drawn, greyed`)
  assert.deepEqual(actionsIn(taskRowOf(surface, 'free')), ['pickup', 'more'], `${language}: nobody holds it: Pick up and "..."`)
  assert.deepEqual(actionsIn(taskRowOf(surface, 'held')), ['release', 'more'], `${language}: someone holds it: Hand back and "..."`)
  assert.deepEqual(actionsIn(taskRowOf(surface, 'done')), ['more'], `${language}: a closed task: only "..."`)
  assert.equal(actionIn(surface, taskRowOf(surface, 'own'), 'approve')!.getAttribute('aria-disabled'), 'true', `${language}: the greyed Approve says it is off`)
  assert.equal(actionIn(surface, taskRowOf(surface, 'wait'), 'approve')!.getAttribute('aria-disabled'), null)
  const more = actionIn(surface, taskRowOf(surface, 'held'), 'more')!
  assert.ok(more.getAttribute('aria-label')?.startsWith(words.more_actions) && more.getAttribute('aria-label')?.includes('T-7'), `${language}: "..." is named with its task (${more.getAttribute('aria-label')})`)
  assert.ok(more.querySelectorAll('svg').length === 1 && more.textContent === '', `${language}: "..." is an icon`)

  for (const [id, number] of [['wait', 'T-5'], ['held', 'T-7'], ['done', 'T-3']] as const) {
    const row = taskRowOf(surface, id)
    const chip = row.querySelector('[data-task-waiting]') ?? row.querySelector('[data-session-status]')!
    const no = row.querySelector('[data-task-no]')!
    assert.equal(no.textContent, number)
    assert.ok(indexOf(surface, no) < indexOf(surface, chip), `${language} ${id}: the number comes before the state`)
    assert.ok(!classOf(no).includes('rounded-full') && !classOf(chip).includes('rounded-full'), `${language} ${id}: rectangle chips`)
    assert.equal(row.querySelectorAll('[data-task-waiting]').length + row.querySelectorAll('[data-session-status]').length, 1, `${language} ${id}: one state chip`)
  }
  for (const id of ['wait', 'own']) {
    const row = taskRowOf(surface, id)
    assert.equal(row.getAttribute('data-task-attention'), '', `${language} ${id}: marked for attention`)
    assert.ok(/\bbg-amber-50\b/.test(classOf(row)) && /\bborder-l-4\b/.test(classOf(row)) && /\bborder-l-amber-400\b/.test(classOf(row)), `${language} ${id}: amber tint and amber left edge`)
    assert.equal(row.querySelector('[data-task-waiting]')!.textContent, words.inventory_check_task_waiting, `${language} ${id}: the one word for the state`)
  }
  for (const id of ['free', 'held', 'done']) {
    const row = taskRowOf(surface, id)
    assert.equal(row.getAttribute('data-task-attention'), null, `${language} ${id}: not marked`)
    assert.ok(!/amber/.test(classOf(row)), `${language} ${id}: no tint (${classOf(row)})`)
  }

  // line 2: the ring with done/total, the date and the person; who created it is in the sheet, not on the row
  const held = taskRowOf(surface, 'held')
  assert.equal(held.querySelector('[data-task-progress]')!.textContent, '2/4', `${language}: the ring carries the bare figure`)
  assert.ok(held.querySelector('[data-task-progress]')!.getAttribute('aria-label')?.includes(fill(words.inventory_check_task_progress, { done: 2, total: 4 })), `${language}: and names it in full`)
  const picker = held.querySelector('[data-task-picker]')!
  const sentence = fill(words.inventory_check_task_picked_up_by, { name: '@dara' })
  assert.equal(picker.getAttribute('title'), sentence, `${language}: the words are the tooltip`)
  assert.ok(picker.querySelectorAll('svg').length === 1, `${language}: a person icon`)
  const seen = picker.querySelectorAll('span').filter(node => node.getAttribute('aria-hidden') === 'true' && node.textContent === '@dara')
  const spoken = picker.querySelectorAll('span').filter(node => classOf(node).includes('sr-only') && node.textContent === sentence)
  assert.ok(seen.length === 1 && spoken.length === 1, `${language}: seen "@dara", spoken "${sentence}"`)
  assert.equal(surface.findAll(node => node.getAttribute('data-task-issuer') !== null).length, 0, `${language}: nobody's "Created by" on a row`)
  assert.ok(!surface.text().includes(words.inventory_check_created_by), `${language}: and the words are not on the board`)
  await surface.unmount()
}
world.language = 'en'
const en = pack('en'), km = pack('km')
assert.equal(en.inventory_check_task_waiting, 'Attention!'); assert.equal(en.inventory_check_approval_pending, 'Attention!')
assert.equal(km.inventory_check_task_waiting, 'ត្រូវពិនិត្យ!'); assert.equal(km.inventory_check_approval_pending, 'ត្រូវពិនិត្យ!')

// ---- a press anywhere on the row, and on "...", open the same sheet: a dialog on a PC, a bottom sheet on a phone ----
for (const [where, shape] of [[false, 'dialog'], [true, 'bottom sheet']] as const) {
  phone(where); reset(); open('tasks')
  const surface = await world.mount()
  const byRow = await openSheet(surface, 'held')
  assert.equal(shapeOf(byRow), shape, `${where ? 'phone' : 'PC'}: a press on the row opens a ${shape}`)
  assert.equal(world.count('list'), 0, 'opening the sheet does not open the task')
  const rowActions = actionsIn(byRow)
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.close, 'close'))
  assert.equal(sheetOpen(surface), false, 'the sheet closes')
  await surface.click(actionIn(surface, taskRowOf(surface, 'held'), 'more')!)
  assert.deepEqual(actionsIn(sheetOf(surface, 'held')), rowActions, '"..." opens the same sheet')
  assert.equal(shapeOf(sheetOf(surface, 'held')), shape)
  await surface.unmount()
}
phone(false)

// ---- what the sheet holds, and which buttons this account gets ----
{
  reset(); open('tasks')
  const surface = await world.mount()
  const buttonsFor = async (id: string) => { const sheet = await openSheet(surface, id); const found = actionsIn(sheet); await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.close, 'close')); return found }
  assert.deepEqual(await buttonsFor('wait'), ['approve', 'details', 'recount', 'close', 'history'], 'a sent count is handed back for a recount, not merely let go of')
  assert.deepEqual(await buttonsFor('own'), ['approve', 'details', 'recount', 'close', 'history'], 'the two the rule greys stay in place')
  assert.deepEqual(await buttonsFor('free'), ['pickup', 'details', 'close', 'history'])
  assert.deepEqual(await buttonsFor('held'), ['details', 'release', 'close', 'history'])
  assert.deepEqual(await buttonsFor('done'), ['details', 'history'])

  const sheet = await openSheet(surface, 'held')
  for (const button of sheet.querySelectorAll('[data-task-action]')) {
    assert.ok(button.querySelectorAll('svg').length === 1 && button.textContent !== '', `${button.getAttribute('data-task-action')}: an icon and a word`)
  }
  assert.deepEqual(sheet.querySelectorAll('[data-task-detail-row]').map(node => node.getAttribute('data-task-detail-row')), ['date', 'products', 'counted', 'picked_up', 'created_by', 'differences'], 'the facts, one line each')
  const fact = (id: string) => sheetOf(surface, 'held').querySelectorAll('[data-task-detail-row]').find(node => node.getAttribute('data-task-detail-row') === id)!.textContent
  assert.ok(fact('products').includes('4') && fact('counted').includes('2/4') && fact('picked_up').includes('@dara') && fact('created_by').includes('@boss'), 'each fact says its figure')
  assert.ok(sheetOf(surface, 'held').textContent.includes('T-7') || surface.text().includes('T-7'), 'the number heads the sheet')
  await surface.unmount()
}

// ---- differences found: the products whose count differs from stock and has not moved since, counted once per product; an uncounted task reads nothing ----
{
  reset()
  world.details.set('held', { stock_differences: [{ product_id: 6, name: 'Soap', moved_since_count: false }, { product_id: 6, name: 'Soap', moved_since_count: false }, { product_id: 8, name: 'Oil', moved_since_count: true }] })
  open('tasks')
  const surface = await world.mount()
  // The waiting rows read their own details once on arrival (the "Stock changed" line); what follows counts the sheet's reads.
  await surface.settle(); world.reset()
  const sheet = await openSheet(surface, 'held')
  const row = sheet.querySelectorAll('[data-task-detail-row]').find(node => node.getAttribute('data-task-detail-row') === 'differences')!
  assert.equal(row.textContent, `${en.inventory_check_issue}1`, 'one product differs (a moved one needs a new count, not a difference)')
  assert.equal(world.count('details'), 1, 'one read for the sheet')
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.close, 'close'))
  world.reset()
  const free = await openSheet(surface, 'free')
  assert.equal(world.count('details'), 0, 'nothing counted: the sheet needs no read')
  assert.equal(free.querySelectorAll('[data-task-detail-row]').filter(node => node.getAttribute('data-task-detail-row') === 'differences').length, 0, 'and says nothing about differences')
  await surface.unmount()
}

// ---- History: the task's events, under the buttons, from one read ----
{
  reset()
  world.details.set('free', { events: [{ at: '2026-11-18T03:00:00.000Z', code: 'issued', by: 'boss' }] })
  open('tasks')
  const surface = await world.mount()
  await surface.settle(); world.reset()
  await openSheet(surface, 'free')
  assert.equal(sheetOf(surface, 'free').querySelectorAll('[data-task-event]').length, 0, 'no history until it is asked for')
  await surface.click(actionIn(surface, sheetOf(surface, 'free'), 'history')!)
  assert.equal(sheetOf(surface, 'free').querySelectorAll('[data-task-event]').length, 1)
  assert.equal(world.count('details'), 1)
  await surface.click(actionIn(surface, sheetOf(surface, 'free'), 'history')!)
  assert.equal(sheetOf(surface, 'free').querySelectorAll('[data-task-event]').length, 0, 'a second press folds it away')
  await surface.click(actionIn(surface, sheetOf(surface, 'free'), 'history')!)
  assert.equal(world.count('details'), 1, 'and asks for it once')
  await surface.unmount()
}

// ---- Details opens the task's products; the other buttons do what they say ----
{
  reset(); open('tasks')
  let surface = await world.mount()
  const sheet = await openSheet(surface, 'held')
  await surface.click(actionIn(surface, sheet, 'details')!)
  assert.equal(world.ofRoute('list').at(-1)?.params.taskId, 'held', 'Details opens the task')
  assert.equal(sheetOpen(surface), false, 'and the sheet is gone')
  await surface.unmount()

  reset(); open('tasks'); surface = await world.mount()
  await surface.click(actionIn(surface, await openSheet(surface, 'wait'), 'approve')!)
  assert.equal(sheetOpen(surface), false, 'Approve closes the sheet')
  assert.ok(surface.text().includes(en.inventory_check_task_approve_review_title), 'and asks its review')
  assert.equal(world.count('approve'), 0, 'nothing is sent before the answer')
  await surface.unmount()
}

// ---- why T-4 has no Approve: the greyed button opens the sheet, one line says why, and neither greyed button does anything ----
for (const language of ['en', 'km'] as const) {
  const words = pack(language)
  world.language = language; reset(); open('tasks')
  const surface = await world.mount()
  await surface.click(actionIn(surface, taskRowOf(surface, 'own'), 'approve')!)
  const sheet = sheetOf(surface, 'own')
  assert.equal(surface.text().includes(words.inventory_check_task_approve_review_title), false, `${language}: no review opened`)
  const reason = sheet.querySelector('[data-task-own-count]')!
  assert.ok(reason, `${language}: the sheet says why`)
  assert.equal(reason.textContent, words.inventory_check_task_own_count, `${language}: "${words.inventory_check_task_own_count}"`)
  assert.equal(actionIn(surface, sheet, 'approve')!.getAttribute('aria-disabled'), 'true')
  assert.equal(actionIn(surface, sheet, 'close')!.getAttribute('aria-disabled'), 'true', `${language}: Close task follows the same rule`)
  await surface.click(actionIn(surface, sheetOf(surface, 'own'), 'approve')!)
  await surface.click(actionIn(surface, sheetOf(surface, 'own'), 'close')!)
  assert.equal(world.count('approve') + world.count('close'), 0, `${language}: a greyed button sends nothing`)
  assert.equal(surface.findAll(node => node.tagName === 'DL').length, 1, `${language}: and asks nothing (the one list is the sheet's facts)`)
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === words.close, 'close'))
  // a task that waits and may be approved has no such line
  const plain = await openSheet(surface, 'wait')
  assert.equal(plain.querySelector('[data-task-own-count]'), null, `${language}: no line where nothing is blocked`)
  await surface.unmount()
}
world.language = 'en'
assert.equal(en.inventory_check_task_own_count, 'You counted this. Another person approves.')
assert.equal(km.inventory_check_task_own_count, 'អ្នកបានរាប់កិច្ចការនេះ។ អ្នកផ្សេងត្រូវអនុម័ត។')

// ---- an account that may not issue sees no greyed Close: it never had one ----
{
  reset(); world.user = viewerUser('employee'); world.capabilities = { ...world.capabilities, issue: false }
  world.board = [task('own', { task_no: 4, total: 2, done: 2, approval_state: 'waiting', approve_blocked: 'own_count', can_approve: false, can_pickup: false, can_close: false })]
  open('tasks')
  const surface = await world.mount()
  assert.deepEqual(actionsIn(await openSheet(surface, 'own')), ['approve', 'details', 'history'])
  await surface.unmount()
  world.user = viewerUser('admin'); world.capabilities = { ...world.capabilities, issue: true }
}

// ---- inside a task: Back and "..." come first, then the search, in one bar; "..." opens the same sheet (without Details: we are there) ----
for (const [where] of [[false], [true]] as const) {
  phone(where); reset(); open('tasks')
  const surface = await world.mount()
  await surface.click(actionIn(surface, await openSheet(surface, 'held'), 'details')!)
  const bar = surface.find(node => node.getAttribute('data-task-bar-row') !== null, 'bar row')
  assert.deepEqual(actionsIn(bar), ['more'], 'the bar holds no other action')
  const back = surface.find(node => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === en.back, 'Back')
  const search = surface.find(node => node.getAttribute('id') === 'inventory-check-search', 'search')
  const moreButton = actionIn(surface, bar, 'more')!
  assert.ok(bar.contains(back) && bar.contains(search), 'Back, "..." and the search share one bar')
  assert.ok(indexOf(surface, back) < indexOf(surface, moreButton) && indexOf(surface, moreButton) < indexOf(surface, search), 'Back, then "...", then the search')
  // With the sales group on, these are about 200 px wide: in the bar they leave no room for the search on a phone (review, 25 Dec), so below 1024 px they take their own row.
  const sales = surface.find(node => node.getAttribute('data-inventory-check-sales-controls') !== null, 'sales controls')
  assert.ok(!bar.contains(sales), 'the sales controls are outside the row of Back, "..." and the search')
  const around = String(sales.parentNode!.getAttribute('class'))
  assert.ok(sales.parentNode!.contains(bar) && /\bflex-col\b/.test(around) && /\blg:flex-row\b/.test(around), `their own row below 1024 px: ${around}`)
  const info = surface.find(node => node.getAttribute('data-task-info') !== null, 'task line')
  const no = info.querySelector('[data-task-no]')!, chip = info.querySelector('[data-session-status]')!
  assert.ok(indexOf(surface, no) < indexOf(surface, chip), 'the number comes before the state inside a task too')
  await surface.click(moreButton)
  assert.deepEqual(actionsIn(sheetOf(surface, 'held')), ['release', 'close', 'history'], 'the same sheet, without Details')
  await surface.unmount()
}
// ---- a sheet button closes the sheet; the second tap of a double tap is eaten, or it lands on the row the closing sheet uncovers (review, 25 Dec) ----
{
  phone(true); reset(); open('tasks')
  const surface = await world.mount()
  const sheet = await openSheet(surface, 'held')
  type Press = (event: { target: unknown; cancelable: boolean; stopPropagation: () => void; preventDefault: () => void }) => void
  const target = globalThis.window as unknown as { addEventListener: (type: string, listener: Press, options?: { capture?: boolean }) => void }
  const add = target.addEventListener, guards = new Map<string, Press>()
  const row = taskRowOf(surface, 'held'), question = actionIn(surface, sheet, 'history')!
  target.addEventListener = (type, listener, options) => { if (options?.capture) guards.set(type, listener) }
  await surface.click(actionIn(surface, sheet, 'details')!)
  target.addEventListener = add
  assert.ok(['pointerdown', 'touchstart', 'click'].every((type) => guards.has(type)), `presses are watched for a moment after a sheet button: [${[...guards.keys()].join(',')}]`)
  const eaten = (node: unknown): boolean => { let stopped = false; guards.get('click')!({ target: node, cancelable: true, stopPropagation: () => { stopped = true }, preventDefault: () => {} }); return stopped }
  assert.equal(eaten(row), true, 'the second tap does not reach a row')
  // The button's own question opens straight after and must stay pressable (an end-to-end run caught the guard swallowing it).
  assert.equal(eaten(question), false, 'anything that is not a row is left alone')
  await surface.unmount()
}
phone(false)
forgetDeviceDrafts()
await world.harness.close()
console.log('inventoryCheckTaskRowSheet passed: one short row, one sheet, the reason for a greyed Approve, the bar inside a task')
