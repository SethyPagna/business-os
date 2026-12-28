// A filter with several choices: what the page sends is what the Worker reads (owner, 26 Dec 2026: several picks, All stands alone).
//
// Run: node tests/filterPicks.test.ts
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { picksParam, togglePick } from '../src/utils/filterPicks.ts'
import { anyCaseSql, anyOfSql, FILTER_PICKS_MAX, filterIds, filterNames, filterWords } from '../../cloudflare/src/lib/filterPicks.ts'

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
  for (const picks of [['Dara'], ['Smith, John'], ['[Old] Sok'], ['Smith, John', 'Dara'], ['["x"]', 'all'], ['all'], ['Dara '], [' [2026]'], ['[2026]'], ['សុខា', 'O"Neil']]) {
    assert.deepEqual(filterNames(picksParam(picks)), picks)
  }
  assert.deepEqual(filterNames('Smith, John'), ['Smith, John'], 'an older page sends one plain name')
  assert.deepEqual(filterNames('[2026]'), ['[2026]'], 'a plain name that looks like a list stays a name')
  for (const raw of [undefined, null, '', '  ', 'all']) assert.deepEqual(filterNames(raw), [])
})

test('ids and fixed words are read from one value, a comma list or a JSON array', () => {
  assert.deepEqual(filterWords('3'), ['3'])
  assert.deepEqual(filterWords('1, 3,1'), ['1', '3'])
  assert.deepEqual(filterWords(picksParam(['1', '3'])), ['1', '3'])
  for (const raw of [undefined, '', 'all', 'all,']) assert.deepEqual(filterWords(raw), [])
  // An empty list was sent: it finds nothing. It must not read as "no filter".
  for (const raw of ['[]', '[""]', ',']) assert.deepEqual([filterWords(raw), filterIds(raw)], [[''], []], raw)
  assert.deepEqual(filterNames('[]'), [''])
  assert.deepEqual(filterWords('[broken'), ['[broken'], 'a value that is not JSON stays text and matches nothing')
  assert.deepEqual(filterWords('[1,3]'), ['1', '3'])
})

test('a blank choice is never All: it finds nothing', () => {
  assert.equal(picksParam(['']), '[""]')
  for (const raw of [picksParam(['']), '[null]', ',', '[" "]']) {
    assert.deepEqual(filterWords(raw), [''], String(raw))
    assert.deepEqual(filterIds(raw), [], String(raw))
  }
  assert.deepEqual(filterNames(picksParam([''])), [''])
  assert.deepEqual(filterNames(picksParam(['', 'Dara'])), ['Dara'], 'a blank beside a real choice adds nothing')
})

test('too many choices is refused, never cut', () => {
  const many = Array.from({ length: FILTER_PICKS_MAX + 1 }, (_, index) => String(index + 1))
  assert.throws(() => filterWords(many.join(',')), RangeError)
  assert.throws(() => filterNames(JSON.stringify(many)), RangeError)
  assert.equal(filterWords(many.slice(1).join(',')).length, FILTER_PICKS_MAX)
})

test('ids: nothing sent is no filter, something unreadable is no row', () => {
  for (const raw of [undefined, '', 'all']) assert.equal(filterIds(raw), null)
  assert.deepEqual(filterIds('1,3'), [1, 3])
  assert.deepEqual(filterIds('["2","x"]'), [2])
  for (const raw of ['abc', '1.5', '0x1', '-1', '99999999999999999999', '["x"]']) assert.deepEqual(filterIds(raw), [], raw)
})

test('run in SQLite: one pick, several picks, text and numbers, with and without the unary plus; none and unknown match no row', () => {
  const db = new DatabaseSync(':memory:')
  db.exec("CREATE TABLE f (id INTEGER PRIMARY KEY, branch_id INTEGER, name TEXT, gender TEXT); INSERT INTO f VALUES (1, 1, 'Smith, John', 'Male'), (2, 2, 'សុខា', ''), (3, 3, '12', NULL), (4, NULL, '[Old]', 'female')")
  const ids = (where: string, params: Record<string, unknown>) => {
    const bound = Object.fromEntries(Object.entries(params).map(([key, value]) => [`@${key}`, value as string | number]))
    return db.prepare(`SELECT id FROM f WHERE ${where} ORDER BY id`).all(bound).map((row) => Number(row.id))
  }
  const run = (column: string, picks: Array<string | number>) => { const params = {}; return ids(anyOfSql(column, 'pick', picks, params), params) }
  assert.deepEqual(run('branch_id', [1]), [1])
  assert.deepEqual(run('branch_id', [1, 3]), [1, 3])
  assert.deepEqual(run('branch_id', ['1', '3']), [1, 3])
  assert.deepEqual(run('+branch_id', [1, 3]), [1, 3])
  assert.deepEqual(run('name', ['Smith, John', 'សុខា', '[Old]']), [1, 2, 4])
  assert.deepEqual(run('name', ['12', 'x']), [3], 'a name made of digits stays text')
  assert.deepEqual(run('branch_id', []), [])

  const many = {}
  anyOfSql('branch_id', 'pick', Array.from({ length: FILTER_PICKS_MAX }, (_, index) => index), many)
  assert.equal(Object.keys(many).length, 1, 'one bound value for any number of picks')

  const gender = { male: "lower(gender) = 'male'", female: "lower(gender) = 'female'", unspecified: "trim(COALESCE(gender, '')) = ''" }
  assert.deepEqual(ids(anyCaseSql(['male', 'unspecified'], gender), {}), [1, 2, 3])
  assert.deepEqual(ids(anyCaseSql(['male', 'toString'], gender), {}), [1])
  assert.deepEqual(ids(anyCaseSql(['nonsense'], gender), {}), [])
  assert.deepEqual(ids(`${anyCaseSql(['male', 'female'], gender)} AND id > 1`, {}), [4], 'the choices stay together beside other conditions')
  db.close()
})
