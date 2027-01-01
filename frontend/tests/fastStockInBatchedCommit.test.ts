import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// P4-B: FastStockInModal.tsx used to commit its queued lines one HTTP
// request at a time -- `for (const line of pending) { ... await
// adjustStock(...) / await receiveBatchStock(...) }` -- an N-line shipment
// meant N sequential Worker round trips. It now issues ONE request
// (commitFastStockIn, POST /api/inventory/fast-stock-in/commit) for the
// whole session, and falls back to the original per-line loop only when
// that endpoint answers 404 (an old Worker build still live during a
// rolling deploy).
//
// No DOM renderer is available in this harness, so this is a source-
// assertion test in the project's existing style (see
// tests/productStockAdjustPatchNotRefetch.test.ts).

const testDir = dirname(fileURLToPath(import.meta.url))
const frontendRoot = resolve(testDir, '..')

function readFrontend(path: string): string {
  return readFileSync(resolve(frontendRoot, path), 'utf8')
}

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

const modal = readFrontend('src/components/inventory/FastStockInModal.tsx').replace(/\r\n/g, '\n')
const inventoryTransport = readFrontend('src/api/inventoryWriteTransport.ts')
const batchesTransport = readFrontend('src/api/batchesTransport.ts')
const draftUtil = readFrontend('src/utils/stockSessionDraft.ts')
// The Stock Session rewrite (UI-STOCK-2) kept this contract; performCommit now
// takes no argument and reads its pending lines from the session itself.
const performCommitBody = (): string => {
  const start = modal.indexOf('const performCommit = async () => {')
  assert.notEqual(start, -1, 'performCommit must exist')
  return modal.slice(start, modal.indexOf('\n  // ---- close / minimize ----', start))
}

runTest('the modal imports the batched commit transport', () => {
  assert.match(modal, /import \{ adjustStock, commitFastStockIn, isDeferredStockInResult, type FastStockInCommitLineResult, type FastStockInCommitSettled \} from '\.\.\/\.\.\/api\/inventoryWriteTransport\.ts'/)
})

runTest('performCommit issues ONE commitFastStockIn call for the whole pending list, not a per-line request loop', () => {
  const body = performCommitBody()
  assert.match(body, /batched = await commitFastStockIn\(sent\.map\(\(entry\) => entry\.request\), foldRound, \{ session, writeIdentity: receivingIdentity, onAnsweredAfterOwnerChange: keepAnsweredForOwner \}\)/, 'exactly one call, covering every pending line (the transport re-sends only deferred lines)')
  // Every pending line is in it: its own request, after the steps of a changed damaged figure (none for most lines).
  assert.match(body, /const sent = toCommit\.flatMap\(\(line\) => \[\s*\.\.\.buildHeldStepRequests\(line, [^\n]*\n\s*\{ line, request: buildLineRequest\(line\), step: false \},\s*\]\)/)
  // Positive control: the pre-fix shape awaited adjustStock/receiveBatchStock
  // directly inside a `for (const line of pending)` loop as the PRIMARY path.
  // That loop must survive only as the named 404 fallback below, not as
  // performCommit's own body.
  assert.doesNotMatch(body, /for \(const line of (?:pending|toCommit)\) \{[\s\S]*await adjustStock/, 'performCommit itself must not loop one request per line')
})

runTest('a 404 from the batched endpoint -- and ONLY a 404 -- falls back to the original per-line loop', () => {
  assert.match(inventoryTransport, /if \(error && typeof error === 'object' && \(error as \{ status\?: number \}\)\.status === 404\) return null/, 'commitFastStockIn must resolve to null on a 404 and rethrow everything else')
  assert.match(performCommitBody(), /if \(batched === null\) \{\s*const sequential = await performCommitSequential\(toCommit, lines\)/, 'only the null (404) branch reaches the old sequential fallback')
  assert.match(modal, /\/\/ Fallback: one POST per line, reached only when the batched route 404s \(old Worker\)\.\n\s*const performCommitSequential = async \(pending: StockSessionLine\[\], start: StockSessionLine\[\]\): Promise<\{ failed: number; lines: StockSessionLine\[\] \}> => \{/, 'the original per-line loop must still exist, as the fallback function')
  assert.match(modal, /await adjustStock\(request\.body\)/)
  assert.match(modal, /await receiveBatchStock\(request\.body\)/)
})

runTest('one line-building function feeds both the batched request and the sequential fallback (no second, driftable copy of the wire bodies)', () => {
  assert.match(modal, /const buildLineRequest = \(line: StockSessionLine\) => submissionsRef\.current\.requests\[line\.key\] \|\| buildStockLineRequest\(line, \{/)
  assert.match(modal, /for \(const line of toCommit\) captureReceivingRequest\(submissionsRef\.current, line, buildLineRequest\(line\)\)/, 'new wires are captured once before either transport path')
  assert.match(modal, /try \{ persistSubmissionDraft\(lines\) \} catch \(error\) \{[\s\S]*?return/, 'failed durable capture refuses dispatch')
  assert.match(draftUtil, /export function buildStockLineRequest\(line: StockSessionLine, ctx: LineRequestContext\): FastStockInCommitLine \{/)
  // Both call sites reuse it.
  assert.match(modal, /\{ line, request: buildLineRequest\(line\), step: false \},/)
  assert.match(modal, /const request = buildLineRequest\(line\)/)
})

runTest("a whole-request failure that is NOT a 404 fails every still-pending line with one message, instead of silently retrying the slow loop", () => {
  assert.match(performCommitBody(), /\} catch \(error\) \{\s*if \(!isActorWriteIdentityCurrent\(receivingIdentity\)\) \{ stopForSignInChange\(lines\); return \}\s*requestFailure = [^\n]*\n\s*const message = failureText\(error, error instanceof Error \? error\.message : tr\('error', 'Error'\)\)[\s\S]*?failed \+= unsettled\.size\s*lines = lines\.map\(\(item\) => \(unsettled\.has\(item\.key\)/,
    'every line no round has answered fails with the one message; a line an earlier round saved keeps "saved"')
})

runTest("the receive-wire body is converted to the wire's snake_case shape through one shared conversion, not a second hand-written copy", () => {
  assert.match(batchesTransport, /export function receiveBatchWireBody\(payload: ReceiveBatchPayload\): Record<string, unknown> \{/)
  assert.match(inventoryTransport, /import \{ receiveBatchWireBody, type ReceiveBatchPayload \} from '\.\/batchesTransport\.ts'/)
  assert.match(inventoryTransport, /receiveBatchWireBody\(line\.body\)/)
})

if (failed > 0) {
  console.error(`${failed} test(s) failed`)
  process.exit(1)
} else {
  console.log('All fastStockInBatchedCommit tests passed')
}
