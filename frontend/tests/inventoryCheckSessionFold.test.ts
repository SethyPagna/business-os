// D3 (owner, 4 Dec 2026): in Count sessions one task is one row: its pickup row and every submission row fold together.
// Run: node tests/inventoryCheckSessionFold.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { InventoryCheckSession } from '../src/api/inventoryChecksTransport.ts'
import { foldSessionsByTask } from '../src/components/inventory/inventoryCheckSessionFold.ts'

const task = (id: string, no: number, extra: object = {}) => ({ id, task_no: no, title: `Task ${no}`, ...extra })
const row = (id: string, membership: string | null, taskInfo: ReturnType<typeof task> | null, started = '2026-12-02T01:00:00Z') => ({ id, title: id, status: 'closed', started_at: started, scope: membership ? { membership, ...(taskInfo ? { task: taskInfo.id } : {}) } : {}, ...(taskInfo ? { task: taskInfo } : {}) }) as unknown as InventoryCheckSession

const items = [
  row('s-a2', 'submission', task('A', 4), '2026-12-04T01:00:00Z'),
  row('plain', null, null, '2026-12-03T01:00:00Z'),
  row('p-a', 'pickup', task('A', 4, { status: 'open', total: 5, done: 3 }), '2026-12-02T01:00:00Z'),
  row('s-b', 'submission', task('B', 5), '2026-12-02T00:00:00Z'),
  row('s-a1', 'submission', task('A', 4), '2026-12-01T01:00:00Z'),
]
const entries = foldSessionsByTask(items)
assert.deepEqual(entries.map(entry => entry.kind === 'task' ? `task:${entry.taskId}` : entry.item.id), ['task:A', 'plain', 'task:B'], 'one row per task, placed where its newest row sits; a count with no task stays alone')
const a = entries[0]
assert.ok(a.kind === 'task'); assert.equal(a.pickup?.id, 'p-a'); assert.deepEqual(a.submissions.map(item => item.id), ['s-a2', 's-a1']); assert.equal(a.latest.id, 's-a2')
assert.equal(a.task.total, 5, 'the pickup row brings the task\'s board figures')
const b = entries[2]; assert.ok(b.kind === 'task'); assert.equal(b.pickup, null, 'a task whose pickup is not on this page still folds its submissions')
assert.equal(foldSessionsByTask([]).length, 0)
assert.equal(foldSessionsByTask([row('only', 'submission', task('Z', 9))]).length, 1, 'a task with one row is still one task row')

const list = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckSessionsList.tsx', import.meta.url), 'utf8')
assert.match(list, /foldSessionsByTask\(items\)\.map/, 'the list draws the folded entries, not every row')
assert.match(list, /data-inventory-check-task-group/)
const page = fs.readFileSync(new URL('../src/components/inventory/InventoryChecksPage.tsx', import.meta.url), 'utf8')
assert.match(page, /onOpenTask=\{entry => \{ setSection\('tasks'\)/, 'a task row opens the task')
console.log('PASS inventory check session fold')
