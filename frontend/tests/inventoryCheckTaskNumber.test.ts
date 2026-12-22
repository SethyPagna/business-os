// D1 (owner, 4 Dec 2026): a count task is known by a short running number, T-<n>. Run: node tests/inventoryCheckTaskNumber.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { taskNumberText, taskReview } from '../src/components/inventory/inventoryCheckTaskText.ts'

assert.equal(taskNumberText({ task_no: 7 }), 'T-7')
assert.equal(taskNumberText({ task_no: 1204 }), 'T-1204')
for (const bad of [undefined, null, 0, -1, 1.5, Number.NaN]) assert.equal(taskNumberText({ task_no: bad as number }), '', `no chip for ${String(bad)}`)
assert.equal(taskNumberText({}), '', 'an older Worker sends no number: nothing is drawn')

const list = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTasksList.tsx', import.meta.url), 'utf8')
assert.match(list, /data-task-no[^>]*>\{taskNumberText\(task\)\}/, 'the board row draws the number')
const sessions = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckSessionsList.tsx', import.meta.url), 'utf8')
assert.match(sessions, /item\.task \? <TaskNoChip task=\{item\.task\} \/>/, 'every Count sessions row that names a task draws its number (pickup and submission rows)')
const chip = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTaskNoChip.tsx', import.meta.url), 'utf8')
assert.match(chip, /data-task-no/)
const review = taskReview((key: string) => key, 'close', { title: 'Shelf A', issued_at: '2026-12-01T01:00:00Z', selection: null, total: 3, done: 3, status: 'open', picked_up_by: null, task_no: 12 }, 'Main')
assert.equal(review.message, 'T-12 · Shelf A', 'the review dialogs name the task by number and title')
assert.equal(taskReview((key: string) => key, 'pickup', { title: 'Shelf A', issued_at: '2026-12-01T01:00:00Z', selection: null, total: 3, done: 0, status: 'open', picked_up_by: null }, 'Main').message, 'Shelf A', 'an unnumbered task: title only')
console.log('PASS inventory check task number')
