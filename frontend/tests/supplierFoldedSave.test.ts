// A supplier save that the Worker folds into, or resolves to, a same-name supplier says so and offers no Undo or Redo that
// would act on the other record (a merge has no undo; "undo add" would delete the supplier that was already there).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path: string): string => readFileSync(resolve(frontendRoot, path), 'utf8')

const { supplierFoldNotice } = await import('../src/components/contacts/supplierFoldNotice.ts')

const tr = (key: string, fallback: string): string => ({ contact_merged_with: 'M:{name}', contact_existing_unchanged: 'E:{name}' } as Record<string, string>)[key] || fallback

assert.equal(supplierFoldNotice({ id: 1, name: 'A' }, tr), null, 'an ordinary save is not a fold')
assert.equal(supplierFoldNotice(null, tr), null)
assert.equal(supplierFoldNotice({ merged: { keptId: 1, mergedId: 2, operationId: 'x', name: 'Lotus Co' } }, tr), 'M:Lotus Co')
assert.equal(supplierFoldNotice({ existing: { keptId: 1, name: 'Lotus Co', changed: true } }, tr), 'M:Lotus Co')
assert.equal(supplierFoldNotice({ existing: { keptId: 1, name: 'A $& Co', changed: false } }, tr), 'E:A $& Co')

const tab = read('src/components/contacts/SuppliersTab.tsx')
const save = tab.slice(tab.indexOf('const handleSave'), tab.indexOf('const handleUseExisting'))
assert.match(save, /const folded = supplierFoldNotice\(result, tr\)/)
assert.match(save, /if \(folded\) \{[^}]*\} else if \(useUpdate && existingSnapshot\)/, 'a folded save records no history entry')
assert.match(save, /if \(useUpdate && !folded && result/, 'a folded edit reloads the list, so the merged row leaves it')
assert.match(save, /notify\(folded/, 'the fold is what the page says')
// Replays that resolve to a supplier already there must not remember its id as their own.
assert.equal((tab.match(/isUndoRestore: true/g) || []).length >= 3, true, 'redo add, undo delete and undo bulk delete are replays')
assert.match(tab, /restoredSupplierId = supplierFoldNotice\(restoreResult, tr\) \? -1 : extractHistoryResultId\(restoreResult\)/)
assert.match(tab, /if \(targetId <= 0\) return/)
assert.match(tab, /supplierFoldNotice\(result, tr\) \? 0 : Number\(result\?\.id/)

for (const pack of ['en', 'km']) {
  const lang = JSON.parse(read(`src/lang/${pack}.json`)) as Record<string, string>
  for (const key of ['contact_merged_with', 'contact_existing_unchanged']) assert.ok(lang[key]?.includes('{name}'), `${pack} ${key}`)
}

console.log('supplierFoldedSave.test.ts: ok')
