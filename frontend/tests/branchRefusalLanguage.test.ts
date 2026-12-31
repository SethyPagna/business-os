// Lane LI follow-up: the sale and expense writers' branch refusals reach a Khmer screen in Khmer.
//
// After the cutover a stale till (Old Shop) was refused with "Sales can only be recorded at the Shop. Transfer Warehouse
// stock to the Shop first." and an expense with "Every expense must use the active Shop branch." -- English sentences
// that name branches that no longer exist, shown as error.message on a Khmer screen. The Worker now sends a coded,
// role-neutral sentence (cloudflare/src/lib/branchRoleGuards.ts, routes/fees.ts) and api/http.ts restates it from the
// pack by code (api/branchRefusalLanguage.ts). This runs the real module (esbuild -> CommonJS) and pins the codes to the
// Worker's source, so renaming a code on either side fails here.
//
// Run: node tests/branchRefusalLanguage.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import { BRANCH_RULE_CODE_KEYS, branchRuleErrorKey, branchRuleMessageKey, localizeBranchRuleError } from '../src/api/branchRuleErrors.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const FRONTEND = path.resolve(here, '..')
const WORKER = path.resolve(FRONTEND, '..', 'cloudflare', 'src')
const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), 'utf8')
const EN = JSON.parse(read(FRONTEND, 'src', 'lang', 'en.json')) as Record<string, string>
const KM = JSON.parse(read(FRONTEND, 'src', 'lang', 'km.json')) as Record<string, string>

let failed = 0
async function runTest(name: string, fn: () => Promise<void> | void) {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

let uiLanguage = 'en'
let packServed: Record<string, string> = KM
let packLoads = 0
Object.assign(globalThis, { document: { documentElement: { getAttribute: (name: string) => (name === 'lang' ? uiLanguage : null) } } })

function loadModule(): { restateBranchRefusal: (error: Error & { code?: unknown }) => Promise<Error & { code?: unknown }>; RESTATED_REFUSAL_KEYS: Record<string, string>; DATABASE_MESSAGE_KEYS: Record<string, string> } {
  const source = read(FRONTEND, 'src', 'api', 'branchRefusalLanguage.ts')
  // dynamic-import off: the pack's import() becomes require(), served below.
  const code = transformSync(source, { loader: 'ts', format: 'cjs', supported: { 'dynamic-import': false } }).code
  const mod = { exports: {} as Record<string, any> }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, (request: string) => {
    if (request.endsWith('/lang/km.json')) { packLoads += 1; return packServed }
    throw new Error(`branchRefusalLanguage.ts imports ${request}, which this harness does not provide`)
  })
  return mod.exports as never
}
const lang = loadModule()

// CUTOVER-LR adds the disabled-branch family (lib/branchEffect.ts), restated the same way when no redirect float answers.
const REDIRECT_CODES = ['branch_redirect_required', 'branch_redirect_target_invalid', 'branch_retired_no_successor', 'branch_retired_damaged_stock']
const BULK_CODES = ['bulk_delete_queue_unavailable', 'bulk_delete_queue_resume_required']
const PLAN_CODES = ["stock_session_query_budget_exceeded","customer_return_over_plan_budget","stock_import_unit_over_tier_budget","stock_import_reconcile_over_tier_budget","import_queue_required","import_apply_permission_revoked"]
const CODES = [...PLAN_CODES,'branch_not_sellable', 'sale_branch_mismatch', 'sale_identity_conflict', 'unrecorded_stock_line_invalid', 'fee_branch_invalid', 'fee_sale_invalid', 'fee_sale_branch_mismatch', ...REDIRECT_CODES, 'product_has_stock', 'product_in_open_sale', 'product_in_stock_in', 'transfer_product_removed', 'product_removed_or_merged', 'product_status_unsupported', 'product_replacement_incomplete', 'product_merge_permission_required', ...BULK_CODES, 'bulk_price_outcome_unknown']
const refusal = (code: unknown, message = 'Worker English', status = 400) => Object.assign(new Error(message), { status, code })
const STOCK_ALIASES = { stock_schema_unavailable: 'stock_receipt_unavailable', stock_transaction_outcome_unknown: 'stock_request_outcome_unknown' }
// Add product form codes whose own pack key is already a stock-line sentence.
const FORM_ALIASES = { stock_request_in_flight: 'request_still_saving', product_create_outcome_unknown: 'product_save_result_unknown' }
// A step-up refusal of a destructive system route (cloudflare/src/lib/destructiveStepUp.ts), restated like the branch rules.
CODES.push('repair_integrity_restore_permission_required')
CODES.push('reset_actor_changed')
const RESET_REFUSALS = ['reset_backup_not_ready', 'reset_backup_not_restorable', 'reset_shift_open', 'reset_shop_changed']
CODES.push(...RESET_REFUSALS, 'reset_outcome_unknown')
CODES.push('loyalty_points_disabled')
// A create that came without a usable request id: the pack tells the cashier to reload and try again.
CODES.push('client_request_id_required', 'invalid_client_request_id')
// Return money and product supplier refusals (6.0.930): each pack's English is the Worker's own sentence, word for word.
// [Worker file, code, status the Worker answers with (409 when not named)].
const WORKER_SENTENCE_CODES: Record<string, [string, string] | [string, string, number]> = {
  customer_return_owed_unreadable: ['lib/returnRefundSplit.ts', 'customer_return_owed_unreadable'],
  return_refund_khr_unavailable: ['routes/returns.ts', 'return_refund_khr_unavailable'],
  // A second Save of a new product with a corrected figure: it must say the product is saved, never to add it again.
  product_already_saved: ['lib/stockMutationReceipt.ts', 'product_already_saved'],
  return_reopens_paid_sale_debt: ['lib/returnRefundSplit.ts', 'return_reopens_paid_sale_debt'],
  product_supplier_edit_required: ['lib/productSupplierGate.ts', 'product_supplier_edit_required'],
  // Undo and Redo name the right that is missing.
  product_supplier_view_required: ['lib/acquisitionCostAccess.ts', 'product_supplier_view_required', 403],
  product_conflicts_access_required: ['lib/undoAppliers.ts', 'product_conflicts_access_required', 403],
  zero_cost_rights_required: ['lib/productDataGaps.ts', 'zero_cost_rights_required', 409],
  // 6.0.926: a replacement line priced under the floor (403), and the two fixed texts that replaced the database's own message on a failed save (500).
  return_replacement_price_forbidden: ['lib/returnReplacementPrice.ts', 'return_replacement_price_forbidden', 403],
  // 6.0.958: PATCH /returns/:id that would leave a recorded replacement under its floor; the pack says to record the extra unit as a separate return.
  return_edit_replacement_floor: ['lib/returnReplacementPrice.ts', 'return_edit_replacement_floor', 403],
  // 6.0.963: restoring an exchange return from the list after its cancel moved the refund credit to Not Paid; the sentence is the Worker's word for word.
  return_restore_exchange_credit: ['lib/returnBulkAction.ts', 'return_restore_exchange_credit', 409],
  return_restore_sale_repriced: ['lib/returnBulkAction.ts', 'return_restore_sale_repriced', 409],
  return_export_too_large: ['routes/returns.ts', 'return_export_too_large', 400],
  return_statement_changed: ['routes/returns.ts', 'return_statement_changed', 409],
  return_export_maintenance: ['routes/returns.ts', 'return_export_maintenance', 503],
  return_export_cursor_invalid: ['routes/returns.ts', 'return_export_cursor_invalid', 400],
  // 6.0.964: cancelling an exchange that handed change back; the sentence is the Worker's word for word.
  return_cancel_exchange_change: ['lib/returnBulkAction.ts', 'return_cancel_exchange_change', 409],
  // 6.0.965: an exchange of a sale line with no lot; the sentence is the Worker's word for word.
  return_exchange_line_no_lot: ['lib/returnExchangePlan.ts', 'return_exchange_line_no_lot', 409],
  supplier_return_failed: ['routes/returns.ts', 'supplier_return_failed', 500],
  return_edit_failed: ['routes/returns.ts', 'return_edit_failed', 500],
  // 6.0.949 (review P3-4): an import file that would move stock, approved without Adjust / receive at Full (403 at approve and at retry-as-apply).
  product_import_stock_adjust_required: ['lib/importEngine.ts', 'product_import_stock_adjust_required', 403],
  // 6.0.951: a changed default price without products:price. The Khmer is short on purpose (owner, 22 Oct): the essence, not a translation.
  product_price_edit_required: ['lib/productDiscountGate.ts', 'product_price_edit_required', 403],
  // 6.0.3704: a discount or promotion that ends before it starts (product form, stock session, review queue, website editor).
  date_window_reversed: ['lib/productDiscountGate.ts', 'date_window_reversed', 400],
  promotion_rule_limit: ['routes/promotions.ts', 'promotion_rule_limit', 409],
  promotion_rule_products: ['routes/promotions.ts', 'promotion_rule_products', 409],
  request_rate_limited: ['lib/edgeLimit.ts', 'request_rate_limited', 429],
  // 6.0.1046: a phone that came back masked (the Worker's MASKED_PHONE_MESSAGE, word for word).
  masked_phone_input: ['lib/phoneWriteGuard.ts', 'masked_phone_input', 400],
  // 6.0.3602: the one refusal every plan-gated feature answers (planRefusalBody, always 403), word for word.
  plan_feature_unavailable: ['lib/productPlan.ts', 'plan_feature_unavailable', 403],
  plan_limit_reached: ['lib/planGuard.ts', 'plan_limit_reached', 403],
  sale_items_required: ['routes/sales.ts', 'sale_items_required', 400],
  sale_points_customer_required: ['routes/sales.ts', 'sale_points_customer_required', 400],
  sale_points_off: ['routes/sales.ts', 'sale_points_off', 400],
  sale_status_no_stock_admin_only: ['routes/sales.ts', 'sale_status_no_stock_admin_only', 403],
  // 6.0.3818: the retired "Don't touch stock" tick, one rule for the single and bulk status routes.
  sale_skip_stock_retired: ['lib/saleTransitions.ts', 'sale_skip_stock_retired', 400],
  sale_reason_note_required: ['routes/sales.ts', 'sale_reason_note_required', 400],
  sale_payment_only_not_paid: ['routes/sales.ts', 'sale_payment_only_not_paid', 400],
  sale_payment_separately: ['routes/sales.ts', 'sale_payment_separately', 400],
  sale_lines_limit: ['routes/sales.ts', 'sale_lines_limit', 400],
  delivery_driver_required: ['routes/sales.ts', 'delivery_driver_required', 400],
  delivery_amount_invalid: ['routes/sales.ts', 'delivery_amount_invalid', 400],
  delivery_cost_unchanged: ['routes/sales.ts', 'delivery_cost_unchanged', 400],
  delivery_fee_unchanged: ['routes/sales.ts', 'delivery_fee_unchanged', 400],
  sale_line_required: ['routes/sales.ts', 'sale_line_required', 400],
  sale_line_not_found: ['routes/sales.ts', 'sale_line_not_found', 404],
  sale_use_remove: ['routes/sales.ts', 'sale_use_remove', 400],
  discount_admin_only: ['lib/discountApproval.ts', 'discount_admin_only', 409],
  sale_units_add_required: ['routes/sales.ts', 'sale_units_add_required', 400],
  sale_units_remove_required: ['routes/sales.ts', 'sale_units_remove_required', 400],
  sale_replacement_required: ['routes/sales.ts', 'sale_replacement_required', 400],
  sale_replacement_qty_required: ['routes/sales.ts', 'sale_replacement_qty_required', 400],
  // A sale line sold from damaged stock whose lot cannot give more, or can no longer take its units back.
  damaged_stock_short: ['lib/saleTransitions.ts', 'damaged_stock_short', 409],
  damaged_stock_no_room: ['lib/saleTransitions.ts', 'damaged_stock_no_room', 409],
  // A Set by received date that takes more than the branch holds.
  stock_dates_over_branch: ['lib/stockLotAdjustment.ts', 'stock_dates_over_branch', 409],
}
// Units of a removed product that cannot bring it back: the sentence names the products, in both languages, from the refusal's params.
const NAMING_CODES = ['removed_product_merged', 'removed_product_twin']
await runTest('a removed product that cannot come back is refused by name in both languages', async () => {
  const source = read(WORKER, 'lib', 'removedProducts.ts')
  for (const code of NAMING_CODES) {
    assert.ok(/[ក-៿]/.test(KM[code]) && KM[code].startsWith('{names} '), code + ' is a real pair')
    const names = 'Clay Mask, Price $& Tint'
    assert.ok(source.includes(EN[code].replace('{names} ', '')), code + ': the English pack text is the Worker sentence')
    const english = EN[code].replace('{names}', () => names)
    uiLanguage = 'km'; packServed = KM
    const error = Object.assign(refusal(code, english, 409), { params: { names } })
    await lang.restateBranchRefusal(error)
    assert.equal(error.message, KM[code].replace('{names}', () => names))
    assert.equal(localizeBranchRuleError(error, key => KM[key]), error.message, 'a t() surface keeps the filled sentence')
    uiLanguage = 'en'
    assert.equal((await lang.restateBranchRefusal(Object.assign(refusal(code, english, 409), { params: { names } }))).message, english)
  }
})
// idempotency_conflict is the one restated code that is NOT one Worker sentence: about fifteen sentences across sales, returns, expenses,
// transfers and stock carry it, so its pack text is a single operator-language sentence for the class (checked below).
// return_export_range_invalid / return_export_ids_invalid: the Worker words each refusal differently (six range sentences, one ids sentence with the limit in it), so the pack carries one operator-language sentence per code.
// loss_sorting_unknown / loss_sorting_changed: two sentences each on the Worker (sorting, and its Undo), one for the person.
const SHARED_CODES = ['idempotency_conflict', 'money_precision_review_needed', 'return_export_range_invalid', 'return_export_ids_invalid', 'loss_sorting_unknown', 'loss_sorting_changed']
// The reason of a dated count or a merge cannot be edited. The Worker half joins with the import lane of release 46; from then on its sentence and status are held
// to the pack like those above, and the line can move into the table.
if (read(WORKER, 'routes', 'inventory.ts').includes('movement_reason_locked')) WORKER_SENTENCE_CODES.movement_reason_locked = ['routes/inventory.ts', 'movement_reason_locked']
else CODES.push('movement_reason_locked')
CODES.push(...Object.keys(WORKER_SENTENCE_CODES), ...SHARED_CODES)

await runTest('return money and supplier refusals carry the Worker sentence as English and a real Khmer pair', async () => {
  for (const [code, [file, , status = 409]] of Object.entries(WORKER_SENTENCE_CODES)) {
    const source = read(WORKER, ...file.split('/'))
    assert.ok(source.includes(code), code + ' is still a Worker code in ' + file)
    assert.ok(source.includes(EN[code]), code + ': the English pack text is the Worker sentence in ' + file)
    uiLanguage = 'km'; packServed = KM
    const error = refusal(code, EN[code], status)
    await lang.restateBranchRefusal(error)
    assert.equal(error.message, KM[code]); assert.equal(error.code, code); assert.equal((error as { status?: number }).status, status, code + ' keeps its status')
  }
  uiLanguage = 'en'
})

await runTest('each sales refusal is one Worker response: its sentence, its code and its fixed status', () => {
  const sales = read(WORKER, 'routes', 'sales.ts')
  const entries = Object.entries(WORKER_SENTENCE_CODES).filter(([, [file]]) => file === 'routes/sales.ts')
  assert.equal(entries.length, 19)
  for (const [code, [, , status]] of entries) {
    const sites = [...sales.matchAll(new RegExp(`code: '${code}'[^{}]*\\}, ?(\\d{3})\\)`, 'g'))]
    assert.ok(sites.length > 0, code + ' is answered by the Worker')
    for (const site of sites) assert.equal(Number(site[1]), status, code + ' is answered with its status')
    assert.ok(sales.includes(`error: '${EN[code]}', code: '${code}'`), code + ' is sent with the pack English')
  }
})

await runTest('the failed-save and price-floor texts are the Worker fixed sentences, with the response status and code beside them', () => {
  const returns = read(WORKER, 'routes', 'returns.ts')
  assert.ok(returns.includes(`unexpectedFailureBody('returns', error, '${EN.supplier_return_failed}', 'supplier_return_failed'), 500)`), 'POST /returns/supplier answers a failed save with the fixed text, 500, detail to the log')
  assert.ok(returns.includes(`unexpectedFailureBody('returns', error, '${EN.return_edit_failed}', 'return_edit_failed'), 500)`), 'PATCH /returns/:id answers a failed save with the fixed text, 500, detail to the log')
  const price = read(WORKER, 'lib', 'returnReplacementPrice.ts')
  assert.ok(price.includes(`error: '${EN.return_replacement_price_forbidden}',`) && price.includes("code: 'return_replacement_price_forbidden',"))
  assert.ok(returns.includes('RETURN_REPLACEMENT_PRICE_REFUSAL, product_id: replacementPrices.refused.productId }, 403)'), 'refused with 403 before anything is written')
  // The two failed-save texts replaced an interpolated (error as Error).message: no database text is put into either response any more.
  assert.ok(!returns.includes('Failed to record supplier return items'), 'the raw supplier failure text is gone')
  assert.ok(!returns.includes('Failed to update return:'), 'the raw return-edit failure text is gone')
})

await runTest('the import stock-adjust refusal is the Worker coded 403 at approve and retry-as-apply, for products, inventory and stock-action files alike', async () => {
  const engine = read(WORKER, 'lib', 'importEngine.ts')
  assert.ok(engine.includes(`error: '${EN.product_import_stock_adjust_required}',`) && engine.includes("code: 'product_import_stock_adjust_required',"), 'PRODUCT_IMPORT_STOCK_REFUSAL is the pack English, word for word')
  assert.ok(/export function isStockAdjustImportType\(type: string\): boolean \{\s*return type === 'products' \|\| type === 'inventory' \|\| type === 'stock_actions'\s*\}/.test(engine), 'the refusal is reachable from all three import types (inventory and stock actions since 6.0.946)')
  const jobs = read(WORKER, 'routes', 'importJobs.ts')
  assert.ok(jobs.includes('return c.json({ success: false, ...PRODUCT_IMPORT_STOCK_REFUSAL }, 403)'), 'refused with 403 before anything is queued')
  assert.equal((jobs.match(/const stockDenied = await requireChangedProductImportStockAction\(c as any, job\)/g) || []).length, 2, 'at approve and at retry-as-apply')
  uiLanguage = 'km'; packServed = KM
  const error = refusal('product_import_stock_adjust_required', EN.product_import_stock_adjust_required, 403)
  await lang.restateBranchRefusal(error)
  assert.equal(error.message, KM.product_import_stock_adjust_required); assert.equal(error.code, 'product_import_stock_adjust_required'); assert.equal((error as { status?: number }).status, 403)
  assert.equal(localizeBranchRuleError(error, key => KM[key]), KM.product_import_stock_adjust_required, 'a t() surface restates it by code too')
  assert.match(KM.product_import_stock_adjust_required, /កែតម្រូវស្តុក/, 'it names adjusting stock in the term the pack already uses (perm_act_inventory_adjust)')
  uiLanguage = 'en'
  assert.equal((await lang.restateBranchRefusal(refusal('product_import_stock_adjust_required', EN.product_import_stock_adjust_required, 403))).message, EN.product_import_stock_adjust_required, 'an English screen keeps the Worker sentence')
})

await runTest('idempotency_conflict is restated for every request-id refusal with one sentence that names no internal field', async () => {
  const sources = [['lib', 'supplierReturnReceipt.ts'], ['routes', 'returns.ts'], ['routes', 'sales.ts'], ['routes', 'fees.ts']].map(parts => read(WORKER, ...parts))
  for (const source of sources) assert.ok(source.includes("code: 'idempotency_conflict'"), 'the Worker still sends the code')
  // The Worker sentences differ (and name client_request_id); the pack's single sentence must not claim to be any of them.
  assert.ok(!/client_request_id|request identity/i.test(EN.idempotency_conflict + KM.idempotency_conflict), 'no internal field name reaches the operator')
  assert.ok(sources.every(source => !source.includes(EN.idempotency_conflict)), 'it is a class sentence, not one Worker sentence')
  assert.match(EN.idempotency_conflict, /nothing was changed/i); assert.match(KM.idempotency_conflict, /គ្មានអ្វីត្រូវបានផ្លាស់ប្ដូរ/)
  uiLanguage = 'km'; packServed = KM
  for (const worker of ['client_request_id was already used for different return data.', 'client_request_id is already owned by another return.', 'Request identity was used for different sale data.']) {
    const error = refusal('idempotency_conflict', worker, 409)
    assert.equal((await lang.restateBranchRefusal(error)).message, KM.idempotency_conflict, worker)
    assert.equal(error.code, 'idempotency_conflict'); assert.equal((error as { status?: number }).status, 409)
  }
  uiLanguage = 'en'
  const english = 'client_request_id was already used for different return data.'
  assert.equal((await lang.restateBranchRefusal(refusal('idempotency_conflict', english, 409))).message, english, 'an English screen keeps the Worker sentence')
  assert.equal(branchRuleErrorKey({ code: 'idempotency_conflict' }), 'idempotency_conflict')
  // A surface that decides on the code (stock lines: "remove and add again") keeps its own, more specific text.
  const outcome = read(FRONTEND, 'src', 'utils', 'stockAdjustOutcome.ts')
  assert.ok(/idempotency_conflict: \{\s*key: 'stock_request_id_conflict'/.test(outcome), 'stock lines still say what to do')
})

await runTest('loyalty refusal is localized without promising retroactive points or changing its status', async () => {
  uiLanguage = 'km'; packServed = KM
  const error = refusal('loyalty_points_disabled', 'Loyalty points are disabled.')
  await lang.restateBranchRefusal(error)
  assert.equal(error.message, KM.loyalty_points_disabled)
  assert.equal(error.status, 400)
  assert.equal(error.code, 'loyalty_points_disabled')
  assert.equal(localizeBranchRuleError(error, key => KM[key]), KM.loyalty_points_disabled)
  assert.equal(branchRuleMessageKey(EN.loyalty_points_disabled), 'loyalty_points_disabled')
  assert.match(EN.loyalty_points_disabled, /before the reset or while loyalty was off cannot earn points/)
  assert.match(KM.loyalty_points_disabled, /មុនការកំណត់ពិន្ទុឡើងវិញ.*មិនអាចទទួលពិន្ទុបានទេ/)
})

await runTest('a second Save still running and an unknown create are read in Khmer on the Add product form', async () => {
  const constants = read(WORKER, 'lib', 'stockMutationReceipt.ts').replace(/\r\n/g, '\n')
  const writers = read(WORKER, 'lib', 'productWrites.ts') + read(WORKER, 'lib', 'createFold.ts')
  uiLanguage = 'km'; packServed = KM
  for (const [code, key, constant, status] of [['stock_request_in_flight', 'request_still_saving', 'PRODUCT_SAVE_IN_FLIGHT', 409], ['product_create_outcome_unknown', 'product_save_result_unknown', 'PRODUCT_SAVE_UNKNOWN', 503]] as const) {
    assert.ok(EN[key] && KM[key] && !/\bline\b/i.test(EN[key]), key + ': both packs, and it names no stock line')
    assert.ok(constants.includes(`export const ${constant} = {\n  error: '${EN[key]}',\n  code: '${code}',\n}`), key + ': the English pack text is the Worker sentence for ' + code)
    assert.ok(writers.includes(constant), constant + ' is what the product create answers with')
    assert.ok(!writers.includes(`new ProductCreateError('${code}',`), code + ': no second sentence on the create path')
    const error = refusal(code, EN[key], status)
    await lang.restateBranchRefusal(error)
    assert.equal(error.message, KM[key], code)
    assert.equal((error as { status?: number }).status, status, code + ' keeps its status')
  }
  uiLanguage = 'en'
})

await runTest('queue-unavailable HTTP refusal keeps retryable 503 and stable code in Khmer', async () => {
  uiLanguage = 'km'; packServed = KM
  const error = refusal('import_queue_required', EN.import_queue_required, 503)
  await lang.restateBranchRefusal(error)
  assert.equal(error.message, KM.import_queue_required)
  assert.equal(error.status, 503)
  assert.equal(error.code, 'import_queue_required')
})

await runTest('changed import authority keeps conflict status and localizes the real refusal', async () => {
  uiLanguage = 'km'; packServed = KM
  const error = refusal('import_apply_permission_revoked', EN.import_apply_permission_revoked, 409)
  assert.equal(await lang.restateBranchRefusal(error), error)
  assert.equal(error.message, KM.import_apply_permission_revoked)
  assert.equal(error.status, 409)
  assert.equal(error.code, 'import_apply_permission_revoked')
  assert.equal(localizeBranchRuleError(error, key => KM[key]), KM.import_apply_permission_revoked)
})

await runTest('money_precision_review_needed: six Worker sites, one accurate class sentence that never blames the app version', async () => {
  const sales = read(WORKER, 'routes', 'sales.ts'), returns = read(WORKER, 'routes', 'returns.ts')
  // sales.ts: new sale, added lines, amendment -- each refuses a request body that is not v1.
  assert.equal((sales.match(/if \(body\.money_precision_version !== 1\) return c\.json\(\{ error: '[^']+', code: 'money_precision_review_needed' \}, ?409\)/g) || []).length, 3, 'POST /sales, POST /sales/:id/items and amendments')
  assert.equal((sales.match(/code: 'money_precision_review_needed'/g) || []).length, 3, 'no fourth sales site')
  // returns.ts: one constant, three refusal sites -- create twice (a non-v1 body on a v1 sale) and edit, where STORED data decides.
  assert.equal((returns.match(/code: 'money_precision_review_needed'/g) || []).length, 1, 'one constant')
  assert.equal((returns.match(/c\.json\(\{ \.\.\.MONEY_PRECISION_REVIEW_NEEDED \}, 409\)/g) || []).length, 3, 'create (twice) and edit refuse with the constant')
  assert.match(returns, /if \(Number\(linkedSale\?\.money_precision_version\) === 1\) \{\s*return c\.json\(\{ \.\.\.MONEY_PRECISION_REVIEW_NEEDED \}, 409\)/, 'the edit site is decided by the stored sale, not the request')
  // The text is bundled into the app and the current app always sends v1, so whoever reads it is on the current app:
  // the sentence must say what happened (older money rules, nothing saved) and what to do, never "restart / out of date".
  assert.match(read(FRONTEND, 'src', 'api', 'returnsTransport.ts'), /money_precision_version: 1, expected_quote: expected/)
  assert.equal((read(FRONTEND, 'src', 'components', 'sales', 'SaleDetailModal.tsx').match(/money_precision_version: 1,/g) || []).length, 2, 'amendment and added lines send v1')
  for (const text of [EN.money_precision_review_needed]) assert.doesNotMatch(text, /out of date|restart|reload|update the app|older app|old app/i)
  assert.match(EN.money_precision_review_needed, /nothing was saved/i)
  assert.match(EN.money_precision_review_needed, /older money rules/i)
  assert.match(EN.money_precision_review_needed, /a manager or admin can update its money details/i, 'owner 27 Oct: full Returns access updates it (lane 6.0.992)')
  assert.doesNotMatch(EN.money_precision_review_needed, /format/i, 'owner 27 Oct: never "format"')
  // POST /sales refuses a sale that does not exist yet, so the sentence names no sale.
  assert.doesNotMatch(EN.money_precision_review_needed, /this sale/i)
  assert.doesNotMatch(KM.money_precision_review_needed, /ចាប់ផ្តើមឡើងវិញ|ផ្ទុកកម្មវិធីឡើងវិញ/, 'Khmer does not say restart or reload either')
  assert.ok(!sales.includes(EN.money_precision_review_needed) && !returns.includes(EN.money_precision_review_needed), 'a class sentence, not one Worker sentence')
  uiLanguage = 'km'; packServed = KM
  for (const worker of ['Keep this return and review it with the current app before recording it.', 'Preserve the pending request and review this basket with the current app.']) {
    const error = refusal('money_precision_review_needed', worker, 409)
    assert.equal((await lang.restateBranchRefusal(error)).message, KM.money_precision_review_needed, worker)
    assert.equal(error.code, 'money_precision_review_needed'); assert.equal((error as { status?: number }).status, 409)
  }
  assert.equal(localizeBranchRuleError(refusal('money_precision_review_needed', 'x', 409), key => KM[key]), KM.money_precision_review_needed)
  uiLanguage = 'en'
})

await runTest('the restated codes match the Worker refusals and their language pack keys', () => {
  assert.deepEqual(Object.keys(lang.RESTATED_REFUSAL_KEYS).sort(), [...CODES, ...NAMING_CODES, ...Object.keys(STOCK_ALIASES), ...Object.keys(FORM_ALIASES)].sort())
  for (const code of NAMING_CODES) assert.equal(BRANCH_RULE_CODE_KEYS[code], undefined, `${code}: t() alone would show {names}, so only api/http.ts restates it`)
  for (const code of CODES) {
    assert.equal(lang.RESTATED_REFUSAL_KEYS[code], code)
    assert.ok(EN[code] && KM[code] && EN[code] !== KM[code] && /[ក-៿]/.test(KM[code]), `${code} is a real pair`)
    assert.equal(BRANCH_RULE_CODE_KEYS[code], code, `branchRuleErrors maps ${code} too, for the surfaces that localize by t()`)
  }
})

await runTest('database refusals are restated in Khmer; another sentence under the unknown-outcome code is kept', async () => {
  uiLanguage = 'km'; packServed = KM
  const serverText = read(FRONTEND, '..', 'cloudflare', 'src', 'lib', 'sql', 'databaseText.ts')
  const serverUnknown = /UNKNOWN_OUTCOME_BODY = \{ code: 'write_outcome_unknown', error: '([^']+)' \}/.exec(serverText)?.[1]
  assert.ok(serverUnknown, 'the Worker states the unknown-outcome sentence in databaseText.ts')
  for (const [code, key] of Object.entries(lang.DATABASE_MESSAGE_KEYS)) {
    const error = refusal(code, code === 'write_outcome_unknown' ? serverUnknown : EN[key], 503)
    await lang.restateBranchRefusal(error)
    assert.equal(error.message, KM[key], code)
  }
  const own = refusal('write_outcome_unknown', 'The expense could not be confirmed.', 503)
  await lang.restateBranchRefusal(own)
  assert.equal(own.message, 'The expense could not be confirmed.')
  uiLanguage = 'en'
})

await runTest('stock admission and uncertain outcome retain distinct localized recovery messages', async () => {
  const source = read(WORKER, 'lib', 'stockTransaction.ts')
  uiLanguage = 'km'; packServed = KM
  for (const [code, key] of Object.entries(STOCK_ALIASES)) {
    assert.ok(source.includes(`readonly code = '${code}'`))
    assert.equal(lang.RESTATED_REFUSAL_KEYS[code], key)
    assert.equal(branchRuleErrorKey({ code }), key)
    assert.ok(EN[key] && KM[key] && EN[key] !== KM[key] && /[ក-៿]/.test(KM[key]))
    const error = refusal(code, 'Worker stock refusal', 503)
    assert.equal(await lang.restateBranchRefusal(error), error)
    assert.equal(error.message, KM[key]); assert.equal(error.status, 503); assert.equal(error.code, code)
  }
  assert.notEqual(STOCK_ALIASES.stock_schema_unavailable, STOCK_ALIASES.stock_transaction_outcome_unknown)
})

await runTest('uncertain catalog price HTTP result keeps 503, original-request wording and stable code in Khmer', async () => {
  const products = read(WORKER, 'routes', 'products.ts')
  assert.ok(products.includes(`error: '${EN.bulk_price_outcome_unknown}', code: 'bulk_price_outcome_unknown' }, 503)`))
  uiLanguage = 'km'; packServed = KM
  const error = refusal('bulk_price_outcome_unknown', EN.bulk_price_outcome_unknown, 503)
  await lang.restateBranchRefusal(error)
  assert.equal(error.message, KM.bulk_price_outcome_unknown)
  assert.equal(error.status, 503)
  assert.equal(error.code, 'bulk_price_outcome_unknown')
})

await runTest('every code is one the Worker really sends, with the pack English as its sentence', () => {
  const planSources = ['stockSession.ts', 'returnCreateAction.ts', 'importEngine.ts'].map(file => read(WORKER, 'lib', file)).join('\n')
  for (const code of PLAN_CODES) { assert.ok(planSources.includes(code)); assert.ok(planSources.includes(EN[code]), code) }
  const guards = read(WORKER, 'lib', 'branchRoleGuards.ts')
  const fees = read(WORKER, 'routes', 'fees.ts')
  const sales = read(WORKER, 'routes', 'sales.ts')
  for (const code of ['branch_not_sellable', 'sale_branch_mismatch', 'sale_identity_conflict', 'unrecorded_stock_line_invalid']) {
    assert.ok(guards.includes(`= '${code}'`), `${code} is a branchRoleGuards.ts code`)
  }
  for (const code of ['fee_branch_invalid', 'fee_sale_invalid', 'fee_sale_branch_mismatch']) {
    assert.ok(fees.includes(`code: '${code}'`), `${code} is a fees.ts code`)
    assert.ok(fees.includes(`error: '${EN[code]}'`), `fees.ts sends the pack English for ${code}`)
  }
  assert.equal((sales.match(/NOT_SELLING_BRANCH_BODY, 400\)/g) || []).length, 8, 'every sale refusal of a non-selling branch is the coded body')
  const effect = read(WORKER, 'lib', 'branchEffect.ts')
  for (const code of REDIRECT_CODES) {
    const constant = new RegExp(`export const (BRANCH_[A-Z_]+)_CODE = '${code}'`).exec(effect)
    assert.ok(constant, `${code} is a branchEffect.ts code`)
    const english = new RegExp(`export const ${constant[1]}_ERROR = '([^']+)'`).exec(effect)
    assert.equal(english?.[1], EN[code], `branchEffect.ts sends the pack English for ${code}`)
  }
  assert.equal((sales.match(/SALE_BRANCH_MISMATCH_BODY, 400\)/g) || []).length, 4, 'every header/line branch disagreement is the coded body')
  const stepUp = read(WORKER, 'lib', 'destructiveStepUp.ts')
  assert.ok(read(WORKER, 'routes', 'system.ts').includes(`code: 'reset_actor_changed', error: '${EN.reset_actor_changed}'`), 'system.ts sends the pack English for a stopped reset')
  for (const code of RESET_REFUSALS) assert.ok(read(WORKER, 'routes', 'system.ts').includes(`refuseReset(c, '${code}', '${EN[code]}'`), `system.ts sends the pack English for ${code}`)
  assert.ok(read(WORKER, 'routes', 'system.ts').includes(`code: 'reset_outcome_unknown', error: '${EN.reset_outcome_unknown}'`))
  assert.ok(stepUp.includes("REPAIR_INTEGRITY_PERMISSION_CODE = 'repair_integrity_restore_permission_required'"), 'the data-repair permission refusal is destructiveStepUp.ts code')
  assert.ok(stepUp.includes("REPAIR_INTEGRITY_PERMISSION_ERROR = '" + EN.repair_integrity_restore_permission_required + "'"), 'destructiveStepUp.ts sends the pack English for it')
})

await runTest('the merge-permission refusal is the Worker\'s own coded 403, with the pack English as its sentence', () => {
  // cloudflare/src/routes/products.ts PRODUCT_MERGE_PERMISSION_REFUSAL, returned by identityFoldRefusal before the review queue.
  const route = read(WORKER, 'routes', 'products.ts')
  assert.ok(route.includes(`error: '${EN.product_merge_permission_required}',`), 'the Worker sends the pack English word for word')
  assert.ok(route.includes("code: 'product_merge_permission_required',"))
  assert.ok(route.includes('return c.json(PRODUCT_MERGE_PERMISSION_REFUSAL, 403)'), 'refused with 403, not queued')
})

await runTest('the merge-permission refusal says what to do next, in both languages, and a text-only surface maps it too', () => {
  // The refusal pattern: why it was refused AND the way forward (change the identity, or ask someone who can merge).
  assert.match(EN.product_merge_permission_required, /Change the name or barcode, or ask someone who can merge products\.$/)
  assert.match(KM.product_merge_permission_required, /សូមប្ដូរឈ្មោះ ឬបាកូដ ឬសុំអ្នកដែលអាចបញ្ចូលផលិតផលចូលគ្នាបាន។$/)
  assert.equal(branchRuleMessageKey(EN.product_merge_permission_required), 'product_merge_permission_required')
  assert.equal(localizeBranchRuleError(`Could not update the product: ${EN.product_merge_permission_required}`, key => KM[key]), KM.product_merge_permission_required)
})

await runTest('on a Khmer screen each refusal becomes the Khmer pack text, keeping its code and status', async () => {
  uiLanguage = 'km'; packServed = KM
  for (const code of CODES) {
    const error = refusal(code, EN[code])
    const out = await lang.restateBranchRefusal(error)
    assert.equal(out, error, 'the same error object is rethrown, so every catch that checks identity or fields still works')
    assert.equal(out.message, KM[code], code)
    assert.equal(out.code, code); assert.equal((out as { status?: number }).status, 400)
  }
})

await runTest('on an English screen the Worker sentence is left alone and no pack is loaded', async () => {
  uiLanguage = 'en'; packLoads = 0
  for (const code of CODES) assert.equal((await lang.restateBranchRefusal(refusal(code, EN[code]))).message, EN[code])
  uiLanguage = ''
  assert.equal((await lang.restateBranchRefusal(refusal('branch_not_sellable', 'x'))).message, 'x')
  assert.equal(packLoads, 0)
})

await runTest('any other refusal is untouched: another code, no code, a prototype name', async () => {
  uiLanguage = 'km'; packServed = KM
  for (const code of ['write_conflict', 'transfer_direction_invalid', 'canonical_branch_configuration_invalid', null, undefined, 'toString', 'constructor', 42]) {
    assert.equal((await lang.restateBranchRefusal(refusal(code, 'Worker English'))).message, 'Worker English', String(code))
  }
})

await runTest('a pack without the key, or one that cannot load, keeps the Worker English', async () => {
  uiLanguage = 'km'
  packServed = {}
  assert.equal((await lang.restateBranchRefusal(refusal('fee_branch_invalid', 'Worker English'))).message, 'Worker English')
  packServed = { fee_branch_invalid: '   ' }
  assert.equal((await lang.restateBranchRefusal(refusal('fee_branch_invalid', 'Worker English'))).message, 'Worker English', 'a blank value is not a translation')
  packServed = KM
})

await runTest('http.ts restates before it throws, so every surface that shows error.message is covered', () => {
  const http = read(FRONTEND, 'src', 'api', 'http.ts')
  // Loaded on the refusal path only (dynamic import) so the storefront catalog closure does not carry it.
  assert.ok(http.includes("import('./branchRefusalLanguage.ts')"), 'loaded lazily')
  assert.ok(!http.split(String.fromCharCode(10)).some((line) => line.startsWith('import ') && line.includes('branchRefusalLanguage')), 'never a static import')
  // restateInKhmer (http.ts) is the one place that calls restateBranchRefusal, for the app's own refusals and for a body that is not JSON.
  assert.ok(http.includes('await language.restateBranchRefusal(error)'), 'the helper restates by code')
  const call = http.indexOf('await restateInKhmer(apiError)')
  assert.ok(call > http.indexOf('const apiError = createApiError(res.status, parsed, text)'), 'after the error is built')
  assert.ok(call < http.indexOf('throw apiError || new Error('), 'and before it is thrown')
})

await runTest('surfaces that localize by t() map the new codes and the old English a Worker in flight still sends', () => {
  const t = (key: string) => KM[key]
  for (const code of CODES) assert.equal(branchRuleErrorKey({ code, message: 'anything' }), code)
  for (const [old, key] of [
    ['Sales can only be recorded at the Shop. Transfer Warehouse stock to the Shop first.', 'branch_not_sellable'],
    ['Every expense must use the active Shop branch.', 'fee_branch_invalid'],
    ['Choose an existing sale recorded at the Shop.', 'fee_sale_invalid'],
    ['The linked sale and expense must use the same Shop branch.', 'fee_sale_branch_mismatch'],
    ['The sale header and every line must use the same Shop branch.', 'sale_branch_mismatch'],
    ['The sale header and every added line must use the same Shop branch.', 'sale_branch_mismatch'],
    ['The sale header and every amended line must use the same Shop branch.', 'sale_branch_mismatch'],
    ['The sale header and replacement line must use the same Shop branch.', 'sale_branch_mismatch'],
    ['The Shop or batch changed while this sale was being recorded. Refresh the sale and pick the current batch before trying again.', 'sale_identity_conflict'],
    ['Unrecorded stock must be a regular Shop sale line.', 'unrecorded_stock_line_invalid'],
  ] as const) {
    assert.equal(branchRuleMessageKey(old), key, old)
    assert.equal(localizeBranchRuleError(`Could not update the sale: ${old}`, t), KM[key], 'a wrapped message is restated whole')
  }
})

await runTest('bulk job status strings translate by exact code without classifying arbitrary error text', () => {
  for (const code of BULK_CODES) {
    assert.equal(localizeBranchRuleError(code, key => KM[key]), KM[code])
    assert.equal(localizeBranchRuleError(code, key => EN[key]), EN[code])
  }
  for (const text of ['constructor', 'toString', 'bulk_delete_queue_resume_required_extra']) {
    assert.equal(branchRuleErrorKey(text), null)
    assert.equal(localizeBranchRuleError(text, key => KM[key]), text)
  }
  const products = read(FRONTEND, 'src', 'components', 'products', 'Products.tsx')
  assert.ok(products.includes('localizeBranchRuleError(status.lastError, t)'), 'the polling consumer translates the saved job code')
  const route = read(WORKER, 'routes', 'products.ts')
  assert.ok(route.includes("code === 'bulk_delete_queue_unavailable'"), 'admission failure preserves the stable code')
})

await runTest('a refusal that quotes a reason or a figure uses the exact words the screen draws', () => {
  const screen = (file: string) => read(FRONTEND, 'src', 'components', 'sales', file)
  assert.ok(screen('CancelSaleFields.tsx').includes("['other', 'cancel_reason_other', 'Other']"), 'the cancel reason is drawn from cancel_reason_other')
  assert.ok(screen('SaleDetailModal.tsx').includes("translateOr('delivery_actual_cost',"), 'the cost figure is labelled from delivery_actual_cost')
  assert.ok(KM.sale_reason_note_required.includes(`«${KM.cancel_reason_other}»`), 'Khmer quotes the reason as listed')
  assert.ok(EN.sale_reason_note_required.includes(`"${EN.cancel_reason_other}"`), 'English quotes the reason as listed')
  assert.ok(KM.delivery_cost_unchanged.includes(KM.delivery_actual_cost), 'Khmer names the figure as labelled')
  assert.ok(EN.delivery_cost_unchanged.toLowerCase().includes(EN.delivery_actual_cost.toLowerCase()), 'English names the figure as labelled')
})

await runTest('the admin-only status refusal says stock is not moved, never that there is no stock', () => {
  assert.match(EN.sale_status_no_stock_admin_only, /without moving stock\.$/)
  assert.ok(KM.sale_status_no_stock_admin_only.includes('ដោយមិនផ្លាស់ប្ដូរស្តុក'))
})

if (failed) { console.error(`${failed} test(s) failed`); process.exit(1) }
console.log('branch refusal language tests passed')
