// A filter with several choices: what the page sends is what the Worker reads (owner, 26 Dec 2026: several picks, All stands alone).
//
// Run: node tests/filterPicks.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
import { picksParam, togglePick } from '../src/utils/filterPicks.ts'
import { anyOfSql, FILTER_PICKS_MAX, filterNames, filterWords } from '../../cloudflare/src/lib/filterPicks.ts'

test('a choice is ticked and unticked, and the last one unticked leaves All', () => {
  assert.deepEqual(togglePick([], 'tax'), ['tax'])
  assert.deepEqual(togglePick(['tax'], 'delivery'), ['tax', 'delivery'])
  assert.deepEqual(togglePick(['tax', 'delivery'], 'tax'), ['delivery'])
  assert.deepEqual(togglePick(['delivery'], 'delivery'), [])
})

test('All sends nothing, one choice sends itself, so an older Worker still understands it', () => {
  assert.equal(picksParam([]), undefined)
  assert.equal(picksParam(['Smith, John']), 'Smith, John')
  assert.equal(picksParam(['1', '3']), '["1","3"]')
})

test('the Worker reads back exactly the picked names, a comma or a bracket included', () => {
  for (const picks of [['Dara'], ['Smith, John'], ['[Old] Sok'], ['Smith, John', 'Dara'], ['["x"]', 'all']]) {
    assert.deepEqual(filterNames(picksParam(picks)), picks)
  }
  assert.deepEqual(filterNames('Smith, John'), ['Smith, John'], 'an older page sends one plain name')
  for (const raw of [undefined, null, '', '  ', 'all']) assert.deepEqual(filterNames(raw), [])
})

test('ids and fixed words are read from one value, a comma list or a JSON array', () => {
  assert.deepEqual(filterWords('3'), ['3'])
  assert.deepEqual(filterWords('1, 3,1'), ['1', '3'])
  assert.deepEqual(filterWords(picksParam(['1', '3'])), ['1', '3'])
  for (const raw of [undefined, '', 'all', 'all,', '[]']) assert.deepEqual(filterWords(raw), [])
  assert.deepEqual(filterWords('[broken'), ['[broken'], 'a value that is not JSON stays text and matches nothing')
})

test('too many choices is refused, never cut', () => {
  const many = Array.from({ length: FILTER_PICKS_MAX + 1 }, (_, index) => String(index + 1))
  assert.throws(() => filterWords(many.join(',')), RangeError)
  assert.throws(() => filterNames(JSON.stringify(many)), RangeError)
  assert.equal(filterWords(many.slice(1).join(',')).length, FILTER_PICKS_MAX)
})

test('one choice keeps the plain equality, several become IN with one bound value each', () => {
  const one: Record<string, unknown> = {}
  assert.equal(anyOfSql('f.fee_type', 'feeType', ['tax'], one), 'f.fee_type = @feeType')
  assert.deepEqual(one, { feeType: 'tax' })
  const several: Record<string, unknown> = {}
  assert.equal(anyOfSql('+f.branch_id', 'branchId', [1, 3], several), '+f.branch_id IN (@branchId0, @branchId1)')
  assert.deepEqual(several, { branchId0: 1, branchId1: 3 })
})
