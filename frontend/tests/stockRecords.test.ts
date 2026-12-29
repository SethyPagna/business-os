// Stock records: the one list made of a product's stock movements and its own edits.
//
// Run: node tests/stockRecords.test.ts
import assert from 'node:assert/strict'
import { mergeStockRecords, recordTime } from '../src/utils/stockRecords.ts'
import type { RecordItem } from '../src/utils/entityRecords.ts'

const move = (id: number, created_at: string) => ({ id, created_at })
const edit = (id: string, at: string, kind = 'update'): RecordItem => ({ id, at, kind, changes: [] })
const ids = (list: ReturnType<typeof mergeStockRecords<{ id: number; created_at: string }>>) =>
  list.map((entry) => entry.kind === 'movement' ? `m${entry.row.id}` : entry.record.id)

// Stored stamps come in two shapes; both are UTC.
assert.equal(recordTime('2026-12-01 03:00:00'), recordTime('2026-12-01T03:00:00Z'))
assert.equal(recordTime('2026-12-01T03:00:00'), recordTime('2026-12-01T03:00:00Z'))

const movements = [move(3, '2026-12-20 03:00:00'), move(2, '2026-12-10T03:00:00Z'), move(1, '2026-12-01 03:00:00')]
const edits = [edit('new', '2026-12-25 01:00:00'), edit('mid', '2026-12-15 01:00:00'), edit('old', '2026-11-01 01:00:00')]

assert.deepEqual(ids(mergeStockRecords({ movements, complete: true, edits })), ['new', 'm3', 'mid', 'm2', 'm1', 'old'])
console.log('PASS one list, newest first')

assert.deepEqual(ids(mergeStockRecords({ movements: movements.slice(0, 2), complete: false, edits })), ['new', 'm3', 'mid', 'm2'],
  'an edit older than the oldest loaded movement waits for the next page')
assert.deepEqual(ids(mergeStockRecords({ movements: [], complete: false, edits })), [])
console.log('PASS nothing is shown out of order while pages are missing')

const stockAudit = [edit('s1', '2026-12-20 03:00:02', 'stock_add'), edit('s2', '2026-12-22 03:00:00', 'stock_set'), edit('u', '2026-12-20 03:00:01')]
const merged = ids(mergeStockRecords({ movements, complete: true, edits: stockAudit }))
assert.ok(!merged.includes('s1'), 'the audit entry of a listed movement is not shown twice')
assert.ok(merged.includes('s2'), 'a stock entry with no listed movement stays')
assert.ok(merged.includes('u'), 'an ordinary edit at the same moment stays')
assert.deepEqual(ids(mergeStockRecords({ movements: null, complete: true, edits: stockAudit })), ['s2', 's1', 'u'],
  'without the movement right the audit entries are the only record, so all stay')
console.log('PASS a movement is described once')
