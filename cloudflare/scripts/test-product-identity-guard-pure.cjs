const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
// The ONE product identity rule on the MANUAL path: same normalized name +
// barcode is the SAME product, so POST / and PUT /:id must refuse to mint a
// twin -- the import path already merges such rows.
//
// TWO things changed here on 2026-09-06 (N15), and both are pinned below with
// the case that discriminates them:
//
//  1. COST LEFT THE GUARD. It was in the SQL, which contradicted the Sep-4
//     ruling ("so now only diffeerent barcode creates new child row... rest
//     merge") head-on: the manual form happily minted a second row for one
//     article bought at a second price -- the exact duplicate the merge tool
//     then had to clean up. This file used to assert that behaviour as
//     intended ("different cost is a legitimate child row"); it now asserts
//     the opposite, which is what the ruling says.
//  2. THE BARCODE IS COMPARED FOLDED. A code retyped with a leading zero is
//     the same code, so the guard refuses it too. The fold is NOT written in
//     SQL -- that would be a third hand-copy of a rule this codebase has
//     already been bitten by having in three disagreeing places -- so the SQL
//     narrows to the name group and lib/productIdentity.ts's pickSameIdentityRow
//     (the route's own function, loaded for real below) does the comparison.
//
// Run (from cloudflare/): node scripts/test-product-identity-guard-pure.cjs
const fs = require('fs')
const path = require('path')
const assert = require('node:assert/strict')
const ts = require('typescript')
const Database = require('better-sqlite3')
const { loadAll } = require('./harness/load_migrations.cjs')

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'products.ts'), 'utf8')
// Finding I (13 Oct 2026): the lookup's SQL and comparison moved to lib/productIdentity.ts (findSameIdentityProduct)
// so the review applier judges a queued create/edit by the same rule; the route delegates to it.
const identitySource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'productIdentity.ts'), 'utf8')

// ---- Load the REAL comparison the route uses ----
function loadTs(relPath, requireShim) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  })
  const mod = { exports: {} }
  const req = (id) => (requireShim && requireShim[id] !== undefined ? requireShim[id] : require(id))
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, req)
  return mod.exports
}
const detailRule = loadTs('lib/productDetailRule.ts', { './moneyPrecision': loadTs('lib/moneyPrecision.ts') })
const { canonicalProductBarcode, pickSameIdentityRow, productsShareExactIdentity, resolveProductIdentityEdit } = loadTs('lib/productIdentity.ts', {
  './db': {},
  './sqlBinding': { buildInClause: () => ({ sql: '', params: {} }), selectInChunks: async () => [] },
  './productDetailRule': detailRule,
})
assert.equal(typeof pickSameIdentityRow, 'function', 'productIdentity must export pickSameIdentityRow')
assert.equal(typeof resolveProductIdentityEdit, 'function', 'productIdentity must export resolveProductIdentityEdit')
assert.equal(productsShareExactIdentity(
  { name: '  Dior  Lip Glow ', barcode: '003614274226546' },
  { name: 'dior lip glow', barcode: '3614274226546' },
), true, 'exact normalized name plus folded barcode is one identity')
assert.equal(productsShareExactIdentity(
  { name: 'Dior Lip Glow', barcode: '3614274226546' },
  { name: 'Dior Lip Glow', barcode: '3614274226547' },
), false, 'a different barcode is never merge compatible')
assert.equal(canonicalProductBarcode([
  { id: 1, barcode: '003614274226546' },
  { id: 2, barcode: '03614274226546' },
  { id: 3, barcode: '3614274226546' },
]), '3614274226546', 'the displayed barcode converges on the clean spelling')
assert.equal(canonicalProductBarcode([
  { id: 1, barcode: '003614274226546' },
  { id: 2, barcode: '03614274226546' },
]), '3614274226546', 'the display removes equivalent leading zeroes even when no row was already clean')

// ---- 1. The guard's SQL against the real schema, then the real comparison ----
// Sep 15 2026: the query grew a live_stock_quantity subquery (feeds
// pickSameIdentityRow's wildcard-attachment ranking when this name group
// already holds 2+ distinct real barcodes and the incoming one is broken),
// so it is no longer the plain "SELECT id, name, barcode, ..." shape.
const sqlMatch = identitySource.match(/`\s*\n\s*(SELECT p\.id, p\.name, p\.barcode, p\.cost_price_usd, p\.cost_price_khr,[\s\S]*?ORDER BY p\.id ASC)\s*\n\s*`/)
assert.ok(sqlMatch, 'lib/productIdentity.ts contains the identity-guard query')
assert.ok(!/ROUND\(COALESCE\(cost_price_usd/.test(sqlMatch[1]),
  'cost must NOT be part of the identity guard any more -- it stopped being identity on Sep 4 2026')

const sqlite = new Database(':memory:')
for (const migration of loadAll()) sqlite.exec(migration)
assert.throws(() => sqlite.prepare("INSERT INTO products(name) VALUES('unadmitted guard control')").run(), /stock_transaction_required/)
seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO products (id, name, barcode, cost_price_usd, cost_price_khr, is_active) VALUES
  (1, 'Dior Lip Glow 001', '3348901', 5.25, 0, 1),
  (2, 'Dior Lip Glow 001', '9999999', 5.25, 0, 1),
  (3, 'Retired Twin', '3348901', 5.25, 0, 0),
  (4, 'No  Barcode', NULL, 2, 0, 1),
  (5, 'Zero Twin', '3614274226546', 5, 0, 1),
  (6, 'Short Code', '0012', 1, 0, 1),
  (7, 'Placeholder', '0', 1, 0, 1)`).run())

// Exactly what the route does: narrow in SQL, compare with the shared fold.
const run = (name, barcode, excludeId) => pickSameIdentityRow(
  sqlite.prepare(sqlMatch[1]).all({
    nameKeys: JSON.stringify([String(name).trim().replace(/\s+/g, ' ').toLowerCase()]),
    barcode: String(barcode ?? '').trim(),
    excludeId,
  }).filter((row) => row.name.trim().replace(/\s+/g, ' ').toLowerCase() === String(name).trim().replace(/\s+/g, ' ').toLowerCase()),
  barcode,
)

assert.equal(run('Dior Lip Glow 001', '3348901', null)?.id, 1, 'same name + barcode finds the twin')
assert.equal(run('  dior  lip glow 001 ', '3348901', null)?.id, 1, 'name compare is case/whitespace-insensitive')
// DISCRIMINATING (this file previously asserted `undefined` for a differing
// cost): cost is no longer identity, so a second row for the same article
// bought at a second price is a duplicate the form must refuse, not a
// legitimate child row. The caller passes no cost at all any more.
assert.equal(run('Dior Lip Glow 001', '3348901', null)?.cost_price_usd, 5.25,
  'a different cost no longer forks a child row -- the twin is still found')
// DISCRIMINATING: the leading-zero twin. Pre-fix the SQL compared the raw
// barcode, so the form minted exactly the pairs N15 exists to clean up.
assert.equal(run('Zero Twin', '03614274226546', null)?.id, 5, 'a leading zero is not a different barcode')
assert.equal(run('Zero Twin', '003614274226546', null)?.id, 5, 'the fold is idempotent, so a double zero is caught too')
// NEGATIVE CONTROLS: nothing but a leading zero folds -- when BOTH sides are
// REAL barcodes, that is. '1234567' (7 digits) is real and differs from the
// row's real code, so it stays a legitimate child row.
assert.equal(run('Dior Lip Glow 001', '1234567', null), null, 'different REAL barcode is a legitimate child row')
// Wildcard-aware (Sep 15 2026 ruling): '0012' (4 digits) and '12' (2 digits)
// are BOTH below MIN_REAL_BARCODE_DIGITS -- two broken barcodes of the same
// name wildcard together instead of staying two "different" short codes.
assert.equal(run('Short Code', '12', null)?.id, 6, "a 2-digit incoming code wildcards onto the row's own broken '0012' -- both are broken, not two different short codes")
// '0' is all-zeros (never real, isRealBarcode's own "not all zeros" clause)
// and '' is empty -- both broken, so they wildcard together too ("if both is
// empty merge into one empty" reads the same for the all-zeros placeholder).
assert.equal(run('Placeholder', '', null)?.id, 7, "the placeholder '0' and a blank incoming barcode are both broken -- they wildcard together")
assert.equal(run('Something Else', '3348901', null), null, 'same barcode + different name is not this rule')
assert.equal(run('Retired Twin', '3348901', null), null, 'inactive products never block')
assert.equal(run('Dior Lip Glow 001', '3348901', 1), null, 'a product never collides with itself on edit')
assert.equal(run('No Barcode', '', null)?.id, 4, 'blank barcode is still an exact detail value')

// ---- 1b. The EDIT guard asks whether the edit MOVES the row's identity ----
// DISCRIMINATING, and the reason this section exists: the guard used to run the
// lookup on every save that carried a name, barcode OR COST, and the editor
// (ProductForm.tsx / Products.tsx) posts the whole form every time. So for a
// pair that ALREADY shares an identity -- a pre-existing leading-zero twin, or
// the cost-forked siblings the Sep-4 ruling folded into one identity -- the
// lookup was a permanent yes and every ordinary save of either row came back
// 409 "Merge into it instead". For a cost-outlier pair that deadlocked outright:
// the merge tool refuses ("correct whichever figure is wrong, then merge") and
// the edit that would correct the figure was refused too.
//
// The rows below are a real twin pair (same name, '0601'/'601') and a real
// cost-forked pair (same name, same barcode, different cost).
seedStockFixture(sqlite, () => sqlite.prepare(`INSERT INTO products (id, name, barcode, cost_price_usd, cost_price_khr, is_active) VALUES
  (10, 'Mac Lipstick 601', '0601', 6, 0, 1),
  (11, 'Mac Lipstick 601', '601', 9, 0, 1),
  (12, 'Fork Cost', '778899', 3, 0, 1),
  (13, 'Fork Cost', '778899', 12, 0, 1)`).run())

// The route, reproduced exactly: resolve the edit, and only look for a twin
// when the resolution says the identity moved.
const edit = (currentId, body) => {
  const current = sqlite.prepare('SELECT name, barcode FROM products WHERE id = ?').get(currentId)
  const resolved = resolveProductIdentityEdit(current, body)
  if (!resolved.changesIdentity) return { queried: false, duplicate: null }
  return { queried: true, duplicate: run(resolved.nextName, resolved.nextBarcode, currentId) }
}

// The whole form, unchanged identity, new selling price / cost / image.
const wholeForm = (extra) => ({ name: 'Mac Lipstick 601', barcode: '0601', ...extra })
assert.equal(edit(10, wholeForm({ selling_price_usd: 21 })).queried, false,
  'editing the selling price on one row of an EXISTING twin pair must not even ask')
assert.equal(edit(10, wholeForm({ cost_price_usd: 7.5 })).queried, false,
  'cost is not identity, so correcting a cost-outlier figure must not be refused')
assert.equal(edit(10, wholeForm({ image_path: '/img/601.jpg' })).queried, false,
  'an image edit on a twin row is not an identity change')
assert.equal(edit(13, { name: 'Fork Cost', barcode: '778899', cost_price_usd: 3 }).queried, false,
  'the cost-forked sibling can be corrected -- otherwise edit and merge deadlock')
assert.equal(edit(11, { cost_price_usd: 4 }).queried, false, 'a cost-only body never reaches the lookup')
// ...and the rule it must still enforce: moving ONTO another row's identity.
const renamed = edit(2, { name: 'Dior Lip Glow 001', barcode: '3348901' })
assert.equal(renamed.queried, true, 're-barcoding into another row IS an identity change')
assert.equal(renamed.duplicate?.id, 1, 'and the twin it would create is refused')
const zeroPadded = edit(2, { name: 'Dior Lip Glow 001', barcode: '03348901' })
assert.equal(zeroPadded.queried, true, 'a folded-equal barcode still moves this row off 9999999')
assert.equal(zeroPadded.duplicate?.id, 1, 'a leading zero does not buy a way past the guard')
const renamedIntoTwin = edit(12, { name: 'Mac Lipstick 601', barcode: '601' })
assert.equal(renamedIntoTwin.queried, true, 'renaming into an existing name+barcode is judged')
assert.ok(renamedIntoTwin.duplicate, 'and refused')
// Whitespace/case-only edits are not identity changes either.
assert.equal(edit(10, { name: '  Mac   Lipstick 601 ', barcode: '0601' }).queried, false,
  'the key is the NORMALIZED name, so re-spacing is not a move')
assert.equal(edit(10, { name: 'Mac Lipstick 601', barcode: '00601' }).queried, false,
  'and the FOLDED barcode, so adding a zero to your own code is not a move')

// POSITIVE CONTROL: the fixtures above are only meaningful if the OLD rule
// actually answers differently on them -- a test whose cases both rules pass is
// indistinguishable from a broken one. This is the pre-fix decision, written out
// (query whenever the body carries name, barcode OR cost), and it must 409 the
// very saves the assertions above let through.
const preFixEdit = (currentId, body) => {
  if (body.name === undefined && body.barcode === undefined
    && body.cost_price_usd === undefined && body.cost_price_khr === undefined) return null
  const current = sqlite.prepare('SELECT name, barcode FROM products WHERE id = ?').get(currentId)
  const nextName = body.name !== undefined ? String(body.name || '').trim() : String(current?.name || '')
  const nextBarcode = body.barcode !== undefined ? body.barcode : current?.barcode
  return run(nextName, nextBarcode, currentId)
}
assert.ok(preFixEdit(10, wholeForm({ selling_price_usd: 21 })), 'control: the old rule 409d a price edit on a twin')
assert.ok(preFixEdit(10, wholeForm({ cost_price_usd: 7.5 })), 'control: the old rule 409d the cost correction')
assert.ok(preFixEdit(13, { name: 'Fork Cost', barcode: '778899', cost_price_usd: 3 }),
  'control: the old rule 409d the cost-forked sibling, deadlocking it against the merge tool')
assert.ok(preFixEdit(11, { cost_price_usd: 4 }), 'control: the old rule even queried on a cost-only body')

// ---- 2. Wiring: both routes FOLD on an identity match, never 409 -- Sep 16
// 2026 owner ruling ("barcodes leading zero... remove the zero, etc... same
// product, fold, never a prompt"). This file used to pin a 409
// 'duplicate_product' refusal here; that assertion is retired on purpose --
// see git log for this file at this revision for the reason.
const createAt = source.indexOf("app.post('/', async (c) => {")
const createGuardAt = source.indexOf('findSameProductIdentityProduct(', createAt)
const createQueueAt = source.indexOf("actionType: 'create'", createAt)
assert.ok(createAt > 0 && createGuardAt > createAt && createQueueAt > createGuardAt,
  'create: the direct (Full) identity fold is decided before the create is written')
// Owner ruling 13 Oct 2026, review is QUEUE-FIRST: a Review Required create whose name + barcode match an
// existing product is held for approval and the existing product is not changed until then. This pin used to
// assert the opposite ("the identity guard runs BEFORE maybeQueueForReview so reviewers never approve
// duplicates"): the fold ran for every tier, so a review-tier create changed the existing row at once. The fold
// is now reached only off the review tier (maybeQueueForReview's own test); approval refuses a create that would
// mint a twin (lib/reviewApply.ts, review_identity_conflict).
// Behaviour: test-al-stock-i-native.cjs I-T7-review-create-queued, I-T5-*.
assert.match(source.slice(createAt, createGuardAt + 120),
  /const duplicate = getPermissionTier\(user, 'products'\) === 'review'\s*\?\s*null\s*:\s*await findSameProductIdentityProduct\(c\.env, name, body\.barcode, null, null\)/,
  'create: a Review Required create never reaches the fold; it is queued like any other create')
assert.match(source, /findSameProductIdentityProduct\(c\.env, nextName, nextBarcode, Number\(id\), current /, 'edit: name/barcode changes are judged too')
// The edit guard's trigger, pinned at the source: it resolves the edit first and
// only queries when the identity actually moved, and cost is nowhere in it.
const editGuardAt = source.indexOf('const { nextName, nextBarcode, changesIdentity } = resolveProductIdentityEdit(current, body)')
assert.ok(editGuardAt > 0, 'edit: the guard resolves the edit through the shared helper')
const editTriggerAt = source.lastIndexOf('if (body.name !== undefined', editGuardAt)
const editTrigger = source.slice(editTriggerAt, editGuardAt)
assert.ok(!/cost_price_(usd|khr)/.test(editTrigger),
  'edit: cost stopped being identity on Sep 4 2026, so a cost change must not trigger the duplicate lookup')
const editLookupAt = source.indexOf('findSameProductIdentityProduct(c.env, nextName, nextBarcode, Number(id), current ', editGuardAt)
assert.match(source.slice(editGuardAt, editLookupAt), /if \(changesIdentity\) \{/,
  'edit: the lookup runs ONLY when the edit moves the row onto a different identity')
assert.match(identitySource, /return pickSameIdentityRow\(named\.filter\(\(row\) => !keptApart\(self, row\)\), barcode\)/, 'the guard compares through the shared fold, not a local one')
assert.match(source, /return findSameIdentityProduct\(getDb\(env\), name, barcode, excludeId, self\)/,
  'the route delegates to the one lookup the review applier also uses (lib/reviewApply.ts)')
// DISCRIMINATING (Sep 16 2026, N-P10-5): an identity match on create now
// folds into the existing row (foldCreateIntoExisting) and returns 200 --
// it must NOT hit the merge-duplicates 409 refusal any more.
assert.match(source, /foldCreateIntoExisting\(c\.env, user, duplicate, name, body, user,/,
  'create: an identity match folds into the existing row instead of refusing')
// The helper moved to lib/createFold.ts (13 Oct 2026) so the review applier folds a queued create the same way.
const createFoldSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'createFold.ts'), 'utf8')
assert.ok(createFoldSource.includes('export async function foldCreateIntoExisting('), 'create: the fold helper exists')
assert.match(source, /import \{ foldCreateIntoExisting, foldCreateWithStockInResponse, foldStockInPermissionRefusal, startingStockFingerprint \} from '\.\.\/lib\/createFold'/,
  'create: the route folds through the shared helper')
assert.ok(!/return c\.json\(\{[\s\S]{0,400}code: 'duplicate_product'/.test(source.slice(createAt, createQueueAt)),
  'create: the identity branch no longer returns a duplicate_product refusal')
// DISCRIMINATING: the edit path folds THIS row into the other identity via
// foldDuplicateProductInto (the one merge path, transfer-aware and
// undo-evidenced) instead of refusing with 409 duplicate_product.
assert.match(source.slice(editGuardAt, editGuardAt + 6000), /foldDuplicateProductInto\(/,
  'edit: an identity move folds this row into the target via the shared merge path')
assert.ok(!/error: `"\$\{duplicate\.name\}" already exists with this barcode — same name \+ barcode is the same product \(a leading zero is not a different barcode\)\. Merge into it instead of creating a twin\.`/.test(source),
  'edit: the old 409 refusal text is gone')
assert.ok(!/confirm_duplicate/.test(source), 'no override flag: the identity rule is absolute on this path')

console.log('test-product-identity-guard-pure: all checks passed')
