// The unified import hub ("drop your files, we route them") queues one server
// import job per routed file and hands off to the BackgroundImportTracker for
// review/approval. To give it the same direct-apply behaviour as the per-page
// imports, the hub flags each job `auto_approve` in its policy, and the tracker
// approves any such job automatically the moment it reaches awaiting_review --
// going through handleApprove, which still redirects genuine product/contact
// conflicts to their review/merge screen. These checks keep that wiring intact.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { importPlanNeedsAYes } from '../src/components/imports/importPlan.ts'

let failed = 0
function runTest(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
const hub = read('src/components/products/import/ImportHub.tsx')
const tracker = read('src/components/shared/BackgroundImportTracker.tsx')

runTest('the import hub flags each queued job auto_approve in its policy', () => {
  assert.match(
    hub,
    /policy:\s*\{\s*\.\.\.defaultPolicyFor\([^)]*\),\s*auto_approve:\s*true\s*\}/,
    'ImportHub must add auto_approve: true to each job policy',
  )
})

runTest('the tracker auto-approves auto_approve jobs once they are awaiting_review, once each', () => {
  assert.match(tracker, /policy\.auto_approve !== true\) continue/, 'it must only act on auto_approve jobs')
  assert.match(tracker, /normalizeJobStatus\(job\) !== 'awaiting_review'\) continue/, 'it must wait for analysis to finish')
  assert.match(tracker, /autoApprovedJobIdsRef\.current\.add\(jobId\)/, 'it must fire once per job')
  assert.match(tracker, /approve\(job\)/, 'it must approve through the handleApprove bridge')
})

runTest('a products file from the hub adds, as the products window says by default', () => {
  assert.match(hub, /if \(type === 'products'\) return \{ source: 'import_hub', import_mode: 'merge' \}/)
})

runTest('a hub file waits only for a yes: products to 0, rows left out, values not used, counts that are not whole', () => {
  assert.match(tracker, /if \(!STOCK_JOB_TYPES\.has\(String\(job\?\.type \|\| ''\)\)\) \{ approve\(job\); continue \}/, 'sales and contacts go on as before')
  assert.match(tracker, /if \(!waits\) \{ \(autoApproveHandlerRef\.current \?\? approve\)\(job\); return \}\s*setExpanded\(true\)\s*setWaitingJobId\(jobId\)/, 'a file that waits opens its list and shows in its row why')
  assert.match(tracker, /\.catch\(\(\) => \{ autoApprovedJobIdsRef\.current\.delete\(jobId\) \}\)/, 'a step that could not be read is no yes: it is read again at the next look')
  const line = { productId: 1, name: 'Night Cream', branch: 'Shop', from: 12, to: 22 }
  const plan = { lines: [line], lineCount: 1, totals: { from: 12, to: 22 }, zero: { count: 0, key: '', lines: [] }, refused: { count: 0, rows: [] }, fields: [{ field: 'category', count: 1, examples: [] }], unused: [], fraction: { count: 0, lines: [] } }
  assert.equal(importPlanNeedsAYes(plan), false, 'stock and details that change as the file says')
  assert.equal(importPlanNeedsAYes(null), false)
  for (const [why, stop] of Object.entries({ zero: { zero: { count: 1, key: 'k', lines: [line] } }, refused: { refused: { count: 1, rows: [] } }, unused: { unused: [{ field: 'category', count: 1, examples: [] }] }, fraction: { fraction: { count: 1, lines: [line] } } })) {
    assert.equal(importPlanNeedsAYes({ ...plan, ...stop }), true, why)
  }
})

runTest('the tracker auto-approve goes through handleApprove (keeps the conflict/merge safety)', () => {
  // The bridge is assigned from handleApprove, so the conflict redirects inside
  // handleApprove (shouldPromptConflictReviewBeforeApprove / product variant)
  // still run instead of a raw approveImportJob call.
  assert.match(tracker, /autoApproveHandlerRef\.current = handleApprove/, 'the bridge must point at handleApprove')
  assert.match(tracker, /shouldPromptConflictReviewBeforeApprove/, 'handleApprove must still gate contact conflicts')
})

runTest('the hub lets you review each routed file\'s rows before queueing', () => {
  // Consistency with the classic Add screen: see the rows before importing. A
  // per-file preview is derived (only the first lines are parsed, kept cheap)
  // and rendered as a collapsible table.
  assert.match(hub, /const previews = useMemo\(/, 'the hub must derive a per-file preview')
  assert.match(hub, /parseCsvRows\(head\)/, 'the preview must parse only the head of each file')
  assert.match(hub, /import_hub_preview_rows'?, 'Preview rows'/, 'each file must expose a Preview rows control')
})

if (failed > 0) {
  process.exitCode = 1
  console.error(`\n${failed} import-hub direct-apply test(s) failed`)
} else {
  console.log('\nAll import-hub direct-apply tests passed')
}
