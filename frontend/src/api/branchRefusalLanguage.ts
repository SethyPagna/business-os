// A Worker refusal that names a branch rule, restated in the UI language by its CODE.
//
// These refusals used to reach a Khmer screen as English, because most surfaces show error.message as the Worker wrote
// it: the sale writers' "not a selling branch" and "header and lines must use the same branch", the expense writers'
// branch refusals, and two POS refusals. Each now carries a stable code and a role-neutral English sentence that is the
// pack key's, word for word (cloudflare/src/lib/branchRoleGuards.ts; pinned by
// cloudflare/scripts/test-cutover-li-pack-parity-pure.cjs). api/http.ts calls this on every refused response, so a
// surface that shows error.message gets the pack text with no wiring of its own, the way actionHistoryTransport.ts
// restates a replay refusal. English is the Worker's own sentence, so only a Khmer UI loads a pack.
//
// This is deliberately a short list. A refusal with its own localizer (branchRuleErrors.ts's transfer and branch-edit
// codes, returns/helpers/returnRefusalError.ts, saleSubmitErrors.ts) is not restated here.
export const RESTATED_REFUSAL_KEYS: Readonly<Record<string, string>> = {
  stock_schema_unavailable: 'stock_receipt_unavailable',
  stock_transaction_outcome_unknown: 'stock_request_outcome_unknown',
  loyalty_points_disabled: 'loyalty_points_disabled',
  // A phone that came back masked (Contacts, sales, merge, duplicates): the Worker's sentence word for word (lib/phoneWriteGuard.ts).
  masked_phone_input: 'masked_phone_input',
  bulk_price_outcome_unknown: 'bulk_price_outcome_unknown',
  stock_session_query_budget_exceeded: 'stock_session_query_budget_exceeded',
  customer_return_over_plan_budget: 'customer_return_over_plan_budget',
  stock_import_unit_over_tier_budget: 'stock_import_unit_over_tier_budget',
  stock_import_reconcile_over_tier_budget: 'stock_import_reconcile_over_tier_budget',
  import_queue_required: 'import_queue_required',
  import_apply_permission_revoked: 'import_apply_permission_revoked',
  // A feature the shop's plan does not include (cloudflare/src/lib/productPlan.ts planRefusalBody).
  plan_feature_unavailable: 'plan_feature_unavailable',
  plan_limit_reached: 'plan_limit_reached',
  bulk_delete_queue_unavailable: 'bulk_delete_queue_unavailable',
  bulk_delete_queue_resume_required: 'bulk_delete_queue_resume_required',
  product_has_stock: 'product_has_stock',
  product_in_stock_in: 'product_in_stock_in',
  product_in_open_sale: 'product_in_open_sale',
  transfer_product_removed: 'transfer_product_removed',
  product_removed_or_merged: 'product_removed_or_merged',
  // A write that came without a usable request id (lib/stockMutationReceipt.ts): the pack says to reload and try again.
  client_request_id_required: 'client_request_id_required',
  invalid_client_request_id: 'invalid_client_request_id',
  // A second Save of a new product with other details (lib/stockMutationReceipt.ts PRODUCT_ALREADY_SAVED).
  product_already_saved: 'product_already_saved',
  // A Save that is still being recorded, and a create whose result is unknown (lib/productWrites.ts). Stock lines localize these codes themselves.
  stock_request_in_flight: 'request_still_saving',
  product_create_outcome_unknown: 'product_save_result_unknown',
  // A Set by received date the branch cannot give (lib/stockLotAdjustment.ts datesOverBranch).
  stock_dates_over_branch: 'stock_dates_over_branch',
  date_window_reversed: 'date_window_reversed',
  // The reason of a dated count or of a merge of duplicate rows, edited in Stock Change (PATCH /inventory/movements/:id/reason).
  movement_reason_locked: 'movement_reason_locked',
  // Sorting old losses (POST /inventory/unsorted-losses, and its Undo).
  loss_sorting_unknown: 'loss_sorting_unknown',
  loss_sorting_changed: 'loss_sorting_changed',
  promotion_rule_limit: 'promotion_rule_limit',
  promotion_rule_products: 'promotion_rule_products',
  // Too many requests from one network in a minute, refused before the database is read (lib/edgeLimit.ts).
  request_rate_limited: 'request_rate_limited',
  repair_integrity_restore_permission_required: 'repair_integrity_restore_permission_required',
  product_status_unsupported: 'product_status_unsupported',
  product_replacement_incomplete: 'product_replacement_incomplete',
  // PUT /products/:id that would fold the row into another product, by an editor whose merge switch is off.
  product_merge_permission_required: 'product_merge_permission_required',
  // Return money and product supplier refusals (6.0.930): the Worker sends these codes with an English sentence that is the pack key's, word for word.
  customer_return_owed_unreadable: 'customer_return_owed_unreadable',
  return_refund_khr_unavailable: 'return_refund_khr_unavailable',
  return_reopens_paid_sale_debt: 'return_reopens_paid_sale_debt',
  product_supplier_edit_required: 'product_supplier_edit_required',
  product_supplier_view_required: 'product_supplier_view_required',
  // Undo and Redo of a Conflicts decision without the right for it.
  product_conflicts_access_required: 'product_conflicts_access_required',
  zero_cost_rights_required: 'zero_cost_rights_required',
  // Return and supplier-return refusals (6.0.926 follow-up). The last three are the Worker's own sentence word for word; idempotency_conflict is shared by every request-id
  // refusal (about fifteen Worker sentences), so its pack text is one operator-language sentence for the whole class, not any one of them.
  idempotency_conflict: 'idempotency_conflict',
  // Six Worker sites (sales.ts: new sale, added lines, amendment; returns.ts: create twice, edit), four sentences, one meaning: the request or the
  // stored return is in the older money format and the sale no longer accepts it. The current app always sends v1, so the reader is never on an
  // old app -- one class sentence: nothing saved, keep the record, a manager or admin can update its money details (6.0.992). EditReturnModal shows the stored-return case before any edit.
  money_precision_review_needed: 'money_precision_review_needed',
  return_replacement_price_forbidden: 'return_replacement_price_forbidden',
  return_edit_replacement_floor: 'return_edit_replacement_floor',
  return_restore_exchange_credit: 'return_restore_exchange_credit',
  return_restore_sale_repriced: 'return_restore_sale_repriced',
  return_export_too_large: 'return_export_too_large',
  return_statement_changed: 'return_statement_changed',
  return_export_maintenance: 'return_export_maintenance',
  return_export_range_invalid: 'return_export_range_invalid',
  return_export_ids_invalid: 'return_export_ids_invalid',
  return_export_cursor_invalid: 'return_export_cursor_invalid',
  return_cancel_exchange_change: 'return_cancel_exchange_change',
  return_exchange_line_no_lot: 'return_exchange_line_no_lot',
  supplier_return_failed: 'supplier_return_failed',
  return_edit_failed: 'return_edit_failed',
  // An import file that would move stock, approved by a user without Adjust / receive at Full (6.0.926 / 6.0.946; the Worker's sentence word for word).
  product_import_stock_adjust_required: 'product_import_stock_adjust_required',
  // A changed default selling / wholesale price without products:price (PUT /products, the products import price gate).
  product_price_edit_required: 'product_price_edit_required',
  branch_not_sellable: 'branch_not_sellable',
  sale_branch_mismatch: 'sale_branch_mismatch',
  sale_identity_conflict: 'sale_identity_conflict',
  unrecorded_stock_line_invalid: 'unrecorded_stock_line_invalid',
  fee_branch_invalid: 'fee_branch_invalid',
  fee_sale_invalid: 'fee_sale_invalid',
  fee_sale_branch_mismatch: 'fee_sale_branch_mismatch',
  // The disabled-branch family (CUTOVER-LR). The redirect pair normally reaches the operator as the redirect float
  // (api/branchRedirect.ts); a surface without that host still gets the sentence in its language.
  branch_redirect_required: 'branch_redirect_required',
  branch_redirect_target_invalid: 'branch_redirect_target_invalid',
  branch_retired_no_successor: 'branch_retired_no_successor',
  branch_retired_damaged_stock: 'branch_retired_damaged_stock',
  // Sale writers' plain refusals (routes/sales.ts); each pack's English is the Worker's sentence word for word.
  sale_items_required: 'sale_items_required',
  sale_points_customer_required: 'sale_points_customer_required',
  sale_points_off: 'sale_points_off',
  sale_status_no_stock_admin_only: 'sale_status_no_stock_admin_only',
  sale_skip_stock_retired: 'sale_skip_stock_retired',
  sale_reason_note_required: 'sale_reason_note_required',
  sale_payment_only_not_paid: 'sale_payment_only_not_paid',
  sale_payment_separately: 'sale_payment_separately',
  sale_lines_limit: 'sale_lines_limit',
  delivery_driver_required: 'delivery_driver_required',
  delivery_amount_invalid: 'delivery_amount_invalid',
  delivery_cost_unchanged: 'delivery_cost_unchanged',
  delivery_fee_unchanged: 'delivery_fee_unchanged',
  sale_line_required: 'sale_line_required',
  sale_line_not_found: 'sale_line_not_found',
  sale_use_remove: 'sale_use_remove',
  discount_admin_only: 'discount_admin_only',
  sale_units_add_required: 'sale_units_add_required',
  sale_units_remove_required: 'sale_units_remove_required',
  sale_replacement_required: 'sale_replacement_required',
  sale_replacement_qty_required: 'sale_replacement_qty_required',
  reset_actor_changed: 'reset_actor_changed',
  reset_backup_not_ready: 'reset_backup_not_ready',
  reset_shop_changed: 'reset_shop_changed',
  reset_outcome_unknown: 'reset_outcome_unknown',
  reset_shift_open: 'reset_shift_open',
  reset_backup_not_restorable: 'reset_backup_not_restorable',
  // A sale line sold from damaged stock whose lot cannot give more, or can no longer take its units back (lib/saleTransitions.ts).
  damaged_stock_short: 'damaged_stock_short',
  damaged_stock_no_room: 'damaged_stock_no_room',
  // Units of a removed product that cannot bring it back (lib/removedProducts.ts); params.names fills the sentence.
  removed_product_merged: 'removed_product_merged',
  removed_product_twin: 'removed_product_twin',
}

// The database's own refusals (cloudflare/src/lib/sql/databaseText.ts, selectBackend.ts, d1DailyLimit.ts, maintenance.ts).
export const DATABASE_MESSAGE_KEYS: Readonly<Record<string, string>> = {
  database_move_in_progress: 'database_move_in_progress',
  database_usage_limit: 'database_usage_limit',
  database_unreachable: 'database_unreachable',
  database_backend_misconfigured: 'database_backend_misconfigured',
  database_error: 'database_error',
  // Many Worker sentences share this code; only the one that is the pack's word for word is restated.
  write_outcome_unknown: 'write_outcome_unknown_bar',
}

const UNKNOWN_OUTCOME_SENTENCE = 'Result unknown. Check the record first.'

async function kmPackValue(key: string): Promise<string | null> {
  try {
    const language = typeof document !== 'undefined' ? String(document.documentElement?.getAttribute('lang') || '').trim().toLowerCase() : ''
    if (!language.startsWith('km')) return null
    const pack = (await import('../lang/km.json')).default as Record<string, unknown>
    const value = pack[key]
    return typeof value === 'string' && value.trim() ? value : null
  } catch {
    return null
  }
}

/** A failure answered by something in front of the app (an HTML 503 page, a 1102, a 413...) or a daily-limit refusal: api/http.ts gives it the English
 *  sentence and the pack key in error.messageKey; this swaps in the Khmer one. */
export async function restateForeignBodyError<T extends Error & { messageKey?: unknown; pausedUntilText?: unknown }>(error: T): Promise<T> {
  const key = typeof error?.messageKey === 'string' ? error.messageKey : ''
  if (!key) return error
  const value = await kmPackValue(key)
  if (value) error.message = value.split('{time}').join(typeof error.pausedUntilText === 'string' ? error.pausedUntilText : '')
  return error
}

/** The operator went Back from the redirect float: "Nothing was changed. <branch> is disabled." in the UI language. */
export async function restateRedirectDeclined<T extends Error>(error: T, branchName: string): Promise<T> {
  const value = await kmPackValue('branch_redirect_declined')
  if (value) error.message = value.split('{branch}').join(branchName)
  return error
}

export async function restateBranchRefusal<T extends Error & { code?: unknown }>(error: T): Promise<T> {
  const code = typeof error?.code === 'string' ? error.code : ''
  const keys = Object.prototype.hasOwnProperty.call(RESTATED_REFUSAL_KEYS, code) ? RESTATED_REFUSAL_KEYS
    : Object.prototype.hasOwnProperty.call(DATABASE_MESSAGE_KEYS, code) ? DATABASE_MESSAGE_KEYS : null
  if (!keys) return error
  try {
    const language = typeof document !== 'undefined' ? String(document.documentElement?.getAttribute('lang') || '').trim().toLowerCase() : ''
    if (!language.startsWith('km')) return error
    const pack = (await import('../lang/km.json')).default as Record<string, unknown>
    if (code === 'write_outcome_unknown' && error.message !== UNKNOWN_OUTCOME_SENTENCE) return error
    const value = pack[keys[code]]
    const params = (error as { params?: Record<string, unknown> | null }).params
    if (typeof value === 'string' && value.trim()) error.message = value.replace(/\{(\w+)\}/g, (hole, name: string) => String(params?.[name] ?? hole))
  } catch {
    // Keep the Worker's English.
  }
  return error
}

// The browser's own sign-in guards (api/actorReadScope.ts), restated the same way by code. English is the guard's own
// sentence, word for word, so only a Khmer UI loads the pack.
export const ACTOR_GUARD_KEYS: Readonly<Record<string, string>> = {
  actor_session_quarantined: 'actor_session_quarantined',
  actor_owner_changed: 'actor_owner_changed',
  stale_read_scope: 'stale_read_scope',
}

export async function restateActorGuard<T extends Error & { code?: unknown }>(error: T): Promise<T> {
  const code = typeof error?.code === 'string' ? error.code : ''
  if (!code || !Object.prototype.hasOwnProperty.call(ACTOR_GUARD_KEYS, code)) return error
  const value = await kmPackValue(ACTOR_GUARD_KEYS[code])
  if (value) error.message = value
  return error
}
