// D1 (owner, 4 Dec 2026): a count task is known by a short running number, T-<n>. Run: node tests/inventoryCheckTaskNumber.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { taskNumberText } from '../src/components/inventory/inventoryCheckTaskText.ts'

assert.equal(taskNumberText({ task_no: 7 }), 'T-7')
assert.equal(taskNumberText({ task_no: 1204 }), 'T-1204')
for (const bad of [undefined, null, 0, -1, 1.5, Number.NaN]) assert.equal(taskNumberText({ task_no: bad as number }), '', `no chip for ${String(bad)}`)
assert.equal(taskNumberText({}), '', 'an older Worker sends no number: nothing is drawn')

const list = fs.readFileSync(new URL('../src/components/inventory/InventoryCheckTasksList.tsx', import.meta.url), 'utf8')
assert.match(list, /data-task-no[^>]*>\{taskNumberText\(task\)\}/, 'the board row draws the number')
console.log('PASS inventory check task number')
