// A page left open over midnight moves its untouched "today" to the new day, and leaves a picked range alone.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { followToday } from '../src/components/pos/businessDayWatch.ts'

type Range = { startDate: string; endDate: string; startTime: string; endTime: string }
const day = (date: string): Range => ({ startDate: date, endDate: date, startTime: '', endTime: '' })
let now = Date.parse('2026-12-27T16:00:00Z') // 23:00 in Cambodia
const today = () => day(new Date(now + 7 * 3_600_000).toISOString().slice(0, 10))
const listeners: Record<string, () => void> = {}
const target = { addEventListener: (type: string, listener: () => void) => { listeners[type] = listener }, removeEventListener: () => {} }
const run = async (start: Range, chosen = false) => {
  now = Date.parse('2026-12-27T16:00:00Z')
  let range = start
  const stop = followToday<Range>((update) => { range = update(range) }, today, { now: () => now, win: target, doc: target, setTimer: () => 0, clearTimer: () => {} }, () => chosen)
  now += 2 * 3_600_000
  listeners.focus()
  await Promise.resolve()
  stop()
  return range
}
assert.deepEqual(await run(today()), day('2026-12-28'))
// A picked range stays, today's date typed on purpose too.
assert.deepEqual(await run(day('2026-12-01'), true), day('2026-12-01'))
assert.deepEqual(await run(day('2026-12-27'), true), day('2026-12-27'))
assert.match(readFileSync(new URL('../src/components/shared/useTodayRange.ts', import.meta.url), 'utf8'), /return \[range, choose\]/)
// Every page that opens on today uses the hook.
for (const page of ['branches/Branches', 'branches/BranchesHubPage', 'fees/FeesPage', 'inventory/Inventory', 'returns/Returns', 'sales/ReportsHub', 'sales/Sales']) {
  assert.match(readFileSync(new URL(`../src/components/${page}.tsx`, import.meta.url), 'utf8'), /useTodayRange\(/, page)
}
console.log('PASS an untouched today moves to the new day')
