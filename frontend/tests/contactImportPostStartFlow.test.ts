import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decideContactImportPostStartAction } from '../src/components/contacts/contactImportPostStartFlow.ts'
import {
  CONTACT_REVIEW_PAGE_SIZE,
  contactConflictWarningKinds,
  contactReviewPageCount,
  restoreContactRowDecision,
} from '../src/components/contacts/contactImportReviewModel.ts'

let failed = 0
async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

await runTest('no job snapshot yet keeps polling', () => {
  assert.deepEqual(decideContactImportPostStartAction(null), { kind: 'keep_polling' })
  assert.deepEqual(decideContactImportPostStartAction(undefined), { kind: 'keep_polling' })
})

await runTest('pending/queued/analyzing all keep polling', () => {
  for (const status of ['pending', 'queued', 'analyzing']) {
    assert.deepEqual(decideContactImportPostStartAction({ status }), { kind: 'keep_polling' }, status)
  }
})

await runTest('status is case/whitespace-normalized, same as normalizeJobStatus', () => {
  assert.deepEqual(decideContactImportPostStartAction({ status: '  Analyzing ' }), { kind: 'keep_polling' })
})

await runTest('failed and cancelled are terminal -- stop polling, do not open the conflicts modal', () => {
  assert.deepEqual(decideContactImportPostStartAction({ status: 'failed' }), { kind: 'terminal' })
  assert.deepEqual(decideContactImportPostStartAction({ status: 'cancelled' }), { kind: 'terminal' })
})

await runTest('awaiting_review with warned rows shows the conflicts step', () => {
  assert.deepEqual(
    decideContactImportPostStartAction({ status: 'awaiting_review', summary: { warned: 4 } }),
    { kind: 'show_conflicts' },
  )
})

await runTest('saved values the file would empty are asked before anything is applied', () => {
  assert.deepEqual(
    decideContactImportPostStartAction({ status: 'awaiting_review', summary: { warned: 0, emptied_values: 2 } }),
    { kind: 'show_conflicts' },
  )
})

await runTest('rows that are left out, and dates that are not used, are shown before anything is applied', () => {
  for (const summary of [{ warned: 0, errored: 1 }, { warned: 0, unused_dates: 1 }]) {
    assert.deepEqual(decideContactImportPostStartAction({ status: 'awaiting_review', summary }), { kind: 'show_conflicts' }, JSON.stringify(summary))
  }
})

await runTest('awaiting_review with zero (or missing) warned rows goes straight to ready_to_approve', () => {
  assert.deepEqual(
    decideContactImportPostStartAction({ status: 'awaiting_review', summary: { warned: 0 } }),
    { kind: 'ready_to_approve' },
  )
  assert.deepEqual(
    decideContactImportPostStartAction({ status: 'awaiting_review' }),
    { kind: 'ready_to_approve' },
  )
})

await runTest('any other/unexpected status (e.g. approved, completed, running) keeps polling rather than guessing', () => {
  for (const status of ['approved', 'completed', 'running', 'applying', 'completed_with_errors', 'weird_unknown_status']) {
    assert.deepEqual(decideContactImportPostStartAction({ status }), { kind: 'keep_polling' }, status)
  }
})

await runTest('contact conflict review keeps filters and pagination bounded', () => {
  assert.equal(CONTACT_REVIEW_PAGE_SIZE, 50)
  assert.equal(contactConflictWarningKinds('all'), 'name_match,membership_phone_conflict')
  assert.equal(contactConflictWarningKinds('name'), 'name_match')
  assert.equal(contactConflictWarningKinds('phone'), 'membership_phone_conflict')
  assert.equal(contactReviewPageCount(0), 1)
  assert.equal(contactReviewPageCount(51), 2)
})

await runTest('all saved contact decisions restore from server truth', () => {
  assert.deepEqual(restoreContactRowDecision(null), { resolved: false })
  assert.deepEqual(restoreContactRowDecision({ action: 'apply' }), { choice: 'merge', resolved: true })
  assert.deepEqual(restoreContactRowDecision({ action: 'skip' }), { choice: 'delete', resolved: true })
  assert.deepEqual(
    restoreContactRowDecision({ action: 'force_create', field_overrides: { name: 'Sokha (2)' } }),
    { choice: 'different', rename: 'Sokha (2)', resolved: true },
  )
})

await runTest('contact conflict screen wires server search, sort, filters, pagination and durable merge', () => {
  const source = readFileSync(new URL('../src/components/contacts/ContactImportConflictsModal.tsx', import.meta.url), 'utf8')
  assert.match(source, /contactConflictWarningKinds\(conflictFilter\)/)
  assert.match(source, /pageSize: CONTACT_REVIEW_PAGE_SIZE/)
  assert.match(source, /query: searchQuery/)
  assert.match(source, /sort,/)
  assert.match(source, /action: 'apply'/)
  assert.match(source, /target_existing_id: selectedTargetId/, 'a one-row merge saves the exact reviewed contact id')
  assert.match(source, /target_existing_id: targetId/, 'bulk merge also saves one exact target per row')
  assert.match(source, /contactMatchCandidates/, 'ambiguous legacy names render the server-provided candidate set')
  assert.match(source, /<AppSelect[\s\S]*contacts_import_conflict_choose_target/, 'candidate choice uses the shared accessible picker')
  assert.doesNotMatch(source, /<select/, 'contact review does not bypass the shared select component')
  assert.match(source, /contacts_import_conflict_target_required/, 'save is blocked until an ambiguous row has an explicit target')
  assert.match(source, /row\.decision\?\.target_existing_id/, 'a saved target restores after pagination or reopening')
  assert.match(source, /unresolvedContactConflicts/)
  assert.match(source, /Confirm & import/)
  assert.match(source, /updateImportJobDecisions\(jobId/)
  assert.match(source, /<PaginationControls[\s\S]*page=\{page\}[\s\S]*pageSize=\{CONTACT_REVIEW_PAGE_SIZE\}[\s\S]*totalItems=\{total\}/)
  assert.doesNotMatch(source, /pageSize:\s*200/)
})

await runTest('contacts keep confirmation on the same authoritative review screen', () => {
  const source = readFileSync(new URL('../src/components/contacts/ContactImportModal.tsx', import.meta.url), 'utf8')
  assert.match(source, /onConfirm=\{\(\) => handleApproveNow/)
  assert.match(source, /onClose=\{\(\) => void fallBackToBackgroundTracking/)
  assert.doesNotMatch(source, /handleConflictsReviewed/)
})

if (failed > 0) {
  console.error(`${failed} test(s) failed`)
  process.exit(1)
}
