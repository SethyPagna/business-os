// Owner, 5 Oct 2026: the Employee default on Products is product-information edits
// and image upload, WITHOUT cost price and (evening revision) WITHOUT changing a product's
// default selling or wholesale price (the products:price action; they adjust a price per sale in the POS cart).
// Every employee product edit leaves an audit Record AND sends a concise bilingual Telegram alert; the
// Telegram transport is a stub here, so this test never reaches the network. Runs the REAL products routes (harness of
// test-product-resolve-choices-native.cjs) as a user holding exactly the seeded
// Employee role (coreDataInvariants DEFAULT_ROLE_PERMISSIONS.employee, read from the
// source, not copied), and as the other roles the shop runs.
//
//   allowed  PUT a product's information (name, category) passes the permission gate
//   refused  default price change -> 403 product_price_edit_required; an unchanged price is not a change
//            cost price write -> 403 product_cost_edit_required; add, delete, bulk
//            delete, variant, merge, dismiss, zero-quantity cleanup, lookups, rename
//            brand, and the catalog-wide bulk price adjust -> 403
//
// MUTANT=<name> compiles ONE deliberate defect into routes/products.ts (the 'role matrix (PERM-UI)' check must go red):
//   delete-gate-dropped, bulk-delete-ignores-delete, bulk-delete-reads-delete, variant-gate-dropped, edit-gate-dropped.
//
// Run (from cloudflare/scripts): node test-employee-products-default-native.cjs
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const harnessBase = fs.readFileSync(path.join(__dirname, 'test-product-resolve-choices-native.cjs'), 'utf8').split('async function main() {')[0]
const rawD1Binding = `
const rawD1 = {
  prepare(sql) {
    return {
      sql, params: [],
      bind(...params) { this.params = params; return this },
      async first() { return state.native.prepare(sql).get(this.params) ?? null },
      async all() { return { success: true, results: state.native.prepare(sql).all(this.params) } },
      async run() { return state.native.prepare(sql).run(this.params) },
    }
  },
  async batch(statements) {
    const results = await state.native.batch(statements)
    assert.equal(state.native.db.prepare("SELECT COUNT(*) AS n FROM system_flags WHERE key='stock_transaction_permit'").get().n, 0)
    return results
  },
}
`
// The route also writes an audit row with the changed fields; the harness audit stub has none, so add the shape.
// The route needs the REAL money-plan code (the price gate reads the plan), the real alert formatter, and a Telegram stub that
// records instead of sending. changedFields is a plain key diff (the audit library is not under test here).
const harness = harnessBase
  .replace('const adapter = {', rawD1Binding + '\nconst adapter = {')
  .replace('{ DB: {}, PLAN_TIER: state.tier }', '{ DB: rawD1, PLAN_TIER: state.tier }')
  .replace("const undoAppliers = load('lib/undoAppliers.ts', {", "const costReview = load('lib/productCostReview.ts', { './catalogCostRecompute': catalogCost })\nconst undoAppliers = load('lib/undoAppliers.ts', {\n  './productCostReview': costReview,")
  .replace("  '../lib/catalogCostRecompute': catalogCost,", "  '../lib/catalogCostRecompute': catalogCost,\n  '../lib/productCostReview': costReview,")
  .replace("  '../lib/cache':", "  '../lib/reviewGate': { maybeQueueForReview: async () => null },\n  '../lib/conflictControl': { getExpectedUpdatedAt: () => null, assertUpdatedAtMatch: () => {}, writeConflictResponse: () => null, WriteConflictError: class extends Error {} },\n  '../lib/telegram': { sendTelegramEvent: async (_env, event) => { TELEGRAM.push(event) } },\n  '../lib/productEditAlert': load('lib/productEditAlert.ts'),\n  '../lib/productWrites': load('lib/productWrites.ts', { './db': { getDb: () => adapter }, './moneyPrecision': moneyPrecision, './catalogCostRecompute': catalogCost }),\n  '../lib/cache':")
  .replace("const noAudit = { audit: async () => {} }", "const TELEGRAM = []\nconst AUDITS = []\nconst plainDiff = (before, after) => { const b = {}; const a = {}; for (const key of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) { if (['updated_at', 'id'].includes(key) || JSON.stringify((before || {})[key]) === JSON.stringify((after || {})[key])) continue; b[key] = (before || {})[key]; a[key] = (after || {})[key] } return Object.keys(a).length ? { before: b, after: a } : null }\nconst noAudit = { audit: async (...args) => { AUDITS.push(args) }, changedFields: plainDiff, isSecretShapedAuditKey: (key) => /token|secret|password/i.test(key) }")
if (!harness.includes('maybeQueueForReview') || !harness.includes('plainDiff') || !harness.includes('productEditAlert')) throw new Error('the harness override anchors moved')
const checks = `
async function main() {
  const coreSource = fs.readFileSync(path.join(SRC, 'lib/roleDefaults.ts'), 'utf8').split(String.fromCharCode(13, 10)).join(String.fromCharCode(10))
  const start = coreSource.indexOf('const DEFAULT_ROLE_PERMISSIONS')
  const open = coreSource.indexOf('= {', start) + 2
  const end = coreSource.indexOf('\\n}\\n', open) + 2
  const SEED = new Function('return ' + coreSource.slice(open, end))()
  assert.ok(SEED.employee && SEED.admin, 'seed read from coreDataInvariants.ts')
  const asRole = (id, role, own = {}) => ({ id, username: role, name: role, role_code: role, role_permissions: JSON.stringify(SEED[role] || {}), permissions: JSON.stringify(own) })
  const EMPLOYEE_USER = asRole(21, 'employee')
  const MANAGER_USER = asRole(22, 'manager', { products: true })
  const EMPLOYEE_WITH_COST = asRole(23, 'employee', { product_cost_view: true, product_cost_edit: true })
  const DENIED = 'You do not have permission to perform this action'

  await check('the seeded Employee holds exactly View, Edit and Image on Products and neither cost grant', async () => {
    assert.equal(SEED.employee.products, true)
    assert.equal(SEED.employee.product_cost_view, false)
    assert.equal(SEED.employee.product_cost_edit, false)
    const tier = (action) => permissions.getActionTier(EMPLOYEE_USER, 'products', action)
    for (const action of ['view', 'edit', 'image']) assert.equal(tier(action), 'full', action)
    assert.equal(SEED.employee['products:price'], false, 'the seed switches the default-price action off')
    assert.equal(SEED.employee['products:supplier'], false, 'the seed switches the supplier action off')
    assert.equal(Object.hasOwn(SEED.employee, 'inventory'), false, 'the seed gives the Employee no physical-stock writer grant')
    assert.equal(SEED.employee['products:history'], false, 'the seed switches the Products sub-pages off')
    for (const action of ['add', 'delete', 'bulk_delete', 'variant', 'import', 'import_replace_all', 'export', 'merge_duplicates', 'zero_qty_cleanup', 'manage_lookups', 'price', 'supplier', 'history']) {
      assert.equal(tier(action), 'none', action)
    }
    assert.equal(acquisitionCostAccess.canViewAcquisitionCosts(EMPLOYEE_USER), false)
    assert.equal(acquisitionCostAccess.canEditAcquisitionCosts(EMPLOYEE_USER), false)
    assert.equal(acquisitionCostAccess.canViewAcquisitionCosts(EMPLOYEE_WITH_COST), true, 'an admin can still grant cost to a named employee')
    assert.equal(acquisitionCostAccess.canViewAcquisitionCosts(MANAGER_USER), false, 'a Manager does not see cost by default either')
    assert.equal(acquisitionCostAccess.canEditAcquisitionCosts(MANAGER_USER), false)
  })

  await check('Employee default: editing product information is allowed, a cost write is refused, and nothing else is reachable', async () => {
    fresh()
    state.user = EMPLOYEE_USER
    const row = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    const edited = await request('PUT', '/api/products/' + KEEP, { name: 'Glow Serum 30ml Renewed', category: 'Skin', expected_updated_at: row.updated_at })
    assert.equal(edited.status, 200, JSON.stringify(edited.body))
    assert.notEqual(edited.body.pending, true, 'a Full-tier Edit is applied, not queued')
    const before = dump()
    const cost = await request('PUT', '/api/products/' + KEEP, { cost_price_usd: 1 })
    assert.equal(cost.status, 403, JSON.stringify(cost.body))
    assert.equal(cost.body.code, 'product_cost_edit_required')
    assert.equal(dump(), before, 'a refused cost write changes nothing')
    for (const [method, url, body] of [
      ['POST', '/api/products', { name: 'New thing', selling_price_usd: 1 }],
      ['DELETE', '/api/products/' + M1, undefined],
      ['POST', '/api/products/bulk-delete-jobs', { ids: [M1] }],
      ['POST', '/api/products/variant', {}],
      ['POST', '/api/products/possible-duplicates/merge', { keepId: KEEP, mergeId: M1, keep: true }],
      ['POST', '/api/products/merge-duplicates', {}],
      ['POST', '/api/products/possible-duplicates/dismiss', {}],
      ['POST', '/api/products/zero-quantity-delete', {}],
      ['POST', '/api/products/lookups/replace', { kind: 'brand', from: 'Glowy', to: 'Other' }],
      ['POST', '/api/products/rename-brand', { from: 'Glowy', to: 'Other' }],
      ['POST', '/api/products/bulk-price-adjust', { direction: 'increase', amount: 10, fields: ['selling_price_usd'], preview: true }],
    ]) {
      const refused = await request(method, url, body)
      assert.equal(refused.status, 403, method + ' ' + url + ' -> ' + refused.status + ' ' + JSON.stringify(refused.body))
    }
    assert.equal(dump(), before, 'every refused action left the database untouched')
  })

  await check('the default selling and wholesale price is behind products:price: a changed price is refused for the Employee, an unchanged one and a Full Products role pass', async () => {
    fresh()
    const stored = one('SELECT selling_price_usd, wholesale_price_usd, selling_price_khr, updated_at FROM products WHERE id = ?', KEEP)
    assert.ok(stored.selling_price_usd > 0 && stored.wholesale_price_usd > 0, 'the fixture row carries both prices')
    state.user = EMPLOYEE_USER
    const before = dump()
    for (const change of [{ selling_price_usd: stored.selling_price_usd + 1 }, { wholesale_price_usd: stored.wholesale_price_usd + 1 }, { wholesale_price_usd: 0, wholesale_price_khr: 0 }, { selling_price_khr: 99999 }]) {
      const refused = await request('PUT', '/api/products/' + KEEP, { name: 'Glow Serum 30ml', ...change, expected_updated_at: stored.updated_at })
      assert.equal(refused.status, 403, JSON.stringify(change) + ' ' + JSON.stringify(refused.body))
      assert.equal(refused.body.code, 'product_price_edit_required')
    }
    assert.equal(dump(), before, 'a refused price change writes nothing')
    // The editor posts the whole row back: the SAME price is not a change, so information edits still save.
    const same = await request('PUT', '/api/products/' + KEEP, { name: 'Glow Serum 30ml Renewed', selling_price_usd: stored.selling_price_usd, wholesale_price_usd: stored.wholesale_price_usd, expected_updated_at: stored.updated_at })
    assert.equal(same.status, 200, JSON.stringify(same.body))
    assert.equal(one('SELECT selling_price_usd FROM products WHERE id = ?', KEEP).selling_price_usd, stored.selling_price_usd)
    // Discriminating: the same request is allowed for a Full Products role and for an administrator.
    for (const [who, price] of [[MANAGER_USER, stored.selling_price_usd + 2], [ADMIN, stored.selling_price_usd + 3]]) {
      state.user = who
      const row = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
      const done = await request('PUT', '/api/products/' + KEEP, { selling_price_usd: price, expected_updated_at: row.updated_at })
      assert.equal(done.status, 200, who.username + ' ' + JSON.stringify(done.body))
      assert.equal(one('SELECT selling_price_usd FROM products WHERE id = ?', KEEP).selling_price_usd, price)
    }
    // A role with Edit on but the price action off is refused too, wherever it comes from.
    state.user = asRole(27, 'manager', { products: true, 'products:price': false })
    const row = one('SELECT selling_price_usd, updated_at FROM products WHERE id = ?', KEEP)
    const narrowed = await request('PUT', '/api/products/' + KEEP, { selling_price_usd: row.selling_price_usd + 1, expected_updated_at: row.updated_at })
    assert.equal(narrowed.status, 403, JSON.stringify(narrowed.body))
  })

  await check('a product-level discount is a price (owner, 6 Oct 2026): a changed discount is refused for the Employee, the unchanged block the form posts back is not, and a Full Products role may change it', async () => {
    fresh()
    const D = 'discount_enabled, discount_type, discount_percent, discount_amount_usd, discount_amount_khr, discount_starts_at, discount_ends_at, discount_label, updated_at'
    const stored = one('SELECT ' + D + ' FROM products WHERE id = ?', KEEP)
    state.user = EMPLOYEE_USER
    const before = dump()
    // Every price-bearing discount column, one at a time, then the 90 percent cut from the review.
    const changes = [
      { discount_enabled: 1 }, { discount_enabled: true }, { discount_type: 'fixed' }, { discount_percent: 90 },
      { discount_amount_usd: 5 }, { discount_amount_khr: 4000 }, { discount_starts_at: '2026-10-01' }, { discount_ends_at: '2026-12-31' },
      { discount_enabled: 1, discount_type: 'percent', discount_percent: 90 },
    ]
    for (const change of changes) {
      const refused = await request('PUT', '/api/products/' + KEEP, { name: 'Glow Serum 30ml', ...change, expected_updated_at: stored.updated_at })
      assert.equal(refused.status, 403, JSON.stringify(change) + ' ' + JSON.stringify(refused.body))
      assert.equal(refused.body.code, 'product_price_edit_required')
    }
    assert.equal(dump(), before, 'a refused discount change writes nothing')
    // The editors post the WHOLE discount block back: the stored values (null as empty, 0 as false) are not a change,
    // and the label and badge colour are description, not price.
    const same = await request('PUT', '/api/products/' + KEEP, {
      name: 'Glow Serum 30ml Renewed', expected_updated_at: stored.updated_at,
      discount_enabled: Number(stored.discount_enabled || 0), discount_type: stored.discount_type || 'percent',
      discount_percent: Number(stored.discount_percent || 0), discount_amount_usd: Number(stored.discount_amount_usd || 0), discount_amount_khr: Number(stored.discount_amount_khr || 0),
      discount_starts_at: stored.discount_starts_at || null, discount_ends_at: stored.discount_ends_at || null,
      discount_label: 'New label', discount_badge_color: '#112233',
    })
    assert.equal(same.status, 200, JSON.stringify(same.body))
    // Discriminating: the same 90 percent cut is allowed for a Full Products role, an administrator, and an Employee an admin gave the price action.
    const cut = { discount_enabled: 1, discount_type: 'percent', discount_percent: 90 }
    for (const who of [MANAGER_USER, ADMIN, asRole(29, 'employee', { 'products:price': true })]) {
      state.user = who
      const row = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
      const done = await request('PUT', '/api/products/' + KEEP, { ...cut, discount_percent: 90 - (who.id % 7), expected_updated_at: row.updated_at })
      assert.equal(done.status, 200, who.username + ' ' + JSON.stringify(done.body))
    }
    // A role with Edit on but the price action off is refused whatever its source, and a discount on a NEW product is a price too.
    const noPrice = asRole(27, 'manager', { products: true, 'products:price': false })
    state.user = noPrice
    const row = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    const narrowed = await request('PUT', '/api/products/' + KEEP, { discount_percent: 12, expected_updated_at: row.updated_at })
    assert.equal(narrowed.status, 403, JSON.stringify(narrowed.body))
    for (const [url, extra] of [['/api/products', {}], ['/api/products/variant', {}]]) {
      const refused = await request('POST', url, { name: 'Discounted newcomer', selling_price_usd: 4, ...cut, ...extra })
      assert.equal(refused.status, 403, url + ' ' + JSON.stringify(refused.body))
      assert.equal(refused.body.code, 'product_price_edit_required', url)
      // The harness stubs the create itself (it may answer with an empty 409/500); only the price gate's answer matters here.
      const plain = await request('POST', url, { name: 'Plain newcomer', selling_price_usd: 4, discount_enabled: 0, discount_type: 'percent', discount_percent: 0 })
        .catch((error) => ({ status: Number(String(error.message).split(' ')[2].replace(':', '')), body: null }))
      assert.ok(plain.status > 0 && plain.status !== 403, url + ' a zero discount is not a price change: ' + plain.status)
    }
  })

  await check('the Employee reaches ONLY the main Products page: every sub-page read is refused by the Worker, a Full Products role still gets through', async () => {
    fresh()
    state.user = EMPLOYEE_USER
    const subPages = [
      ['GET', '/api/products/stock-ledger'],
      ['GET', '/api/products/stock-ledger/1/balance'],
      ['GET', '/api/products/stock-in-sessions'],
      ['GET', '/api/products/stock-in-session-lines?key=x'],
      ['GET', '/api/products/' + KEEP + '/detail-report'],
      ['GET', '/api/products/' + KEEP + '/sales-detail?mode=day&period=2026-10-01'],
      ['GET', '/api/products/' + KEEP + '/supplier-purchases?supplierKey=x'],
      ['GET', '/api/products/auto-merges/' + KEEP],
      ['GET', '/api/products/lookups/usage'],
      ['GET', '/api/products/possible-duplicates'],
      ['GET', '/api/products/merge-duplicates/preview'],
      ['GET', '/api/products/possible-duplicates/merge-preview?keepId=' + KEEP + '&mergeId=' + M1 + '&keep=1'],
      ['GET', '/api/products/zero-quantity-candidates'],
    ]
    // Only the permission answer matters here; the harness database is not built for every report query, so a
    // permitted read may answer 500, which is NOT the gate refusing (status is read without parsing the body).
    const statusOf = async (method, url, body) => {
      const init = { method, headers: { 'Content-Type': 'application/json' } }
      if (body !== undefined) init.body = JSON.stringify(body)
      planTier.__resetPlanTierCacheForTests()
      return (await app.request(url, init, { DB: {}, PLAN_TIER: state.tier }, { waitUntil: () => {}, passThroughOnException: () => {} })).status
    }
    for (const [method, url, body] of subPages) {
      assert.equal(await statusOf(method, url, body), 403, method + ' ' + url)
    }
    // (The main page itself -- list, search, filters, an information edit -- stays open: the edit checks above and below pass for this same user.)
    // Discriminating: the same sub-page reads are not refused for a Full Products role, and an explicit history-off narrows one.
    for (const [method, url, body] of subPages.slice(0, 9)) {
      state.user = MANAGER_USER
      assert.notEqual(await statusOf(method, url, body), 403, 'manager ' + method + ' ' + url)
    }
    state.user = asRole(28, 'manager', { products: true, 'products:history': false })
    for (const url of ['/api/products/stock-ledger', '/api/products/stock-in-sessions', '/api/products/' + KEEP + '/detail-report']) {
      assert.equal(await statusOf('GET', url), 403, 'history off narrows ' + url)
    }
  })

  await check('a merge by a non-admin is Recorded and announced once; an administrator merge, a refused merge and a replay send nothing', async () => {
    fresh()
    TELEGRAM.length = 0
    state.user = EMPLOYEE_USER
    const refused = await request('POST', '/api/products/possible-duplicates/merge', { keepId: KEEP, mergeId: M1, keep: true })
    assert.equal(refused.status, 403)
    assert.equal(TELEGRAM.length, 0, 'a refused merge sends no alert')
    state.user = MANAGER_USER
    const done = await request('POST', '/api/products/possible-duplicates/merge', { keepId: KEEP, mergeId: M1, keep: true })
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.equal(TELEGRAM.length, 1, 'one alert for one merge')
    assert.equal(TELEGRAM[0].type, 'products')
    assert.equal(TELEGRAM[0].heading, '🔀 Products merged')
    const names = one('SELECT (SELECT name FROM products WHERE id = ?) AS kept, (SELECT name FROM products WHERE id = ?) AS merged', KEEP, M1)
    const text = TELEGRAM[0].lines.join('|')
    assert.ok(text.includes('Product: ' + names.kept), text)
    assert.ok(text.includes('Merged: ' + names.merged), text)
    assert.match(text, /By: manager/)
    const replay = await request('POST', '/api/products/possible-duplicates/merge', { keepId: KEEP, mergeId: M1, keep: true })
    assert.ok(replay.status >= 400 || replay.body.replayed === true, 'the second request is a replay or refusal')
    assert.equal(TELEGRAM.length, 1, 'a replay or refusal sends nothing more')
    fresh()
    TELEGRAM.length = 0
    state.user = ADMIN
    assert.equal((await request('POST', '/api/products/possible-duplicates/merge', { keepId: KEEP, mergeId: M1, keep: true })).status, 200)
    assert.equal(TELEGRAM.length, 0, 'administrator merges are not announced')
  })

  await check('every non-admin product edit leaves a Record AND one concise Telegram alert; administrators and refused edits send none', async () => {
    fresh()
    TELEGRAM.length = 0
    AUDITS.length = 0
    state.user = EMPLOYEE_USER
    const row = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    const edited = await request('PUT', '/api/products/' + KEEP, { name: 'Glow Serum Alert', category: 'Alert Cat', expected_updated_at: row.updated_at })
    assert.equal(edited.status, 200, JSON.stringify(edited.body))
    assert.equal(AUDITS.filter((a) => a[3] === 'update' && a[4] === 'product').length, 1, 'the Record is written')
    assert.equal(TELEGRAM.length, 1, 'one alert')
    const [event] = TELEGRAM
    assert.equal(event.type, 'products')
    assert.equal(event.heading, '✏️ Product edited')
    const text = event.lines.join('|')
    assert.match(text, /Product: Glow Serum Alert/)
    assert.match(text, /Changed: name, category/)
    assert.match(text, /By: employee/)
    assert.doesNotMatch(text, /cost/i, 'cost is never named in the alert')
    // Refused edits (price, cost) change nothing and tell nobody.
    TELEGRAM.length = 0
    const next = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    assert.equal((await request('PUT', '/api/products/' + KEEP, { selling_price_usd: 777, expected_updated_at: next.updated_at })).status, 403)
    assert.equal((await request('PUT', '/api/products/' + KEEP, { cost_price_usd: 1, expected_updated_at: next.updated_at })).status, 403)
    assert.equal(TELEGRAM.length, 0, 'a refused edit sends no alert')
    // An administrator's own edit is Recorded but never announced.
    state.user = ADMIN
    AUDITS.length = 0
    const adminRow = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    const adminEdit = await request('PUT', '/api/products/' + KEEP, { name: 'Glow Serum Admin', expected_updated_at: adminRow.updated_at })
    assert.equal(adminEdit.status, 200, JSON.stringify(adminEdit.body))
    assert.equal(AUDITS.filter((a) => a[3] === 'update' && a[4] === 'product').length, 1)
    assert.equal(TELEGRAM.length, 0, 'administrator edits are not announced')
  })

  await check('the catalog-wide bulk price adjust needs Edit product, the price action AND the catalog-wide action; a Full Products role keeps it', async () => {
    fresh()
    for (const [who, expected] of [
      [MANAGER_USER, 200],
      [ADMIN, 200],
      [asRole(24, 'manager', { products: true, 'products:edit': false }), 403],
      [asRole(25, 'manager', { products: true, 'products:manage_lookups': false }), 403],
      [asRole(26, 'manager', { products: true, 'products:price': false }), 403],
      [EMPLOYEE_USER, 403],
    ]) {
      state.user = who
      const reply = await request('POST', '/api/products/bulk-price-adjust', { direction: 'increase', amount: 10, fields: ['selling_price_usd'], preview: true })
      assert.equal(reply.status, expected, who.username + ': ' + JSON.stringify(reply.body))
    }
  })

  await check('the supplier is its own action (owner, 19 Oct 2026): the Employee edits every other detail, a changed supplier is refused with no side effect, an unchanged one is not', async () => {
    fresh()
    state.native.db.exec("UPDATE products SET supplier = 'Acme Trading' WHERE id = " + KEEP)
    const stored = one('SELECT supplier, name, updated_at FROM products WHERE id = ?', KEEP)
    state.user = EMPLOYEE_USER
    const before = dump()
    // A different supplier is refused; the same request carrying other edits writes NOTHING, not even those.
    for (const change of [{ supplier: 'Other Co' }, { supplier: 'Other Co', name: 'Renamed With Supplier', brand: 'B2' }]) {
      const refused = await request('PUT', '/api/products/' + KEEP, { ...change, expected_updated_at: stored.updated_at })
      assert.equal(refused.status, 403, JSON.stringify(change) + ' ' + JSON.stringify(refused.body))
      assert.equal(refused.body.code, 'product_supplier_edit_required')
    }
    assert.equal(dump(), before, 'a refused supplier change writes nothing')
    // The Employee does not see the supplier, so a blank one means "not sent": it neither clears the supplier nor blocks the edit.
    for (const blank of ['', null]) {
      const now = one('SELECT updated_at FROM products WHERE id = ?', KEEP).updated_at
      const kept = await request('PUT', '/api/products/' + KEEP, { supplier: blank, unit: blank === '' ? 'box' : 'pcs', expected_updated_at: now })
      assert.equal(kept.status, 200, JSON.stringify(kept.body))
      assert.deepEqual(one('SELECT supplier, unit FROM products WHERE id = ?', KEEP), { supplier: 'Acme Trading', unit: blank === '' ? 'box' : 'pcs' })
    }
    // A form opened before the update posts the stored supplier back: any letter case or spacing is the same supplier, the stored spelling stays.
    const same = await request('PUT', '/api/products/' + KEEP, { supplier: '  ACME trading ', name: 'Glow Serum 30ml Renewed', expected_updated_at: one('SELECT updated_at FROM products WHERE id = ?', KEEP).updated_at })
    assert.equal(same.status, 200, JSON.stringify(same.body))
    assert.notEqual(same.body.pending, true)
    const afterSame = one('SELECT supplier, name FROM products WHERE id = ?', KEEP)
    assert.equal(afterSame.supplier, 'Acme Trading')
    assert.equal(afterSame.name, 'Glow Serum 30ml Renewed')
    // Every other detail is applied, not queued.
    const row = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    const details = { name: 'Glow Serum Detail', brand: 'Detail Brand', category: 'Detail Cat', unit: 'bottle', description: 'A new description', expiry_date: '2027-12-31' }
    const edited = await request('PUT', '/api/products/' + KEEP, { ...details, supplier: 'Acme Trading', expected_updated_at: row.updated_at })
    assert.equal(edited.status, 200, JSON.stringify(edited.body))
    assert.notEqual(edited.body.pending, true, 'a Full-tier Edit is applied, not queued')
    const applied = one('SELECT name, brand, category, unit, description, expiry_date, supplier FROM products WHERE id = ?', KEEP)
    assert.deepEqual(applied, { ...details, supplier: 'Acme Trading' })
    // Price and cost stay refused, with their own codes, whatever the supplier switch says.
    const next = one('SELECT selling_price_usd, updated_at FROM products WHERE id = ?', KEEP)
    const price = await request('PUT', '/api/products/' + KEEP, { selling_price_usd: next.selling_price_usd + 1, expected_updated_at: next.updated_at })
    assert.equal(price.status, 403)
    assert.equal(price.body.code, 'product_price_edit_required')
    const cost = await request('PUT', '/api/products/' + KEEP, { cost_price_usd: 1, expected_updated_at: next.updated_at })
    assert.equal(cost.status, 403)
    assert.equal(cost.body.code, 'product_cost_edit_required')
    // Attributing lots to a supplier is a supplier change.
    state.native.db.exec("INSERT INTO suppliers (id, name) VALUES (501, 'Acme Trading')")
    const beforeBackfill = dump()
    const backfill = await request('POST', '/api/products/' + KEEP + '/suppliers/backfill', { supplierId: 501 })
    assert.equal(backfill.status, 403, JSON.stringify(backfill.body))
    assert.equal(backfill.body.code, 'product_supplier_view_required')
    assert.equal(dump(), beforeBackfill)
    // Discriminating: the same requests pass for a Full Products role with no supplier switch (absent = no opinion), an admin,
    // and fail again for that role once an admin switches the supplier off.
    for (const who of [MANAGER_USER, ADMIN]) {
      state.user = who
      const current = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
      const supplier = who.username + ' Supply'
      const done = await request('PUT', '/api/products/' + KEEP, { supplier, expected_updated_at: current.updated_at })
      assert.equal(done.status, 200, who.username + ' ' + JSON.stringify(done.body))
      assert.equal(one('SELECT supplier FROM products WHERE id = ?', KEEP).supplier, supplier)
      const lots = await request('POST', '/api/products/' + KEEP + '/suppliers/backfill', { supplierId: 501 })
      assert.equal(lots.status, 200, who.username + ' ' + JSON.stringify(lots.body))
    }
    state.user = asRole(30, 'manager', { products: true, 'products:supplier': false })
    const narrowed = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    const refused = await request('PUT', '/api/products/' + KEEP, { supplier: 'Narrowed Co', expected_updated_at: narrowed.updated_at })
    assert.equal(refused.status, 403, JSON.stringify(refused.body))
    assert.equal(refused.body.code, 'product_supplier_edit_required')
  })

  await check('approving a queued supplier change needs the CURRENT reviewer to hold the supplier action', async () => {
    fresh()
    state.native.db.exec("UPDATE products SET supplier = 'Acme Trading' WHERE id = " + KEEP)
    const approval = load('lib/reviewApprovalPermission.ts', { './db': { getDb: () => adapter } })
    const queued = (payload) => ({ section: 'products', action_type: 'update', entity_type: 'product', entity_id: KEEP, payload_json: JSON.stringify(payload) })
    const reviewer = (own) => asRole(40, 'manager', { products: true, ...own })
    const noSupplier = reviewer({ 'products:supplier': false })
    const refused = await approval.reviewApprovalPermissionError({}, noSupplier, queued({ supplier: 'Other Co' }))
    assert.equal(refused && refused.status, 403)
    assert.equal(refused.body.permission, 'products:supplier')
    assert.equal(await approval.reviewApprovalPermissionError({}, noSupplier, queued({ supplier: ' acme TRADING ' })), null, 'an unchanged supplier is not a supplier change')
    assert.equal(await approval.reviewApprovalPermissionError({}, noSupplier, queued({ name: 'Only a name' })), null, 'a queued edit without a supplier is not judged on it')
    assert.equal(await approval.reviewApprovalPermissionError({}, reviewer({}), queued({ supplier: 'Other Co' })), null, 'positive control: a reviewer without the switch off may approve')
    assert.equal(await approval.reviewApprovalPermissionError({}, ADMIN, queued({ supplier: 'Other Co' })), null)
  })

  await check('Employee default with the cost grants added by an admin may write a cost; the default alone never does', async () => {
    fresh()
    state.user = EMPLOYEE_WITH_COST
    const row = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    const done = await request('PUT', '/api/products/' + KEEP, { cost_price_usd: 4.5, expected_updated_at: row.updated_at })
    assert.equal(done.status, 200, JSON.stringify(done.body))
  })

  await check('role matrix (PERM-UI): with the matching grant off the Worker refuses product Delete, bulk Delete, Add variant and Edit with 403 and no state change, and the same calls pass the gate for a role that holds them', async () => {
    fresh()
    const REASON = 'role matrix'
    const statusOf = async (method, url, body) => {
      const init = { method, headers: { 'Content-Type': 'application/json' } }
      if (body !== undefined) init.body = JSON.stringify(body)
      planTier.__resetPlanTierCacheForTests()
      return (await app.request(url, init, { DB: {}, PLAN_TIER: state.tier }, { waitUntil: () => {}, passThroughOnException: () => {} })).status
    }
    const calls = {
      remove: () => statusOf('DELETE', '/api/products/' + M1, { reason: REASON }),
      bulkRemove: () => statusOf('POST', '/api/products/bulk-delete-jobs', { ids: [M1], reason: REASON }),
      bulkCancel: () => statusOf('POST', '/api/products/bulk-delete-jobs/job-1/cancel'),
      variant: () => statusOf('POST', '/api/products/variant', { name: 'Glow Serum 30ml Mini', selling_price_usd: 4 }),
      // request() carries the raw D1 binding this harness adds, so a permitted edit really saves (200) instead of failing past the gate.
      edit: async () => (await request('PUT', '/api/products/' + KEEP, { name: 'Glow Serum 30ml Edited', expected_updated_at: one('SELECT updated_at FROM products WHERE id = ?', KEEP).updated_at })).status,
    }
    // [label, who, the call the missing grant must stop]: a Manager seed (Products Full) with exactly one switch off, plus the Review tier.
    const refused = [
      ['products:delete off', asRole(61, 'manager', { 'products:delete': false }), 'remove'],
      ['products:bulk_delete off (Delete still on)', asRole(62, 'manager', { 'products:bulk_delete': false }), 'bulkRemove'],
      ['products:delete off (Bulk delete still on): a job deletes what DELETE /:id refuses (PERM-UI review E1)', asRole(68, 'manager', { 'products:delete': false }), 'bulkRemove'],
      ['products:delete off (Bulk delete still on), cancelling a job', asRole(68, 'manager', { 'products:delete': false }), 'bulkCancel'],
      ['products:bulk_delete off, cancelling a job', asRole(62, 'manager', { 'products:bulk_delete': false }), 'bulkCancel'],
      ['Review tier (bulk delete is Refused, never queued)', asRole(63, 'manager', { products: 'review' }), 'bulkRemove'],
      ['products:variant off (Add still on)', asRole(64, 'manager', { 'products:variant': false }), 'variant'],
      ['products:add off (Variant still on)', asRole(65, 'manager', { 'products:add': false }), 'variant'],
      ['products:edit off', asRole(66, 'manager', { 'products:edit': false }), 'edit'],
      ['the Employee default', EMPLOYEE_USER, 'bulkRemove'],
      ['the Employee default', EMPLOYEE_USER, 'variant'],
      ['the Employee default', EMPLOYEE_USER, 'remove'],
      ['the Employee default with Edit switched off', asRole(67, 'employee', { 'products:edit': false }), 'edit'],
    ]
    for (const [label, who, call] of refused) {
      state.user = who
      const before = dump()
      assert.equal(await calls[call](), 403, label + ': ' + call)
      assert.equal(dump(), before, label + ': ' + call + ' left the database untouched')
    }
    // Discriminating: the identical calls are NOT stopped by the gate for a role that holds the grants, so the 403s above are the grants, not a broken route.
    for (const [label, who, call] of [
      ['Manager default', MANAGER_USER, 'remove'], ['administrator', ADMIN, 'bulkRemove'], ['administrator', ADMIN, 'bulkCancel'],
      ['Manager default', MANAGER_USER, 'variant'],
    ]) {
      fresh()
      state.user = who
      assert.notEqual(await calls[call](), 403, label + ': ' + call + ' passes the permission gate')
    }
    fresh()
    state.user = MANAGER_USER
    assert.equal(await calls.edit(), 200, 'Manager default: edit saves')
  })

  console.log(failed ? '\\n' + failed + ' check(s) failed' : '\\nall checks passed')
  process.exitCode = failed ? 1 : 0
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
`
// Each mutant removes one gate the PERM-UI check pins; an anchor that is not found exactly once stops the run loudly.
const PRODUCT_MUTANTS = {
  'delete-gate-dropped': [["const tier = getActionTier(user, 'products', 'delete')\n  if (tier === 'none') {", "const tier = 'full'\n  if (tier === 'none') {"]],
  'bulk-delete-ignores-delete': [["return getActionTier(user, 'products', 'delete') === 'none' ? 'none' : tier", 'return tier']],
  'bulk-delete-reads-delete': [["const tier = getActionTier(user, 'products', 'bulk_delete')\n  return getActionTier(user, 'products', 'delete') === 'none' ? 'none' : tier", "const tier = getActionTier(user, 'products', 'delete')\n  return tier"]],
  'variant-gate-dropped': [["if (getActionTier(user, 'products', 'variant') !== 'full' || getActionTier(user, 'products', 'add') !== 'full') {", 'if (false) {']],
  'edit-gate-dropped': [["if (getActionTier(user, 'products', 'edit') === 'none' && !isImageOnlyEdit) {", 'if (false && !isImageOnlyEdit) {']],
}
const mutantName = process.env.MUTANT
if (mutantName && !PRODUCT_MUTANTS[mutantName]) throw new Error('unknown MUTANT ' + mutantName + '; known: ' + Object.keys(PRODUCT_MUTANTS).join(', '))
const mutantSource = (file, text) => {
  if (!mutantName || !file.replace(/\\/g, '/').endsWith('/routes/products.ts')) return text
  let out = text.replace(/\r\n/g, '\n')
  for (const [from, to] of PRODUCT_MUTANTS[mutantName]) {
    if (out.split(from).length !== 2) throw new Error('mutant ' + mutantName + ': anchor not found exactly once: ' + from.slice(0, 80))
    out = out.replace(from, () => to)
  }
  return out
}
global.__productMutantSource = mutantSource
const runner = new Module(__filename, module)
runner.filename = __filename
runner.paths = module.paths
const sourceRead = "fs.readFileSync(full, 'utf8')"
if (harness.split(sourceRead).length !== 2) throw new Error('the harness compile() anchor moved')
runner._compile(harness.replace(sourceRead, () => 'global.__productMutantSource(full, ' + sourceRead + ')') + checks, __filename)
