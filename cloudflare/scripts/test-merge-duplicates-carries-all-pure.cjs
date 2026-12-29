// Source lock-in: merging a duplicate product must carry EVERYTHING it owns
// onto the canonical row, not just the parts someone remembered.
//
// /api/products/merge-duplicates already moved branch_stock, wrote
// inventory_movements, and either re-pointed or folded product_batches --
// but it never touched product_images or image_path. The duplicate was then
// deactivated, so any photo it carried that the canonical did not simply
// disappeared from the catalog. Silent, irreversible, and a direct breach of
// the standing rule that images follow a product through a rename or regroup.
//
// This is a source-level check because the merge is a long sequence of
// statements inside a route handler batched against D1; asserting on the
// generated statement set is what actually pins "nothing was forgotten".
// Each assertion names the table so a future edit that drops one fails here
// with the reason rather than shipping quietly.
//
// Run: node scripts/test-merge-duplicates-carries-all-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const routeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'products.ts'), 'utf8')
const snapshotSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'productMergeSnapshot.ts'), 'utf8')

// The whole per-duplicate fold now lives in the shared helper
// foldDuplicateProductInto (used by both POST /merge-duplicates and
// POST /possible-duplicates/merge), so the assertions scope to the helper
// body up to its audit call. Scoping keeps them from being satisfied by an
// unrelated mention of the same table elsewhere in this large file.
const mergeStart = routeSrc.indexOf('async function foldDuplicateProductInto')
assert.ok(mergeStart > 0, 'foldDuplicateProductInto not found -- update this test')
const mergeEnd = routeSrc.indexOf("'merge_duplicate'", mergeStart)
assert.ok(mergeEnd > mergeStart, 'merge audit call not found -- update this test')
const mergeBlock = routeSrc.slice(mergeStart, mergeEnd)

let passed = 0
function check(name, fn) {
  try {
    fn()
    console.log('PASS', name)
    passed++
  } catch (e) {
    console.log('FAIL', name, '-', e.message)
    process.exitCode = 1
  }
}

check('the merge carries branch_stock onto the canonical row', () => {
  assert.ok(/INSERT INTO branch_stock[\s\S]*?ON CONFLICT\(product_id, branch_id\) DO UPDATE SET quantity = quantity \+ excluded\.quantity/.test(mergeBlock))
  assert.ok(/DELETE FROM branch_stock WHERE product_id = @id/.test(mergeBlock), 'the duplicate\'s own branch_stock must be cleared')
})

check('the merge records inventory_movements for the transferred quantity', () => {
  assert.ok(/INSERT INTO inventory_movements/.test(mergeBlock))
})

check('the merge re-points or folds product_batches', () => {
  assert.ok(/repointLotsStatement\(canonicalId/.test(mergeBlock) && /UPDATE product_batches SET variant_product_id = @canonicalId/.test(routeSrc),
    'non-colliding batches must move to the canonical product (in chunks, one statement per chunk)')
  // Set-based (16 Nov 2026): the fold block collects the lots and mergeFoldStatements() writes one upsert for all of them.
  assert.ok(/mergeFoldStatements\(foldLots, foldStock, foldLotMetadata\)/.test(mergeBlock), 'the fold block hands its folded lots to the set-based writer (no product argument: the lines are selected by batch_id alone, which idx_sale_items_batch_id_partial serves)')
  assert.ok(/INSERT INTO branch_batch_stock[\s\S]*?quantity = quantity \+ excluded\.quantity/.test(routeSrc), 'colliding batches must fold their per-branch stock in')
})

check('the merge carries product_images onto the canonical row (the bug this test exists for)', () => {
  assert.ok(
    /INSERT INTO product_images \(product_id, image_path, sort_order\) VALUES \(@canonicalId/.test(mergeBlock),
    'the duplicate\'s gallery images must be moved to the canonical product, not orphaned on a deactivated row',
  )
  assert.ok(
    /DELETE FROM product_images WHERE product_id = @id/.test(mergeBlock),
    'the duplicate\'s own gallery rows must be cleared once moved',
  )
})

check('the merge lets the canonical adopt the duplicate primary image only when it has none', () => {
  assert.ok(
    /UPDATE products SET image_path = COALESCE\(NULLIF\(image_path, ''\), @dupImagePath\)/.test(mergeBlock),
    'a merge may only ever ADD imagery -- never replace the canonical\'s existing primary image',
  )
})

check('moved images are deduped by path rather than blindly copied', () => {
  assert.ok(/canonicalImagePaths\.has\(imagePath\)/.test(mergeBlock), 'two duplicates of one product commonly reference the same stored object')
})

check('the merge deactivates the duplicate only after everything is carried over', () => {
  const deactivateAt = mergeBlock.indexOf("UPDATE products SET is_active = 0")
  const imagesAt = mergeBlock.indexOf('INSERT INTO product_images')
  assert.ok(deactivateAt > 0, 'the duplicate must end up deactivated')
  assert.ok(imagesAt > 0 && imagesAt < deactivateAt, 'images must be moved before the duplicate is deactivated')
})

check('the merge carries the highest selling and WHOLESALE prices onto the keeper', () => {
  assert.ok(/economicsOverride\) \?\? resolveProductMergeEconomics\(\[canonicalBefore, dupPricing\]\)/.test(mergeBlock), 'price resolution must compare both rows through the merge economics kernel')
  assert.ok(/selling_price_usd = @sellingUsd/.test(mergeBlock), 'highest USD selling price must be written to the keeper')
  // The discounted tier lives in wholesale_price_* since migration 0111.
  // While this path still named special_price_* the merge resolved max(0, 0)
  // and the folded-away duplicate's wholesale price left the catalogue with
  // its row -- silently, with no error and no failing test anywhere.
  assert.ok(/wholesale_price_usd = @wholesaleUsd/.test(mergeBlock), 'highest USD wholesale price must be written to the keeper')
  assert.ok(/wholesale_price_khr = @wholesaleKhr/.test(mergeBlock), 'and the KHR half of the same tier')
  assert.ok(!/special_price_(usd|khr) = @/.test(mergeBlock), 'the retired special_price_* pair must never be written by a merge again')
  assert.ok(/wholesale_price_usd, wholesale_price_khr/.test(snapshotSrc), 'the batched pricing SELECTs must read the wholesale columns, not the zeroed pair')
  assert.ok(/keeperPricingBefore:/.test(routeSrc), 'the keeper price before-image must be captured so undo is exact')
})

check('the audit entry reports what was moved, including images', () => {
  const auditBlock = mergeBlock.slice(mergeBlock.indexOf('const auditDetails'))
  assert.ok(/batchesMoved:/.test(auditBlock))
  assert.ok(/imagesMoved:/.test(auditBlock), 'a merge that moved imagery must say so rather than doing it invisibly')
  assert.ok(/stockDisposition,/.test(auditBlock), 'the audit must say WHICH answer was given for the discarded row\'s stock')
  assert.ok(/priceChanges: priceChangesForAudit/.test(auditBlock),
    'a merge adopts the higher selling/special price, so a price it moved must be recorded, not applied invisibly')
  assert.ok(/returnsReparented,/.test(auditBlock))
})

check('the merge carries the discarded row\'s RETURNS, not just its sales', () => {
  // The gap this check exists for: return_items.product_id kept pointing at a
  // row the merge had just deactivated, so a refund of a merged-away twin
  // dropped out of the survivor's history entirely.
  const appliersSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'undoAppliers.ts'), 'utf8')
  const listStart = appliersSrc.indexOf('export const MERGE_REPARENT_TABLES')
  assert.ok(listStart > 0, 'the shared reparent list not found -- update this test')
  const list = appliersSrc.slice(listStart, appliersSrc.indexOf(']', listStart))
  for (const table of [
    'sale_items', 'return_items', 'return_replacement_items', 'inventory_movements',
    'damaged_stock_lots', 'stock_transfers', 'rfid_tags', 'rfid_events', 'rfid_session_items', 'promotions',
  ]) {
    assert.ok(new RegExp(`table: '${table}'`).test(list), `${table} must be relinked onto the survivor, never orphaned`)
  }
  assert.ok(/readProductMergeCaseSnapshot\(db, canonicalId, dup\.id, MERGE_REPARENT_TABLES\)/.test(mergeBlock),
    'the fold must pass the ONE shared reparent list into the batched snapshot helper')
  const start = mergeBlock.indexOf('const reparentedByTable = snapshot.reparentedByTable')
  const end = mergeBlock.indexOf('// Keep the denormalized', start)
  assert.ok(start >= 0 && end > start, 'the shared reparent planner is present')
  const plan = new Function('snapshot', 'canonicalId', 'dup', 'statements', mergeBlock.slice(start, end))
  const reparentedByTable = ['sale_items', 'return_items', 'return_replacement_items'].map((table, index) => ({
    table, column: 'product_id', ids: [10 + index, 20 + index],
  }))
  const statements = []
  plan({ reparentedByTable }, 7, { id: 9 }, statements)
  assert.deepEqual(statements, reparentedByTable.map(({ table, column }) => ({
    sql: `UPDATE ${table} SET ${column} = @canonicalId WHERE ${column} = @dupId`,
    params: { canonicalId: 7, dupId: 9 },
  })), 'sale links alone are insufficient; both kinds of return must follow the discarded product')
  assert.ok(/reparentedByTable,/.test(routeSrc), 'undo cannot put back a link the reversal never recorded')
})

check('the merge carries the links that are NOT integer product FKs', () => {
  // The walk above can only see INTEGER columns named *product_id, and the
  // migration sweep that keeps its list honest sweeps for exactly that shape.
  // Two live links have neither shape, and both were being orphaned:
  //   * promotion_rules.product_ids -- a JSON id ARRAY in a TEXT column.
  //     ruleAppliesToProduct does product_ids.includes(product.id), so a rule
  //     scoped to the discarded row stopped applying to anything at all the
  //     moment the fold deactivated it: the discount left the catalogue.
  //   * products.parent_id -- a product FK not named *product_id, on products
  //     itself. A child variant was left rooted on the deactivated parent.
  assert.ok(/SELECT id, product_ids FROM promotion_rules/.test(snapshotSrc),
    'the batched snapshot must read the promotion scopes the fold might have to rewrite')
  assert.ok(/UPDATE promotion_rules SET product_ids = @ids/.test(mergeBlock),
    'a promotion rule scoped to the discarded row must follow it onto the survivor')
  assert.ok(/promotionRulesBefore\.push\(/.test(mergeBlock) && /promotionRulesBefore,/.test(routeSrc),
    'undo must be able to restore the scope list exactly, so the previous array is recorded')
  assert.ok(/UPDATE products SET parent_id = @canonicalId/.test(mergeBlock),
    'children of the discarded row must be reparented onto the survivor')
  assert.ok(/id != @canonicalId/.test(mergeBlock),
    'and the keeper must never be made its own parent')
  assert.ok(/reparentedChildProductIds,/.test(routeSrc), 'undo must be able to put the children back')
  const appliersSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'undoAppliers.ts'), 'utf8')
  assert.ok(/UPDATE promotion_rules SET product_ids = @ids/.test(appliersSrc),
    'the undo applier must restore the scope list, not merely record it')
  assert.ok(/UPDATE products SET parent_id = @dupId/.test(appliersSrc),
    'the undo applier must put the children back on the discarded row')
})

check('a WRITE-OFF zeroes the lots in place and leaves a balancing ledger line', () => {
  assert.ok(/const writeOffStock = stockDisposition === 'write_off'/.test(mergeBlock))
  assert.ok(/'write_off', gone\.quantity, gone\.cost/.test(mergeBlock), 'the write-off must post a removal movement, not just delete stock')
  assert.ok(/'adjustment', @quantity, NULL, NULL, NULL, NULL, @reason/.test(mergeBlock) && /quantity: -qty/.test(mergeBlock), 'the redo of a merge from before the reason posts its negative line')
  assert.ok(/const writeOffText = `\$\{removal \? `\$\{removal\.note\} -- ` : ''\}\$\{writeOffReason\(dup, `\$\{mergeContext\}/.test(mergeBlock), 'the ledger line must say why the stock left, in the words of the person first')
  assert.equal(mergeBlock.match(/reason: writeOffText/g)?.length, 2, 'every write-off row carries that text')
  assert.ok(/DELETE FROM branch_batch_stock WHERE batch_id = @id/.test(mergeBlock), 'the written-off lots must be emptied')
  assert.ok(/writtenOffBatches\.push\(/.test(mergeBlock), 'undo must be able to bring the written-off lots back')
  // The RECON lots in production stored TEXT in this INTEGER column; the
  // write-off path must not add to that, so it writes no batch_number at all.
  const writeOffBlock = mergeBlock.slice(mergeBlock.indexOf('if (writeOffStock) {', mergeBlock.indexOf('for (const batchRow of dupBatchRows)')))
  const writeOffBody = writeOffBlock.slice(0, writeOffBlock.indexOf('continue'))
  assert.ok(!/batch_number\s*=\s*@/.test(writeOffBody),
    'the write-off path must never write batch_number -- production already carries TEXT values in that INTEGER column')
  assert.ok(/batchNumber: batchRow\.batch_number == null \? null : Number\(batchRow\.batch_number\)/.test(writeOffBody),
    'the batch number it merely REPORTS must still be coerced to a number, so a legacy TEXT lot is not echoed back as text')
  assert.ok(/number: nextCanonicalBatchNumber/.test(mergeBlock) && /CAST\(json_extract\(value, '\$\.number'\) AS INTEGER\)/.test(routeSrc),
    'the merge path must renumber from its own integer counter, never copy a possibly-TEXT value across')
})

check('both merge endpoints route through the ONE shared fold helper -- they can never drift', () => {
  const bulkRouteAt = routeSrc.indexOf("app.post('/merge-duplicates'")
  const bulkFoldAt = routeSrc.indexOf('const result = await foldDuplicateProductInto(', bulkRouteAt)
  assert.ok(bulkFoldAt > bulkRouteAt,
    'POST /merge-duplicates must fold via the shared helper')
  assert.ok(routeSrc.indexOf('let groupBlocker', bulkRouteAt) < bulkFoldAt,
    'known blockers must quarantine the complete group before the first fold')
  const pairRouteAt = routeSrc.indexOf("app.post('/possible-duplicates/merge'")
  assert.ok(pairRouteAt > 0, 'the one-pair review merge route must exist')
  assert.ok(routeSrc.indexOf('foldDuplicateProductInto(', pairRouteAt) > pairRouteAt, 'POST /possible-duplicates/merge must fold via the shared helper')
})

function reviewMergeGuards(source) {
  const file = ts.createSourceFile('products.ts', source, ts.ScriptTarget.Latest, true)
  const route = file.statements.find((statement) => ts.isExpressionStatement(statement)
    && ts.isCallExpression(statement.expression)
    && statement.expression.expression.getText(file) === 'app.post'
    && ts.isStringLiteral(statement.expression.arguments[0])
    && statement.expression.arguments[0].text === '/possible-duplicates/merge')
  assert.ok(route, 'the review merge route must exist')
  const body = route.expression.arguments[1].body
  assert.ok(ts.isBlock(body), 'the review merge handler must have a block body')
  // Locate the actual top-level guards, without an arbitrary character limit
  // or a match satisfied by a different route/comment. N1's exact receipt
  // replay legitimately answers200 before the inactive-row guard; a new
  // unrelated request must still refuse instead of folding an inactive row.
  const guardFor = (field) => body.statements.find((statement) => ts.isIfStatement(statement)
    && statement.expression.getText(file).includes(`keeper.${field}`)
    && statement.expression.getText(file).includes(`dup.${field}`))
  const inactive = guardFor('is_active')
  const group = guardFor('is_group')
  assert.ok(inactive, 'the ordinary inactive-product guard must exist')
  assert.ok(group, 'the group-product guard must exist')
  let fold
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'foldDuplicateProductInto') fold = node
    ts.forEachChild(node, visit)
  }
  visit(body)
  assert.ok(fold, 'the review route must reach the shared fold')
  assert.ok(inactive.end < fold.pos && group.end < fold.pos, 'both guards must run before the shared fold')
  const replay = body.statements.find((statement) => ts.isIfStatement(statement) && statement.expression.getText(file) === 'resolveReplay')
  assert.ok(replay && replay.end < inactive.getStart(file), 'exact operation replay must precede the ordinary inactive guard')
  assert.match(replay.getText(file), /replayed: true/, 'the exact replay branch must answer from the completed merge')
  const run = (guard, keeper, dup) => new Function('keeper', 'dup', 'c', `${guard.getText(file)}; return null`)(
    keeper, dup, { json: (body, status = 200) => ({ body, status }) },
  )
  for (const [keeperActive, duplicateActive] of [[1, 1], [0, 1], [1, 0], [0, 0]]) {
    const result = run(inactive, { is_active: keeperActive }, { is_active: duplicateActive })
    if (keeperActive && duplicateActive) assert.equal(result, null, 'active products must reach further validation')
    else {
      assert.equal(result?.status, 409, 'either inactive product must refuse an ordinary merge')
      assert.equal(result.body.code, 'product_merge_inactive')
    }
  }
  for (const [keeperGroup, duplicateGroup] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const result = run(group, { is_group: keeperGroup }, { is_group: duplicateGroup })
    if (!keeperGroup && !duplicateGroup) assert.equal(result, null, 'ordinary products must reach further validation')
    else assert.equal(result?.status, 400, 'either group product must refuse a merge')
  }
  return { file, inactive, group }
}

check('the review merge refuses inactive or group rows after exact replay and recomputes the keeper stock cache', () => {
  reviewMergeGuards(routeSrc)
  assert.ok(/stock_quantity=\(SELECT COALESCE\(SUM\(quantity\),0\) FROM branch_stock/.test(mergeBlock), 'the shared fold must recompute the keeper\'s denormalized stock cache')
})

check('NEGATIVE CONTROLS: missing or weakened inactive/group guards cannot satisfy the review checks', () => {
  const { file, inactive, group } = reviewMergeGuards(routeSrc)
  const withoutInactive = routeSrc.slice(0, inactive.getStart(file)) + routeSrc.slice(inactive.end)
  assert.throws(() => reviewMergeGuards(withoutInactive), /ordinary inactive-product guard must exist/)
  for (const guard of [inactive, group]) {
    const expression = guard.expression.getText(file)
    assert.ok(expression.includes('||'), 'negative control must change the actual either-product condition')
    const weakened = routeSrc.slice(0, guard.expression.getStart(file)) + expression.replace('||', '&&') + routeSrc.slice(guard.expression.end)
    assert.throws(() => reviewMergeGuards(weakened), /either (inactive|group) product must refuse/)
  }
})

console.log(`\n${passed} check(s) passed.`)
if (process.exitCode) console.log('SOME CHECKS FAILED')
