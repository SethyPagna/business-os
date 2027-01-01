'use strict'
// A count typed as one total (owner A203): fewer than the books takes from the oldest received date on, as the till does; more goes on the oldest date
// that still has stock. Pure rule, src/lib/countSpread.ts. Run: node scripts/test-count-spread-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { transformSync } = require('esbuild')

const cache = new Map()
function load(file) {
  if (cache.has(file)) return cache.get(file).exports
  const module = { exports: {} }; cache.set(file, module)
  const source = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  new Function('require', 'module', 'exports', source)(id => id.startsWith('.') ? load(path.resolve(path.dirname(file), id.endsWith('.ts') ? id : `${id}.ts`)) : require(id), module, module.exports)
  return module.exports
}
const { spreadTotal, unitsForViewer } = load(path.join(__dirname, '../src/lib/countSpread.ts'))

const dates = (...quantities) => quantities.map((quantity, index) => ({ batchId: index + 1, quantity }))
const line = (batchId, from, to) => ({ batchId, from, to })
const shelf = dates(2, 6, 8)
const spread = (total, list = shelf, branch = 16) => spreadTotal(list, branch, total)

assert.deepEqual(spread(12), { lines: [line(1, 2, 0), line(2, 6, 4)], uncovered: 0 })
assert.deepEqual(spread(15), { lines: [line(1, 2, 1)], uncovered: 0 })
assert.deepEqual(spread(0), { lines: [line(1, 2, 0), line(2, 6, 0), line(3, 8, 0)], uncovered: 0 })
assert.deepEqual(spread(19), { lines: [line(1, 2, 5)], uncovered: 0 })
assert.deepEqual(spread(16), { lines: [], uncovered: 0 })
// One lost, then found: the books are as they were.
assert.deepEqual(spreadTotal(dates(1, 6, 8), 15, 16), { lines: [line(1, 1, 2)], uncovered: 0 })
// An emptied oldest date is not filled again; the next stocked one is.
assert.deepEqual(spreadTotal(dates(0, 6, 8), 14, 15), { lines: [line(2, 6, 7)], uncovered: 0 })
assert.deepEqual(spreadTotal(dates(0, 0), 0, 3), { lines: [], uncovered: 0 })
assert.deepEqual(spreadTotal([], 0, 3), { lines: [], uncovered: 0 })
assert.deepEqual(spreadTotal(dates(0.1, 0.2), 0.3, 0.1), { lines: [line(1, 0.1, 0), line(2, 0.2, 0.1)], uncovered: 0 })
assert.deepEqual(spreadTotal(dates(0.1, 0.2), 0.3, 0.1 + 0.2), { lines: [], uncovered: 0 })
assert.deepEqual(spreadTotal(dates(6), 16, 5), { lines: [line(1, 6, 0)], uncovered: 5 })
// The dates hold 16 and the branch 2: the dates go to the total, and the Set brings the branch with them. The total they hold already: the oldest names itself.
assert.deepEqual([0, 2, 12, 19].map((total) => spread(total, shelf, 2).lines.reduce((sum, entry) => sum + entry.to - entry.from, 16)), [0, 2, 12, 19])
assert.deepEqual(spread(16, shelf, 2), { lines: [line(1, 2, 2)], uncovered: 0 })
const unit = { product_id: 1, counted: 12, stock_now: 16, batch_id: 3, spread: [line(1, 2, 0)] }
assert.deepEqual(unitsForViewer([unit], true), [unit])
assert.deepEqual(unitsForViewer([unit], false), [{ product_id: 1, counted: 12, stock_now: 16, batch_id: 3 }], 'no received-date field: no figure per date')
assert.ok(unit.spread, 'the read itself is untouched')
console.log('PASS count spread: one total goes on the received dates')
