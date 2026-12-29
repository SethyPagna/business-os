// "What happens when I save one and the other child row also has stock?"
//
// Keeping one of a name-twin pair used to fold the discarded row's stock onto
// the keeper SILENTLY -- including rows the reviewer had explicitly marked
// Remove -- and the product form's "that name already exists" collision was a
// dead-end alert(). Merging the stock in and writing it off give OPPOSITE
// inventory answers, so the operator has to say which, with the real numbers
// in front of them, on EVERY surface that resolves a twin.
//
// This pins the shape of that contract:
//   1. one shared flow (useMergeStockChoice) -- not three divergent copies;
//   2. the question is asked through the shared ConfirmDialog, never
//      window.confirm, and never with an option pre-selected;
//   3. both dispositions are offered, with the lot/branch/summing behaviour
//      spelled out and the per-branch stock shown;
//   4. the price a merge would quietly raise is shown before -> after;
//   5. all three twin-resolving surfaces route through the shared flow;
//   6. the transport can carry the answer, and the server's refusal
//      (stock_choice_required) reaches the UI with its breakdown attached.
//
// Run: node tests/mergeStockChoice.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { formatMergeCost, readMergeCostAuthority } from '../src/utils/mergeCostPreview.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts: string[]): string => readFileSync(join(here, '..', 'src', ...parts), 'utf8')

const dialog = read('components', 'products', 'MergeStockChoiceDialog.tsx')
const hook = read('components', 'products', 'useMergeStockChoice.tsx')
const duplicatesTab = read('components', 'products', 'ProductDuplicatesTab.tsx')
const productResolveAdapter = read('components', 'products', 'productResolveAdapter.ts')
const selectedConflictMerge = read('utils', 'selectedConflictMerge.ts')
const selectedConflictReview = read('components', 'products', 'SelectedConflictMergeReviewModal.tsx')
const productsPage = read('components', 'products', 'Products.tsx')
const reviewModal = read('components', 'products', 'MergeDuplicatesReviewModal.tsx')
const previewValidator = read('components', 'products', 'mergeDuplicatesPreviewResponse.ts')
const productForm = read('components', 'products', 'forms', 'ProductForm.tsx')
const transport = read('api', 'productWriteTransport.ts')
const http = read('api', 'http.ts')
const en = JSON.parse(read('lang', 'en.json')) as Record<string, string>
const km = JSON.parse(read('lang', 'km.json')) as Record<string, string>

let failed = 0
function test(name: string, fn: () => void): void {
  try { fn(); console.log(`PASS ${name}`) } catch (e) { failed += 1; console.error(`FAIL ${name}`); console.error(e) }
}

test('the choice is asked through the shared ConfirmDialog, never window.confirm', () => {
  assert.match(dialog, /import ConfirmDialog from '\.\.\/shared\/ConfirmDialog'/)
  assert.match(dialog, /<ConfirmDialog/)
  // Comments discuss window.confirm on purpose (it is what these replaced), so
  // strip them before looking for a real call.
  const code = (src: string): string => src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  for (const [label, src] of [['dialog', dialog], ['hook', hook], ['duplicates tab', duplicatesTab]] as const) {
    assert.ok(!/window\.confirm|[^.\w]confirm\(/.test(code(src)), `${label} must not fall back to a native confirm()`)
  }
})

test('both dispositions are offered and neither is pre-selected', () => {
  assert.match(dialog, /value: 'merge'/)
  assert.match(dialog, /value: 'write_off'/)
  // Starting unanswered is the point: a pre-selected option would let a
  // distracted Enter pick a disposition nobody chose.
  assert.match(dialog, /useState<MergeStockChoice \| null>\(null\)/)
  assert.match(dialog, /confirmDisabled=\{!pageActive \|\| \(needsChoice && !choice\) \|\| \(canViewCosts && !authority\)\}/)
  assert.match(dialog, /danger=\{choice === 'write_off' \|\| identityDiffers\}/, 'writing stock off is the destructive branch')
})

test('MERGE explains the received-date rule: same date is ADDED (weighted cost, earliest expiry), another date becomes a new record', () => {
  const hint = en.merge_stock_choice_merge_hint
  assert.ok(hint, 'merge_stock_choice_merge_hint must ship in the pack')
  assert.match(hint, /same received date is added into the matching received-date record/i)
  assert.match(hint, /weighted average/i)
  assert.match(hint, /earliest/i)
  assert.match(hint, /becomes a new received-date record/i)
  assert.match(hint, /several records of one duplicate with that same date become a single record/i)
  assert.match(hint, /already inactive stay as they are/i)
  assert.doesNotMatch(hint, /lot code|batch number|batch(es)?|lots?/i)
})

test('REMOVE explains the balancing stock movement (reason, who, when)', () => {
  const hint = en.merge_stock_choice_write_off_hint
  assert.ok(hint, 'merge_stock_choice_write_off_hint must ship in the pack')
  assert.match(hint, /stock movement/i)
  assert.match(hint, /reason/i)
  assert.match(hint, /ledger/i)
})

test('the dialog shows the stock the discarded row actually holds, per branch and per received date', () => {
  assert.match(dialog, /impact\.branches\.map/)
  assert.match(dialog, /branch\.quantity/)
  assert.match(dialog, /branch\.lotCount/)
  assert.match(dialog, /impact\.totalQuantity/)
  assert.match(dialog, /impact\.lotCount/)
})

test('a merge that would raise the keeper\'s price says so, before -> after per field', () => {
  assert.match(dialog, /pricing\?\.changes/)
  assert.match(dialog, /change\.from/)
  assert.match(dialog, /change\.to/)
  // The discounted tier is wholesale_price_*, not the special_price_* pair
  // migration 0111 zeroed. The dialog labelled the dead pair until N15, so the
  // one price a merge actually moves showed as a raw column name -- when it
  // showed at all, since the server's preview named the dead pair too.
  for (const field of ['selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr']) {
    assert.ok(dialog.includes(field), `${field} must have a label in the price-change table`)
  }
  assert.ok(!/special_price_usd: \[/.test(dialog), 'a column zeroed by 0111 must not be labelled as a price')
  assert.match(hook, /const answer = await ask/, 'every modern pair presents the authoritative result before writing')
})

test('authoritative costs retain NULL, genuine zero and four decimal currency precision',()=>{
 assert.equal(formatMergeCost(null,'usd'),'—')
 assert.equal(formatMergeCost(0,'usd'),'$0')
 assert.equal(formatMergeCost(5.1234,'usd'),'$5.1234')
 assert.equal(formatMergeCost(5.1244,'usd'),'$5.1244')
 assert.equal(formatMergeCost(5.1244,'khr'),'5.1244៛')
 assert.match(dialog,/loadCost\(choice \?\? 'merge', controller.signal\)/)
 assert.match(dialog,/controller.abort\(\)/)
 assert.match(dialog,/canViewCosts && !authority/)
 assert.match(hook,/answer\.costReview/)
})

test('exact-identity twin surfaces use the shared stock choice flow', () => {
  assert.match(hook, /export function useMergeStockChoice/)
  for (const [label, src] of [
    ['products list exact-duplicate resolver', productsPage],
  ] as const) {
    assert.match(src, /useMergeStockChoice/, `${label} must route through the shared flow`)
    assert.match(src, /mergeWithChoice\(/, `${label} must merge through mergeWithChoice`)
    assert.match(src, /\{mergeStockChoiceDialog\}/, `${label} must render the dialog`)
  }
  // The Duplicates tab (cross-identity conflicts, owner N1/N3 of 23 Sep 2026)
  // moved to the shared Resolve grid: the product adapter asks every merged
  // product with stock Carry or Write off in the grid and sends that answer
  // with its merge -- never a merge of stock without an answer
  // (behaviour: tests/productResolveAdapter.test.ts).
  assert.match(duplicatesTab, /createProductResolveAdapter\(/)
  assert.match(duplicatesTab, /<ResolveModal/)
  assert.doesNotMatch(duplicatesTab, /mergeWithChoice\(/, 'the tab has one merge path: the Resolve grid')
  assert.match(productResolveAdapter, /if \(!ctx\.data\.previews\.get\(id\)\?\.needsStockChoice\) return undefined/)
  assert.match(productResolveAdapter, /api\.merge\(token\.keepId, step\.mergeId, step\.stock, keep, token\.costReview, step\.stock === 'write_off' \? token\.removal : undefined\)/)
  // No surface may reach past the flow and merge without an answer.
  for (const [label, src] of [['duplicates tab', duplicatesTab], ['products page', productsPage], ['product form', productForm]] as const) {
    assert.ok(!/mergePossiblySameProducts\(/.test(src), `${label} must not call the raw merge transport directly`)
  }
})

test('saving a product into an existing twin folds server-side instead of dead-ending on a 409', () => {
  // Sep 16 2026 owner ruling: a same-name product whose barcode only
  // differs by a leading zero (or is empty/broken) is the SAME product --
  // POST/PUT /products now fold that save straight into the existing row
  // and answer 200 with folded_into/merged_into, never a 409. There is
  // nothing left for the form to "review": the old dead-end alert/modal
  // and its 409-triggered review path are gone from ProductForm.tsx, and
  // Products.tsx tells the operator with a toast and opens the survivor
  // using the id the fold response already returns.
  assert.doesNotMatch(productForm, /duplicateCollisionFrom/, 'the 409-collision reviewer is gone -- the server folds instead of refusing')
  assert.doesNotMatch(productForm, /onReviewIdentityCollision/, 'ProductForm no longer needs a caller-supplied review escape hatch')
  assert.doesNotMatch(productForm, /setIdentityCollision\(/)
  assert.doesNotMatch(productForm, /mergeWithChoice\(/, 'a folded save must not send the unchanged identity to the exact-pair endpoint')
  assert.match(productsPage, /folded_into/, 'Products.tsx reads the create fold response')
  assert.match(productsPage, /merged_into/, 'Products.tsx reads the edit fold response')
  assert.match(productsPage, /product_folded_into_existing/, 'the fold is announced with a toast, not silently')
})

test('the transport carries the answer and the server refusal keeps its breakdown', () => {
  assert.match(transport, /stock\?: 'merge' \| 'write_off'/)
  assert.match(transport, /stock \? \{ keepId, mergeId, stock \} : \{ keepId, mergeId \}/,
    'an unanswered merge must omit the field so the server can refuse rather than guess')
  assert.match(transport, /merge-preview/)
  assert.match(http, /error\.stockImpact = parsed\?\.stockImpact \|\| null/)
  assert.match(hook, /merge_cost_preview_unavailable/, 'an unavailable preview refuses before any mutation')
  // The two refusals that are decisions, not failures: their details must
  // survive the transport, or the flow can only echo the server's English.
  assert.match(http, /error\.costOutlier = parsed\?\.costOutlier \|\| null/)
  assert.match(http, /error\.operationId = parsed\?\.operationId \|\| null/)
  assert.match(hook, /'cost_outlier_review'/, 'an un-averageable cost pair must be reported, not merged')
  // MERGE-UNBLOCK (1 Oct 2026): a stock-in session no longer blocks a merge; the
  // Worker closes that session's Undo in the merge's own batch instead.
  assert.doesNotMatch(hook, /stock_session_reversible/, 'a merge is no longer refused for a stock session that can still be undone')
  assert.match(hook, /localizeRefusal\(t, error\)/, 'and the remaining decision must reach the operator translated')
  // MERGE-UNBLOCK follow-up: stock that moved while the merge was being saved,
  // and a product too large for one safe batch, are definite 409s said in the pack.
  for (const code of ['merge_conflict_retry', 'merge_case_exceeds_safe_limit']) assert.match(hook, new RegExp(`code === '${code}'`), `${code} is translated`)
  for (const key of ['resolve_refusal_retry', 'resolve_refusal_too_large']) {
    assert.match(hook, new RegExp(`t\\('${key}'\\)`), `the hook reads ${key}`)
    assert.ok(en[key] && km[key] && km[key] !== en[key], `${key} ships in both packs`)
  }
})

test('every new string ships in BOTH packs', () => {
  const keys = [
    'merge_stock_choice_title', 'merge_stock_choice_lead', 'merge_stock_choice_lead_empty',
    'merge_stock_choice_merge', 'merge_stock_choice_merge_hint',
    'merge_stock_choice_write_off', 'merge_stock_choice_write_off_hint',
    'merge_stock_choice_note', 'merge_price_change_title', 'merge_price_change_hint',
    'merge_duplicate_confirm_title', 'bulk_merge_cancelled_count', 'special_price_khr',
    // N15: the cost a merge writes, and the two refusals.
    'merge_cost_average_title', 'merge_cost_average_hint',
    'merge_cost_outlier_refused',
    'wholesale_price', 'wholesale_price_khr', 'product_dup_leading_zero',
  ]
  for (const key of keys) {
    assert.ok(en[key], `en.json is missing ${key}`)
    assert.ok(km[key], `km.json is missing ${key}`)
    assert.ok(/[ក-៿]/.test(km[key]), `km.json ${key} is not actually Khmer`)
  }
})

test('a barcode or identity mismatch is NEVER offered in the selected batch', () => {
  // Name + barcode + cost is the identity rule: a row differing on barcode or
  // cost is a legitimate sibling child row, not a duplicate. Bulk merge only
  // ever automates a pair that agrees on all of them (a GTIN-14/EAN-13 leading
  // zero being the one documented equivalence).
  const guard = selectedConflictMerge.slice(
    selectedConflictMerge.indexOf('export function selectedConflictEligibility'),
    selectedConflictMerge.indexOf('export function chooseSelectedConflictKeeper'),
  )
  assert.ok(guard, 'the auto-merge guard must exist')
  assert.match(guard, /leftName !== rightName/)
  // COST NO LONGER BLOCKS THE AUTOMATIC PATH, and this assertion is the
  // reversal of what it pinned before. Until 2026-09-06 the guard refused any
  // pair whose costs DISAGREED -- the pre-Sep-4 policy, when a different cost
  // forked a child row. The Sep-4 ruling reversed that ("add different costs
  // together and divide by the number different costs") and the Worker has
  // averaged ever since, so the client gate was refusing exactly the case the
  // owner asked for while POST /merge-duplicates merged the identical pair.
  // What still refuses is a cost pair too far apart to be one cost: the server
  // returns 409 cost_outlier_review rather than inventing a mean nobody paid,
  // so the bulk run must not offer that pair either.
  assert.ok(!/compareCosts\(a, b\) === 'differs'/.test(guard),
    'a differing cost is a MERGE under the Sep-4 ruling, not a fork')
  assert.match(guard, /resolveMergedCostDetail\(products\)\.outliers\.length/,
    'only an un-averageable cost pair may block the automatic path')
  // Sep 15 2026 ruling: a leading-zero-equivalent REAL barcode pair still
  // auto-merges, and now so does a real-vs-broken/empty/word pair (a broken
  // barcode is a wildcard, never a second identity) -- both judged by the
  // SHARED barcodeIdentityMatches fold, not plain key equality. Two
  // DIFFERENT real barcodes still never auto-merge.
  assert.match(guard, /barcodeIdentityMatches\(left\.barcode, right\.barcode\)/,
    'only the shared wildcard-aware barcode fold may auto-merge a pair')
  // Selected-merge is routed exclusively through the durable server-reviewed
  // group flow (P7 debloat retired the client-side exact-pairs batch preview
  // that used to call partitionSelectedConflictClusters directly); the server
  // applies the equivalent eligibility rule per group and reports it back as
  // group.blocked, rendered by SelectedConflictGroupReviewModal.
  assert.match(duplicatesTab, /buildSelectedConflictGroupReviewRequest\(targets, createClientRequestId/, 'selected merge must run through the durable group review')
})

test('a cross-identity merge says which field differs, and is never silent', () => {
  assert.match(dialog, /identity && !identity\.same && identity\.differs\.length/)
  for (const field of ['name', 'barcode', 'cost_price_usd', 'cost_price_khr']) {
    assert.ok(dialog.includes(field), `${field} must have a label in the identity table`)
  }
  assert.match(dialog, /diff\.keeper/)
  assert.match(dialog, /diff\.discarded/)
  assert.match(dialog, /danger=\{choice === 'write_off' \|\| identityDiffers\}/,
    'moving stock onto a different-identity row is a destructive-looking decision')
  // The hook must stop for it even when there is no stock and no price to move.
  assert.match(hook, /const answer = await ask/)
  assert.ok(en.merge_identity_differs_title && km.merge_identity_differs_title)
  assert.match(en.merge_stock_choice_merge_cross_identity, /different barcode or cost/i)
})

test('every child row under the name is swept -- no rows[0], no LIMIT 1', () => {
  // The list surfaces loop EVERY member/removal rather than acting on the first.
  assert.match(productsPage, /info\.members\.filter\(\(m\) => Number\(m\.id\) !== Number\(keepId\)\)/)
  assert.match(productsPage, /for \(const other of others\)/)
  // The Duplicates tab hands the Resolve grid EVERY product of the group, and
  // the adapter merges every included product, one step each.
  assert.match(duplicatesTab, /onResolve=\{\(\) => openResolve\(cluster\)\}/)
  assert.match(duplicatesTab, /createProductResolveAdapter\(\{\s*cluster: resolving\.cluster,/)
  assert.match(productResolveAdapter, /const steps = ctx\.merged\.map\(/)
  assert.match(productResolveAdapter, /for \(let index = state\.index; index < total; index \+= 1\)/)
})

// THE WHOLE-CATALOG RUN, at both ends. "Merge duplicate products" is the one
// action that touches the entire catalog at once, and it described itself as
// row-count bookkeeping: the dry run listed rows and quantities and never the
// cost the fold averages, and the run reported plain success even when it had
// refused pairs. The server has sent both since N15 -- costBefore/costAfter
// and costRefusals per group, costRefusalCount and refusals for the run -- so
// what is pinned here is that the UI stops dropping them on the floor.
test('bulk review consumes authoritative nullable results and blocks unavailable cost',()=>{
 assert.match(reviewModal,/group.costAuthority/)
 assert.match(reviewModal,/costReady/)
 assert.match(reviewModal,/Cost needs review/)
 assert.match(productsPage,/costReview/)
 assert.match(previewValidator,/readMergeCostAuthority/)
 assert.match(productsPage,/validateMergeDuplicatesPreviewResponse/)
 assert.match(previewValidator,/costRefusalCount !== derivedCostRefusalCount/)
})

test('a whole-catalog run that skipped pairs does not report plain success', () => {
  assert.match(productsPage, /for \(const refusal of Array\.isArray\(result\?\.refusals\) \? result\.refusals : \[\]\)/,
    'each continuation response contributes its refusals to the completed run')
  assert.match(productsPage, /refusals\.find\(\(r\) => r\?\.error\)\?\.error \|\| ''/,
    'the first refusal sentence says what to do -- a bare count does not')
  assert.match(productsPage, /merge_duplicates_refused_count/)
  assert.match(productsPage, /undoPendingCount \+= Math\.max\(0, Number\(result\?\.undoPendingCount \|\| 0\)\)/)
  assert.match(productsPage, /merge_duplicates_undo_unavailable/,
    'committed cases whose recovery record is incomplete must stay visible to the operator')
  // The selected Conflicts group review reports each applied group/removal's
  // status (including refused/undo-ready) in the combined receipt list rather
  // than reducing them to one toast.
  assert.match(selectedConflictReview, /appliedGroups\.map\(\(row\) =>/)
  assert.match(selectedConflictReview, /appliedRemovals\.map\(\(row\) =>/)
  assert.match(selectedConflictReview, /status === 'undo_ready'\) return tr\('selected_conflict_undo_ready'/)
  for (const key of ['merge_duplicates_refused_count', 'merge_duplicates_preview_cost_refused', 'merge_duplicates_preview_cost_refused_group']) {
    assert.ok(en[key], `en.json is missing ${key}`)
    assert.ok(km[key] && /[ក-៿]/.test(km[key]), `km.json is missing ${key}`)
    assert.ok(en[key].includes('{count}') && km[key].includes('{count}'), `${key} must carry {count} in both packs`)
  }
})

test('the explanations live in InfoHints, not inline prose', () => {
  assert.match(dialog, /<InfoHint/)
  assert.match(dialog, /text=\{option\.hint\}/)
})

test('authority parser distinguishes valid NULL/zero from absent or malformed cost',()=>{
 const authority={version:1,keeperId:10,cost_price_usd:null,cost_price_khr:0,needsReview:true,source:'keeper_fallback'}
 assert.deepEqual(readMergeCostAuthority(authority,10),authority)
 for(const patch of [{version:2},{keeperId:11},{cost_price_usd:undefined},{cost_price_usd:-1},{cost_price_usd:Infinity},{cost_price_usd:100000000001},{source:'catalog_mean'}]) assert.throws(()=>readMergeCostAuthority({...authority,...patch},10))
})

test('pair cost requests retain original actor ownership and reset refusal is translated',()=>{
 assert.match(hook,/loadCost: async \(stock, signal\) => \{ assertActorReadScope\(actorScope\); return getMergeCostPreview/)
 assert.equal(en.merge_cost_review_history_required,'Audit history is required for merged product cost review. No records were deleted.')
 assert.match(km.merge_cost_review_history_required,/[ក-៿]/)
})

if (failed > 0) {
  console.error(`${failed} test(s) failed`)
  process.exit(1)
}
console.log('\nAll mergeStockChoice tests passed')
