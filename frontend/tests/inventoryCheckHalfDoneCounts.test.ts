// D7 (owner, 4 Dec 2026): half-done counts. Run: node tests/inventoryCheckHalfDoneCounts.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { keepsMovedMark, markStockMoved, movedAwaitingConfirmation, type CountDraftEntry } from '../src/components/inventory/inventoryCheckCountDrafts.ts'

function entry(over: Partial<CountDraftEntry> = {}): CountDraftEntry {
  return { selected: true, count: '5', checked: false, note: '', name: 'Soap', seen: 7, ...over }
}

{ // the refusal keeps every typed figure; only checked marks go; the named products are flagged
  const before = { '1': entry({ count: '5' }), '2': entry({ count: '9', checked: true }), '3': entry({ count: '4', checked: true }) }
  const after = markStockMoved(before, new Set([1, 3]))
  assert.equal(after['1'].count, '5', 'the typed figure stays'); assert.equal(after['1'].stockMoved, true)
  assert.equal(after['3'].count, '4', 'a named checked row keeps its figure'); assert.equal(after['3'].checked, false); assert.equal(after['3'].stockMoved, true)
  assert.equal(after['2'].checked, false, 'a checked mark of an unnamed row goes'); assert.equal(after['2'].stockMoved, undefined, 'and it is not flagged')
  assert.deepEqual(movedAwaitingConfirmation(after), ['1', '3'])
}
assert.deepEqual(movedAwaitingConfirmation({ '1': entry({ stockMoved: true, selected: false }) }), [], 'an unselected row blocks nothing')
assert.equal(keepsMovedMark({ note: 'x' }), true, 'a note keeps the mark')
for (const change of [{ count: '6' }, { stockMoved: undefined }, { count: '', checked: false, selected: false, note: '' }, { note: 'x', count: '1' }]) assert.equal(keepsMovedMark(change), false, `${JSON.stringify(change)} answers the new stock`)

const dir = new URL('../src/', import.meta.url)
const page = fs.readFileSync(new URL('components/inventory/InventoryChecksPage.tsx', dir), 'utf8')
assert.match(page, /function leaveTask\(\) \{[^}]*writeWorkDraft\(draftAuthority\.draftKey, data\); notify\(tr\('inventory_check_counts_saved_device'/, 'Back writes the device copy and says so')
assert.match(page, /label=\{t\('back'\)\} touch disabled=\{controlsLocked \|\| tasks\.busy\} onClick=\{leaveTask\}/, 'the task bar Back is the one that saves')
assert.match(page, /setDrafts\(previous => markStockMoved\(previous, named\)\)/, 'the stock_changed refusal no longer blanks counts')
assert.doesNotMatch(page, /entry\.checked \|\| named\.has/, 'the old blanking line is gone')
const { deviceCountsText } = await import('../src/components/inventory/inventoryCheckTaskText.ts')
assert.equal(deviceCountsText(() => undefined, 3), '3 counts on this device')
assert.match(page, /<InventoryCheckTasksList board=\{tasks\.board\} t=\{t\} deviceCounts=\{draftCountOfTask\}/, 'the board row is told how many counts wait on this device')
const app = fs.readFileSync(new URL('AppContext.tsx', dir), 'utf8')
const block = app.slice(app.indexOf('prepareConfirmedSignoutUi(signout.token'), app.indexOf('clearPersistedAuthState()', app.indexOf('prepareConfirmedSignoutUi(signout.token')))
assert.match(block, /preserveUnresolvedCheckouts: true,\s*\}\)/, 'a confirmed sign-out clears the count drafts, so the next cashier finds none')
assert.doesNotMatch(block, /preserveUiDrafts/, 'a confirmed sign-out never keeps drafts')
console.log('PASS inventory check half-done counts')
