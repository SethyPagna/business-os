import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fitRailItems, RAIL_FOLD_QUERY } from '../src/components/shared/kit/railFold.ts'
import { neutralPrimitiveChunk } from '../build/chunkBoundaries.ts'

// What a narrow row keeps (owner, 23 Dec 2026: rows go out of bounds on small screens).
const widths = [60, 80, 90, 70, 60]

assert.deepEqual(fitRailItems(widths, 4, 376, -1, 40), [true, true, true, true, true], 'a row that fits folds nothing and needs no "..."')
assert.deepEqual(fitRailItems(widths, 4, 375, -1, 40), [true, true, true, true, false], 'one pixel short: "..." takes its own room first')
assert.deepEqual(fitRailItems(widths, 4, 355, -1, 40), [true, true, true, false, false], 'the chips and the "..." button both have to fit')
assert.deepEqual(fitRailItems(widths, 4, 240, 4, 40), [true, false, false, false, true], 'the open choice stays in the row, in its own place')
assert.deepEqual(fitRailItems(widths, 4, 50, 1, 40), [false, true, false, false, false], 'with no room the open choice is still shown')
assert.deepEqual(fitRailItems([], 4, 0, -1, 40), [], 'an empty row')

// A desktop row is left as it was; only narrower screens fold.
assert.equal(RAIL_FOLD_QUERY, '(max-width: 1023.98px)')

// The rows are staff screens: every module of them sits outside the chunk the customer website downloads.
for (const file of ['kit/ChipRail.tsx', 'kit/chipRailMath.ts', 'kit/railFold.ts', 'kit/RailMore.tsx', 'DateTimeRangePicker.tsx', 'StatsRangeRow.tsx', 'StatsStrip.tsx', 'ExportRangeDialog.tsx', 'HubSectionNav.tsx', 'SectionSwitcher.tsx']) {
  assert.equal(neutralPrimitiveChunk(`/x/src/components/shared/${file}`), 'staff-rows', file)
}
assert.equal(neutralPrimitiveChunk('/x/src/components/receipt/ActionListMenu.tsx'), 'staff-rows')

// The list presses the real button, so a folded choice keeps its handler, permission and disabled state.
const more = fs.readFileSync(new URL('../src/components/shared/kit/RailMore.tsx', import.meta.url), 'utf8')
assert.match(more, /disabled: item\.disabled, onSelect: \(\) => item\.element\.click\(\)/)

console.log('railFold tests passed')
