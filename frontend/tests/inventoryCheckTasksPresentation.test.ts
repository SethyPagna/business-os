import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { actionIn, createTasksWorld, open, openSheet, pack, rowOf, sheetOf, sheetOpen, task, taskRowOf, viewerUser, type Surface } from './inventoryCheckTasksWorld.ts'
import { forgetDeviceDrafts } from './inventoryCheckDeviceDrafts.ts'

// T2 round 3b, and the owner's 25 Dec 2026 row: what the Tasks screens show and how a row answers a tap. The progress is one figure with the words as its name, the board row is one tap
// target (it opens the task's sheet) with a real button for its name, Issue mode ticks on a row tap, and the copy keeps its meaning in both packs.
const world = await createTasksWorld()
world.user = viewerUser('admin')
const occurrences = (text: string, figure: string) => text.split(figure).length - 1
const reset = () => { forgetDeviceDrafts(); world.calls.length = 0; world.notices.length = 0; world.failures = {}; world.board = []; world.taskProducts.clear() }

// ---- each row of the list is one card (owner, 29 Dec 2026: "box card pill or line division ... for better distinction"), tasks and counts alike ----
{
  const red: string[] = []
  const check = (what: string, run: () => void) => { try { run() } catch (error) { red.push(`${what}: ${(error as Error).message.split('\n')[0]}`) } }
  const tokens = (node: { getAttribute: (name: string) => string | null }) => (node.getAttribute('class') ?? '').split(/\s+/)
  const count = (id: string, over: Record<string, unknown> = {}) => ({ id, branch_id: 1, created_by: 7, title: '', status: 'closed', revision: 1, started_at: '2026-11-20T02:00:00.000Z', updated_at: '2026-11-20T03:00:00.000Z', closed_at: '2026-11-20T03:00:00.000Z',
    scope: { membership: 'submission' }, branch_name: 'Main', creator_name: 'sok', progress: { total: 4, done: 3, issue: 1, unstarted: 0 }, ...over })
  // The amber of a waiting card must beat the card's own background and border. In the dark theme main.css sets both with !important.
  assert.match(readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8'), /\.dark \.card\s*\{ background-color:[^;]*!important; border-color:[^;]*!important;/)
  for (const language of ['en', 'km'] as const) {
    world.language = language; reset()
    world.board = [task('open', { task_no: 1 }), task('waits', { task_no: 2, done: 4, approval_state: 'waiting' }), task('closed', { task_no: 3, done: 4, status: 'closed', closed_at: '2026-11-18T09:00:00.000Z' })]
    world.outside = { active: [count('c-waits', { review: { state: 'waiting', waiting_at: '2026-11-20T03:00:00.000Z', approved_at: null, can_approve: true } }), count('c-open', { status: 'open', closed_at: null })], done: [count('c-done')] }
    open('tasks')
    const surface = await world.mount()
    const rows = surface.findAll(node => node.getAttribute('data-inventory-check-task') !== null || node.getAttribute('data-inventory-check-count') !== null)
    const nameOf = (row: (typeof rows)[number]) => row.getAttribute('data-inventory-check-task') ?? row.getAttribute('data-inventory-check-count')!
    assert.deepEqual(rows.map(nameOf), ['open', 'waits', 'c-waits', 'c-open', 'closed', 'c-done'], `${language}: tasks and counts are both listed`)
    const opener = (row: (typeof rows)[number]) => row.querySelector('[data-task-open]')!
    const waiting = (row: (typeof rows)[number]) => ['waits', 'c-waits'].includes(nameOf(row))
    check(`${language}: every row is a card`, () => {
      // The density setting pads every .card: the list's cards keep their own padding, or a row grows and the columns move.
      for (const row of rows) assert.ok(tokens(row).includes('card') && tokens(row).includes('[&.card.card]:!p-0'), `${nameOf(row)} is not a card (${row.getAttribute('class')})`)
    })
    check(`${language}: cards are apart, not ruled`, () => {
      const list = surface.find(node => node.getAttribute('data-inventory-check-tasks') !== null, 'list')
      assert.ok(tokens(list).includes('space-y-2') && !tokens(list).includes('divide-y'), `a gap between cards (${list.getAttribute('class')})`)
    })
    check(`${language}: a card is no taller than the row was`, () => {
      // 1 px border and 3 px room above and below: the 4 px of the old py-1. The row stays the card's own child.
      for (const row of rows) assert.ok(opener(row).parentNode === row && tokens(opener(row)).includes('py-[3px]') && !tokens(opener(row)).includes('py-1'), `${nameOf(row)}: ${opener(row).getAttribute('class')}`)
    })
    check(`${language}: a waiting card keeps its amber edge and tint in both themes`, () => {
      for (const row of rows) {
        const amber = ['border-l-4', 'border-l-amber-400', 'bg-amber-50', 'dark:!border-l-amber-500', 'dark:!bg-amber-950/30']
        if (waiting(row)) for (const token of amber) assert.ok(tokens(row).includes(token), `${nameOf(row)}: ${token} is missing (${row.getAttribute('class')})`)
        else assert.ok(!/amber|border-l/.test(row.getAttribute('class') ?? ''), `${nameOf(row)}: a plain card (${row.getAttribute('class')})`)
      }
    })
    check(`${language}: every card starts its content at the same place`, () => {
      // 4 px edge + 8 px on a waiting card, 1 px border + 11 px on the rest: the columns from xl stay in line.
      for (const row of rows) assert.ok(tokens(opener(row)).includes(waiting(row) ? 'pl-2' : 'pl-[11px]') && tokens(opener(row)).includes('pr-1'), `${nameOf(row)}: ${opener(row).getAttribute('class')}`)
    })
    await surface.unmount()
  }
  world.language = 'en'; world.outside = { active: [], done: [] }
  assert.deepEqual(red, [], `one card per row:\n${red.join('\n')}`)
}

// ---- the board row: one figure, a named button, a tap anywhere opens the sheet ----
for (const language of ['en', 'km'] as const) {
  const words = pack(language)
  world.language = language
  reset(); world.board = [task('t1', { total: 4, done: 0, title: 'Shelf A' }), task('t4', { total: 4, done: 4 }), task('t6', { status: 'closed', done: 4, closed_at: '2026-11-18T09:00:00.000Z', at_close: true }), task('t7', { total: 5, done: 2, removed: 3 })]
  world.taskProducts.set('t1', [1, 2, 3, 4])
  open('tasks')
  const surface = await world.mount()
  const first = taskRowOf(surface, 't1')
  // one bare figure at every width; the sentence is its accessible name and tooltip
  const progress = first.querySelector('[data-task-progress]')!
  assert.equal(progress.textContent, '0/4', `${language}: the figure is the bare done/total`)
  assert.equal(occurrences(first.textContent, '0/4'), 1, `${language}: "0/4" is written once`)
  assert.equal(progress.getAttribute('aria-label'), words.inventory_check_task_progress.replace('{done}', '0').replace('{total}', '4'), `${language}: named by the words`)
  assert.equal(progress.getAttribute('title'), progress.getAttribute('aria-label'))
  // a phone shows the issued day only (the name already carries it and a phone row is two lines); the full date and time come from xl
  const issued = surface.find(node => node.getAttribute('data-task-issued') !== null && first.contains(node), 'issued cell')
  const parts = issued.querySelectorAll('span')
  assert.equal(parts.length, 2, `${language}: the issued cell has a phone part and a wide part`)
  assert.match(parts[0].textContent, /^\d\d\/\d\d\/\d{4}$/, `${language}: the phone part is the day only`); assert.ok(String(parts[0].getAttribute('class')).includes('roomy:hidden'))
  assert.match(parts[1].textContent, /^\d\d\/\d\d(\/\d{4})? \d\d:\d\d$/, `${language}: the wide part is the date and time (no year in the current year)`); assert.ok(String(parts[1].getAttribute('class')).includes('hidden roomy:inline'))
  const closedCell = surface.find(node => node.getAttribute('data-task-closed') !== null && taskRowOf(surface, 't6').contains(node), 'closed date')
  const closedParts = closedCell.querySelectorAll('span')
  assert.equal(closedParts[0].textContent, '18/11/2026', `${language}: a closed row carries the closed day`); assert.match(closedParts[1].textContent, /^18\/11(\/2026)? 16:00$/, `${language}: and from xl the closed date-time`)
  assert.ok(closedCell.getAttribute('title')?.startsWith(`${words.shift_status_closed} `), `${language}: its tooltip says the date is the closing one`)
  assert.equal(occurrences(taskRowOf(surface, 't6').textContent, '4/4'), 1, `${language}: the figure once on a closed row too`)
  // The figure is bare, so the two meanings it would hide stay visible: a closed row keeps its Closed chip (the figure is "at close"), and removed products show as a minus figure named in full.
  const closedChip = surface.find(node => node.getAttribute('data-session-status') === 'closed' && taskRowOf(surface, 't6').contains(node), 'closed chip')
  assert.equal(closedChip.textContent.trim(), words.shift_status_closed, `${language}: a closed row says Closed in its chip`)
  assert.ok(!String(closedChip.getAttribute('class')).includes('hidden'), `${language}: and the chip is not hidden at any width`)
  const removedWords = words.inventory_check_task_removed.replace('{count}', '3')
  const removed = surface.find(node => node.getAttribute('data-task-removed') !== null, 'removed figure')
  assert.equal(removed.textContent, '−3', `${language}: a minus and the count`)
  assert.equal(removed.getAttribute('aria-hidden'), 'true', `${language}: it is hidden from screen readers (the group label already says it)`)
  assert.ok(!/(^|\s)hidden(\s|$)/.test(String(removed.getAttribute('class'))), `${language}: shown at every width`)
  assert.ok(taskRowOf(surface, 't7').querySelector('[data-task-progress]')!.getAttribute('aria-label')?.includes(removedWords), `${language}: the full words are in the group's name`)
  assert.equal(surface.findAll(node => node.getAttribute('data-task-removed') !== null).length, 1, `${language}: only the row with removed products has one`)
  assert.equal(occurrences(taskRowOf(surface, 't4').textContent, '4/4'), 1, `${language}: the figure of a finished task, once`)
  const ring = progress.querySelectorAll('svg')[0]
  assert.ok(ring, `${language}: the ring is drawn`)
  assert.equal(ring.getAttribute('aria-hidden'), 'true', `${language}: the ring is hidden from screen readers (the words beside it name the progress)`)
  assert.equal(ring.getAttribute('role'), null)
  assert.ok(!first.textContent.includes(words.inventory_check_progress), `${language}: a task never says "${words.inventory_check_progress}" (Checked)`)
  // the name is the row's one real button; its full text is the tooltip
  const names = first.querySelectorAll('button').filter(node => node.getAttribute('data-task-name') !== null)
  assert.equal(names.length, 1, `${language}: one name button per row`)
  assert.equal(names[0].getAttribute('title'), 'Shelf A', `${language}: the full name is its tooltip`)
  assert.equal(names[0].textContent, 'Shelf A')
  assert.equal(names[0].getAttribute('tabindex'), null, `${language}: the name button is a normal tab stop`)
  const opener = surface.find(node => node.getAttribute('data-task-open') !== null && first.contains(node), 'row opener')
  assert.equal(opener.getAttribute('tabindex'), null, `${language}: the row itself is not a second tab stop: the name button is the keyboard control`)
  await surface.click(names[0])
  assert.equal(surface.findAll(node => node.getAttribute('data-task-details') !== null).length, 1, `${language}: a tap on the name opens one sheet (a click is not handled by both the button and the row)`)
  assert.equal(world.ofRoute('list').filter(call => call.params.taskId === 't1').length, 0, `${language}: and not yet the task's products`)
  await surface.click(actionIn(surface, sheetOf(surface, 't1'), 'details')!)
  assert.equal(world.ofRoute('list').filter(call => call.params.taskId === 't1').length, 1, `${language}: Details opens the task, once`)
  assert.equal(occurrences(surface.find(node => node.getAttribute('data-task-info') !== null, 'task line').textContent, '0/4'), 1, `${language}: the task's own line writes the progress once too`)
  await surface.unmount()
  // a tap on the row outside the name opens the sheet too
  world.reset(); open('tasks')
  const again = await world.mount()
  assert.equal(sheetOpen(again), false)
  await openSheet(again, 't1')
  assert.equal(world.ofRoute('list').filter(call => call.params.taskId === 't1').length, 0, `${language}: a tap on the row opens the sheet, not the task`)
  await again.unmount()
}

// ---- Count sessions (the older list, still used where there are no tasks): a pickup row writes its progress once too ----
world.language = 'en'; reset()
const english = pack('en')
const mountSessions = () => world.harness.mount({ component: 'components/inventory/InventoryCheckSessionsList.tsx', app: {}, doubles: {}, props: { items: world.failures.sessionItems, t: (key: string) => english[key] ?? key, onOpen() {}, onOpenTask() {} } })
world.failures.sessionItems = [{ id: 'p1', branch_id: 1, created_by: 7, title: '', status: 'open', revision: 0, started_at: '2026-11-19T02:00:00.000Z', updated_at: '2026-11-19T02:00:00.000Z', scope: { membership: 'pickup', task: 't1' }, branch_name: 'Main',
  task: { id: 't1', title: '', status: 'open', total: 4, done: 1 }, progress: { total: 0, done: 0, issue: 0, unstarted: 0 } },
{ id: 's2', branch_id: 1, created_by: 7, title: '', status: 'open', revision: 0, started_at: '2026-11-19T01:00:00.000Z', updated_at: '2026-11-19T01:00:00.000Z', scope: {}, branch_name: 'Main', progress: { total: 5, done: 2, issue: 1, unstarted: 2 } }]
{
  const surface = await mountSessions()
  const pickup =surface.find(node => node.getAttribute('data-inventory-check-task-group') === 't1', 'task row (the pickup folds into its task)')
  assert.equal(occurrences(pickup.textContent, '1/4'), 1, 'a pickup row writes "1/4 counted" once')
  const own = surface.find(node => node.getAttribute('data-inventory-check-session') === 's2', 'session row')
  assert.equal(occurrences(own.textContent, '3/5'), 1, 'a plain session keeps its ring figure (the default is unchanged)')
  assert.ok(own.querySelectorAll('svg').some(node => node.getAttribute('role') === 'img' && /3\/5/.test(node.getAttribute('aria-label') ?? '')), 'and the ring keeps its accessible name')
  await surface.unmount()
}
delete world.failures.sessionItems
// a task's folded count rows carry the cells of a normal session row (who, counted figures), not only a state and a date
world.failures.sessionItems = [{ id: 'c1', branch_id: 1, created_by: 7, title: '', status: 'closed', revision: 0, started_at: '2026-11-19T02:00:00.000Z', updated_at: '2026-11-19T02:00:00.000Z', closed_at: '2026-11-19T03:00:00.000Z', scope: { membership: 'submission', task: 't1' }, branch_name: 'Main', creator_name: 'sok',
  task: { id: 't1', title: 'Shelf A' }, progress: { total: 6, done: 4, issue: 2, unstarted: 0 } }]
{
  const surface = await mountSessions()
  const group = surface.find(node => node.getAttribute('data-inventory-check-task-group') === 't1', 'task row')
  await surface.click(surface.find(node => node.getAttribute('data-task-group-toggle') !== null && group.contains(node), 'chevron'))
  const child = surface.find(node => node.getAttribute('data-inventory-check-session') === 'c1', 'folded count row')
  assert.ok(child.textContent.includes('sok'), 'the folded row says who counted')
  assert.ok(child.querySelectorAll('svg').some(node => node.getAttribute('role') === 'img' && /6\/6/.test(node.getAttribute('aria-label') ?? '')), 'and the progress ring of a normal row')
  assert.ok(child.querySelector('[data-session-counts]'), 'with the done / differs figures')
  assert.ok(child.textContent.includes('19/11/2026'), 'and the closed time')
  await surface.unmount()
}

// ---- Issue mode: a tap on a row ticks it; the image still opens the product ----
reset(); world.language = 'en'; open('products')
{
  const surface: Surface = await world.mount()
  await surface.click(surface.find(node => node.tagName === 'BUTTON' && node.hasAttribute('data-issue-entry'), 'Issue entry'))
  const picked = () => surface.findAll(node => node.getAttribute('data-picked-pill') !== null).map(node => node.textContent).join('')
  assert.equal(picked(), '', 'nothing ticked')
  await surface.click(rowOf(surface, 3))
  assert.equal(picked(), '1', 'a tap on the row ticks it')
  await surface.click(rowOf(surface, 5))
  assert.equal(picked(), '2', 'a second row')
  await surface.click(rowOf(surface, 3))
  assert.equal(picked(), '1', 'a second tap unticks it')
  assert.ok(rowOf(surface, 3).getAttribute('aria-label')?.startsWith('Product 3'), 'the row is named by the product while ticking, not "Open product"')
  await surface.unmount()
}

// ---- a reopened task says why, when and (when the server names them) by whom; a row without the field draws nothing ----
for (const language of ['en', 'km'] as const) {
  const words = pack(language)
  world.language = language; reset()
  const at = '2026-11-19T07:30:00.000Z'
  const reopen = (id: string, reopened: { at: string; reason: string; by?: string }) => ({ ...task(id), reopened })
  world.board = [reopen('r1', { at, reason: 'count_reopened', by: 'dara' }), reopen('r2', { at, reason: 'set_undone' }), reopen('r3', { at, reason: 'set_undone', by: 'sok' }), reopen('r4', { at, reason: 'count_reopened' }), task('r5')]
  open('tasks')
  const surface = await world.mount()
  const line = (id: string) => taskRowOf(surface, id).querySelectorAll('p').filter(node => node.getAttribute('data-task-reopened') !== null)
  const stamp = line('r4')[0].textContent.split(' · ')[1]
  assert.match(stamp, /^\d\d\/\d\d\/\d{4} \d\d:\d\d$/, `${language}: the app's own date-time format`)
  assert.equal(line('r1')[0].textContent, `${words.inventory_check_task_reopened_count} · ${stamp} · dara`, `${language}: a count taken back, with the name`)
  assert.equal(line('r2')[0].textContent, `${words.inventory_check_task_reopened_set} · ${stamp}`, `${language}: a Set undone, no name when the server sends none`)
  assert.equal(line('r3')[0].textContent, `${words.inventory_check_task_reopened_set} · ${stamp} · sok`, `${language}: a Set undone, with the name`)
  assert.equal(line('r4')[0].textContent, `${words.inventory_check_task_reopened_count} · ${stamp}`, `${language}: a count taken back, no name`)
  assert.equal(line('r5').length, 0, `${language}: no field, no line`)
  assert.notEqual(words.inventory_check_task_reopened_count, words.inventory_check_task_reopened_set, `${language}: one string per reason`)
  await surface.unmount()
}

// ---- the wide date keeps its year unless it is the current one ----
{
  const { wideDateTime } = await import('../src/components/inventory/inventoryCheckTaskText.ts')
  assert.match(wideDateTime('2025-06-15T05:00:00.000Z', 2026), /^15\/06\/2025 \d\d:\d\d$/, 'an earlier year keeps its year')
  assert.match(wideDateTime('2027-06-15T05:00:00.000Z', 2026), /^15\/06\/2027 \d\d:\d\d$/, 'a later year keeps its year')
  assert.match(wideDateTime('2026-06-15T05:00:00.000Z', 2026), /^15\/06 \d\d:\d\d$/, 'the current year is dropped')
  // The default must be read at each call: with the clock moved to another year, "this year" moves with it.
  const RealDate = Date
  const atYear = (year: number) => class extends RealDate {
    constructor(...args: ConstructorParameters<typeof Date>) { if (args.length) super(...args); else super(`${year}-03-01T05:00:00.000Z`) }
  } as DateConstructor
  try {
    for (const year of [2029, 2031]) {
      globalThis.Date = atYear(year)
      const inYear = `${year}-06-15T05:00:00.000Z`
      const lastYear = `${year - 1}-06-15T05:00:00.000Z`
      assert.equal(wideDateTime(inYear), wideDateTime(inYear, new Date().getFullYear()), `${year}: the default is the live year`)
      assert.match(wideDateTime(inYear), /^15\/06 \d\d:\d\d$/, `${year}: a day in the live year drops the year`)
      assert.match(wideDateTime(lastYear), new RegExp(`^15/06/${year - 1} \\d\\d:\\d\\d$`), `${year}: the year before keeps its year`)
    }
  } finally { globalThis.Date = RealDate }
  const nowYear = new Date().getFullYear()
  assert.equal(wideDateTime(`${nowYear}-06-15T05:00:00.000Z`), wideDateTime(`${nowYear}-06-15T05:00:00.000Z`, nowYear), 'the default year is the real current one')
}

// ---- icons: Tasks, Issue and pickups each have their own ----
const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
const issueBar = read('components/inventory/InventoryCheckListRows.tsx'), board = read('components/inventory/InventoryCheckTasksList.tsx'), sessions = read('components/inventory/InventoryCheckSessionsList.tsx'), tiles = read('components/navigation/mobileSectionIcons.ts')
assert.match(tiles, /'inventory:tasks': ListTodo,/); assert.match(tiles, /'inventory:sessions': ClipboardList,/, 'Count sessions keeps the clipboard')
assert.match(sessions, /<ListTodo className=/, 'the pickup marker is the Tasks icon'); assert.ok(!/<ClipboardList/.test(sessions), 'and no clipboard-list is left on Count sessions rows')
assert.ok(/<ClipboardPlus /.test(board) && /<ClipboardPlus /.test(issueBar), 'Issue is a clipboard with a plus on the board and in Issue mode')
// ---- the pick box is a 44 px target on a phone and 40 px from lg ----
assert.ok(/<label className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center max-sm:row-span-2 lg:h-10 lg:w-10">/.test(issueBar) && !/lg:h-9 lg:w-9">\s*<input type="checkbox"/.test(issueBar), 'the pick box label is h-11 w-11, lg:h-10 lg:w-10 (never 36 px)')
// ---- the board row starts its one-line layout at xl, where its columns fit ----
const layout = board.replace(/lg:(h|min-h|w)-1\d/g, '')
assert.ok(!/\blg:(w-|flex-nowrap|contents|order-|ml-0|shrink-0|block|text-xs)/.test(layout), 'no column or wrap rule of the board row starts at lg')
assert.ok(/roomy:contents/.test(board) && /shrink-0 roomy:w-28" data-task-issued/.test(board) && !/roomy:flex-nowrap/.test(board), 'the row is one line from xl when it fits and wraps when it does not')

// ---- the copy: same placeholders in both packs, nothing English in Khmer, the review's own wording ----
const en = pack('en'), km = pack('km')
const keys = Object.keys(en).filter(key => /^inventory_check_(tasks?(_|$)|draft_|error_(task|issue|tasks))/.test(key))
assert.ok(keys.length >= 30, `positive control: ${keys.length} task keys found`)
const holes = (text: string) => (text.match(/\{[a-z]+\}/g) ?? []).sort().join(',')
for (const key of keys) {
  assert.ok(typeof km[key] === 'string' && /[ក-៿]/.test(km[key]), `${key}: Khmer text`)
  assert.equal(holes(km[key]), holes(en[key]), `${key}: the same {placeholders} in both packs`)
  assert.ok(!/[A-Za-z]{4,}/.test(km[key].replace(/\{[a-z]+\}/g, '')), `${key}: no English word in the Khmer`)
}
assert.equal(en.inventory_check_task_release_discards, 'Your typed counts for this task will be discarded.')
assert.equal(km.inventory_check_task_release_discards, 'ការរាប់ដែលអ្នកបានវាយសម្រាប់កិច្ចការនេះ នឹងត្រូវបោះចោល។')
for (const key of ['inventory_check_task_too_many_count', 'inventory_check_task_too_many_at_least']) {
  assert.ok(en[key].includes('{total}') && en[key].includes('{limit}') && km[key].includes('{total}') && km[key].includes('{limit}'))
  assert.ok(km[key].includes('កិច្ចការមួយអាចមានផលិតផលបានច្រើនបំផុត {limit}'), `${key}: the pack's "at most" pattern (អាច … បានច្រើនបំផុត)`)
  assert.ok(!km[key].includes('មានបានច្រើនបំផុត'), `${key}: the ungrammatical "មានបានច្រើនបំផុត" is gone`)
}
assert.ok(en.inventory_check_draft_dropped.includes('counted again after you typed them') && !/elsewhere/.test(en.inventory_check_draft_dropped), 'en: "counted again", not "elsewhere"')
assert.ok(km.inventory_check_draft_dropped.includes('ត្រូវបានរាប់ម្ដងទៀត') && !km.inventory_check_draft_dropped.includes('កន្លែងផ្សេង'), 'km: "counted again", not "at another place"')
assert.equal(en.inventory_check_task_issued, 'Task issued · Products: {count}', 'the figure is a label, so one product never reads "1 products"')
assert.equal(km.inventory_check_task_issued, 'បានចាត់កិច្ចការ · ផលិតផល៖ {count}')
console.log('inventoryCheckTasksPresentation passed: one figure per row, one button and one tap per row, Issue ticks on a row tap, own icons, the row layout at xl, both packs in step')
