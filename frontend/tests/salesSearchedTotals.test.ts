// A search on the Sales page looks through every sale once, for the list. Its totals are read for the sales that were found (6.0.5048).
import assert from 'node:assert/strict'
import { requireSalesStatsResult } from '../src/api/salesStatsContract.ts'
import { NO_SALES_FOUND, searchedTotals, type Found } from '../src/components/sales/searchedTotals.ts'

const rows = (...ids: number[]) => ids.map((id) => ({ id }))
const search = { filter: 'serum', isSearch: true, page: 1, pageSize: 20, rows: null as ReturnType<typeof rows> | null, failed: false }
const step = (kept: Found | null, change: Partial<typeof search>) => searchedTotals(kept, { ...search, ...change })

assert.deepEqual(step(null, { isSearch: false }), { found: null, ids: null, wait: false }, 'without a text nothing changes and nothing waits')
const asked = step(null, {})
assert.deepEqual([asked.ids, asked.wait], [null, true], 'the totals wait for the list')
const few = step(asked.found, { rows: rows(9, 4, 7) })
assert.deepEqual([few.ids, few.wait], ['4,7,9', false], 'the sales that were found, whatever their order on the page')
assert.deepEqual(step(few.found, { rows: rows(7, 9, 4) }).ids, '4,7,9', 'another order asks for the same')
assert.deepEqual([step(few.found, { rows: null }).ids, step(few.found, { rows: null }).wait], ['4,7,9', false], 'while the page is read again the figures stay')
assert.deepEqual(step(few.found, { rows: rows(9, 4, 7, 12) }).ids, '4,7,9,12', 'a sale made meanwhile is counted')
assert.deepEqual(step(null, { rows: [] }).ids, '', 'found nothing')
assert.deepEqual(requireSalesStatsResult(NO_SALES_FOUND), NO_SALES_FOUND)

const full = step(null, { rows: rows(...Array.from({ length: 20 }, (_, at) => at + 1)) })
assert.deepEqual([full.ids, full.wait], [null, false], 'a full page may have more behind it: by the text, as before')
for (const change of [{ page: 2 }, { page: 2, rows: rows(21, 22) }, { rows: null }]) assert.deepEqual([step(full.found, change).ids, step(full.found, change).wait], [null, false], 'turning pages does not read the totals again')
assert.deepEqual([step(null, { page: 2, rows: rows(21, 22) }).ids, step(null, { page: 2, rows: rows(21, 22) }).wait], [null, false], 'a later page alone does not say what stands before it')
assert.equal(step(few.found, { filter: 'cream', page: 3 }).wait, true, 'a new text on a later page: the page goes back to the first one, and the totals wait for it')
assert.equal(step(null, { pageSize: 100, rows: rows(...Array.from({ length: 51 }, (_, at) => at + 1)) }).ids, null, 'never more numbers than a question can hold')

assert.deepEqual([step(few.found, { page: 2, pageSize: 2, rows: rows(9) }).ids, step(few.found, { page: 2, pageSize: 2, rows: rows(9) }).wait], [null, false], 'smaller pages: the first page no longer holds them all')

const other = step(few.found, { filter: 'cream' })
assert.deepEqual([other.ids, other.wait], [null, true], 'another text or filter starts again')
assert.deepEqual([step(null, { failed: true }).ids, step(null, { failed: true }).wait], [null, false], 'the list could not be read: the totals go their own way, as before')
console.log('PASS the totals of a search are read for the sales it found')
