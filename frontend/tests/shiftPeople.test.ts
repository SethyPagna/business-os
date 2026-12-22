// A122 (owner, 9 Dec 2026): Shift history opens on a list of the people who have shifts, then that person's shifts, then the shift.
//
// Pins the pure parts the screen is built from, through the REAL modules:
//   - when the people level is shown and when it is skipped (a launcher limited to one account, a viewer who may see only their own
//     shifts, a search with text, a person already chosen);
//   - the status pill key and colours, the "1 shift" / "{count} shifts" key and the staff-label fallback for a nameless account;
//   - the transport asks GET /api/shifts/people with the branch and no paging, and a refresh bypasses the cache;
//   - the new strings exist in BOTH language packs, and the Khmer text is not the English text.
//
// Run: node tests/shiftPeople.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { personCountKey, personName, personStatusClass, personStatusKey, showsPeopleLevel } from '../src/components/shifts/shiftPeopleModel.ts'

const PERSON = { user_id: 7, user_name: 'Cashier A', status: 'open', shift_count: 3, last: { id: 5, business_date: '2026-12-09', opened_at: '2026-12-09T01:00:00.000Z', closed_at: null, cancelled_at: null, branch_id: 1, branch_name: 'Branch One', branch_active: true } } as const
const base = { userId: null, scope: 'all', query: '', person: null } as const

test('the people level opens first, and is skipped only where it adds nothing', () => {
  assert.equal(showsPeopleLevel({ ...base }), true, 'a normal opening shows the people')
  assert.equal(showsPeopleLevel({ ...base, scope: null }), true, 'before the read answers, the people level (not the flat list) is what waits')
  assert.equal(showsPeopleLevel({ ...base, userId: 12 }), false, 'a launcher given a user opens straight on that person\'s shifts')
  assert.equal(showsPeopleLevel({ ...base, userId: '12' }), false, 'also when the id is a string')
  assert.equal(showsPeopleLevel({ ...base, userId: '' }), true, 'a blank id is no user')
  assert.equal(showsPeopleLevel({ ...base, scope: 'own' }), false, 'a viewer who may see only their own shifts opens on the list')
  assert.equal(showsPeopleLevel({ ...base, query: 'nimbus' }), false, 'a search shows the flat results across every person')
  assert.equal(showsPeopleLevel({ ...base, query: '   ' }), true, 'a blank search is no search')
  assert.equal(showsPeopleLevel({ ...base, person: PERSON }), false, 'with a person chosen the list is that person\'s shifts')
})

test('status, count and name text come from keys, never from literals', () => {
  assert.equal(personStatusKey('open'), 'shift_status_open')
  assert.equal(personStatusKey('left_open'), 'shift_people_left_open')
  assert.equal(personStatusKey('closed'), 'shift_status_closed')
  assert.match(personStatusClass('left_open'), /amber/, 'Left open is amber, as the left-open rows')
  assert.match(personStatusClass('open'), /green/)
  assert.doesNotMatch(personStatusClass('closed'), /green|amber/)
  for (const status of ['open', 'left_open', 'closed'] as const) assert.match(personStatusClass(status), /dark:/, `${status} has a dark-mode class`)
  assert.equal(personCountKey(1), 'shift_people_count_one')
  assert.equal(personCountKey(2), 'shift_people_count')
  assert.equal(personCountKey(0), 'shift_people_count')
  assert.equal(personName({ user_name: ' Cashier A ' }, 'Staff'), 'Cashier A')
  assert.equal(personName({ user_name: null }, 'Staff'), 'Staff', 'a nameless account shows the staff label, never a blank')
  assert.equal(personName({ user_name: '   ' }, 'Staff'), 'Staff')
})

const storage = () => { const values = new Map<string, string>(); return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, String(v)), removeItem: (k: string) => values.delete(k), clear: () => values.clear() } }

test('the transport reads /api/shifts/people with the branch only, and a refresh asks the Worker again', async () => {
  const previousWindow = globalThis.window, previousFetch = globalThis.fetch
  globalThis.window = Object.assign(new EventTarget(), { localStorage: storage(), sessionStorage: storage() }) as any
  const http = await import('../src/api/http.ts')
  const transport = await import('../src/api/shiftTransport.ts')
  const previousUrl = http.getSyncServerUrl()
  http.setSyncServerUrl('https://shift-people.test'); http.cacheClearAll(); http.__resetApiHealthForTests()
  const urls: URL[] = []
  globalThis.fetch = async (input) => {
    urls.push(new URL(String(input)))
    return new Response(JSON.stringify({ people: [PERSON], scope: 'all', has_more: false }), { headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const result = await transport.listShiftPeople({ branchId: 2 })
    assert.equal(urls.at(-1)!.pathname, '/api/shifts/people')
    assert.equal(urls.at(-1)!.searchParams.get('branch_id'), '2')
    assert.equal([...urls.at(-1)!.searchParams.keys()].join(','), 'branch_id', 'no paging, no search, no user filter on the people level')
    assert.equal(result.people[0].user_name, 'Cashier A')
    await transport.listShiftPeople({ branchId: null })
    assert.equal(urls.at(-1)!.search, '', 'no branch means no query at all')
    const before = urls.length
    await transport.listShiftPeople({ branchId: null })
    assert.equal(urls.length, before, 'a repeated plain read may come from the cache')
    await transport.listShiftPeople({ branchId: null }, { fresh: true })
    assert.equal(urls.length, before + 1, 'a fresh read (opening, Refresh, coming back) always asks the Worker')
  } finally {
    http.cacheClearAll(); http.setSyncServerUrl(previousUrl); globalThis.window = previousWindow; globalThis.fetch = previousFetch
  }
})

test('both language packs carry the new strings, and Khmer is its own text', () => {
  const read = (file: string) => JSON.parse(fs.readFileSync(new URL(`../src/lang/${file}.json`, import.meta.url), 'utf8')) as Record<string, string>
  const en = read('en'), km = read('km')
  for (const key of ['shift_people_left_open', 'shift_people_last', 'shift_people_count', 'shift_people_count_one', 'shift_people_more', 'shift_person_search_placeholder']) {
    assert.ok(en[key], `en has ${key}`)
    assert.ok(km[key], `km has ${key}`)
    assert.notEqual(km[key], en[key], `${key} is translated, not copied`)
  }
  assert.ok(en.shift_people_count.includes('{count}') && km.shift_people_count.includes('{count}'))
  assert.ok(en.shift_people_more.includes('{count}') && km.shift_people_more.includes('{count}'))
  assert.ok(!en.shift_people_count_one.includes('{count}'), 'the single form is a whole phrase')
})

test('the modal wires the people level: first screen, person filter, fresh reads and a Back', () => {
  const modal = fs.readFileSync(new URL('../src/components/shifts/ShiftHistoryModal.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(modal, /showsPeopleLevel\(\{ userId, scope: people\?\.scope \?\? null, query, person \}\)/, 'the level follows the one shared rule')
  assert.match(modal, /listShifts\(\{ branchId: activeBranchId, userId: listUserId,/, 'a chosen person limits the list read')
  assert.match(modal, /const listUserId = userId \?\? person\?\.user_id \?\? null/, 'a launcher user wins over a chosen person')
  assert.match(modal, /if \(!open \|\| peopleLevel\) return/, 'the flat list is not read while the people level is shown')
  assert.match(modal, /listShiftPeople\(\{ branchId: activeBranchId \}, \{ fresh \}\)/)
  assert.match(modal, /SHIFT_STATE_CHANGED_EVENT, refresh\)[\s\S]{0,200}peopleRequest\.current \+= 1/, 'a shift action reads the people again')
  assert.match(modal, /person && userId == null \? \(\s*<button[^>]*onClick=\{\(\) => setPerson\(null\)\}/, 'Back to the people sits in the sticky search row')
  assert.match(modal, /person \? <span className="whitespace-normal">\{personName\(person, t\('shift_staff'\)\)\}/, 'the title of level 2 is the account name')
  assert.ok(modal.split('\n').length < 900, 'the modal stays the coordinator: the people level lives in its own files')
})
