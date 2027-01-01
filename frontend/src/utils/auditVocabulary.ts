// The ONE vocabulary for audit rows: what an action is called, and what a
// record TYPE is called, in both language packs.
//
// Two readers now need these words -- the Audit Log page and the per-record
// Records floats (a return, a product, a contact) -- and before this module
// only the page had them, inline, and only for actions. Entities were rendered
// by Title-Casing the raw column: `delivery_contact` printed "Delivery
// Contact" in the Khmer pack too, on the one filter whose whole job is letting
// someone pick the kind of record they are looking for.
//
// Rules:
//   1. A key here maps to an EXISTING pack key wherever the app already has
//      that word. A second Khmer string for "Product" is a second thing to
//      keep correct.
//   2. An unknown action/entity falls back to the readable Title Case, never
//      to a raw snake_case identifier and never to a blank. The vocabulary is
//      open by construction -- it comes from whatever rows the table holds --
//      so the fallback is the normal path for anything new, not an error.

/** `(key, fallback) => translated`, the shape every caller here already has. */
export type LabelFn = (key: string, fallback: string) => string

/** snake_case / camelCase -> "Title Case Words". The universal fallback. */
export function titleCaseIdentifier(raw: string): string {
  return String(raw || '')
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .replace(/\b\w/g, (match) => match.toUpperCase())
}

/**
 * audit_logs.action -> [pack key, English fallback].
 *
 * Lifted verbatim from AuditLog.tsx's own inline map so the page's labels do
 * not change; it now has one more consumer instead of one more copy.
 */
export const AUDIT_ACTION_LABELS: Record<string, [string, string]> = {
  create: ['create', 'Create'],
  update: ['edit', 'Update'],
  delete: ['delete', 'Delete'],
  sale: ['sale', 'Sale'],
  login: ['login', 'Login'],
  logout: ['logout', 'Logout'],
  // Wrong passwords and codes, one line per account and hour (cloudflare/src/lib/signInFailureLog.ts).
  login_failed: ['login_failed', 'Failed sign-in'],
  stock_add: ['stock_in', 'Stock Add'],
  stock_remove: ['stock_out', 'Stock Remove'],
  stock_adjust: ['adjust_stock', 'Adjust'],
  stock_set: ['adjust_stock', 'Set stock'],
  stock_in_line_edit: ['stock_in_line_edit_action', 'Stock-in line edit'],
  bulk_import: ['bulk_import', 'Bulk Import'],
  image_import: ['image_import', 'Image Import'],
  upload: ['upload_file', 'Upload'],
  data_reset: ['data_reset', 'Data Reset'],
  factory_reset: ['factory_reset', 'Factory Reset'],
  transfer: ['stock_transfer', 'Transfer'],
  reset_password: ['reset_password', 'Reset Password'],
  repair: ['repair', 'Repair'],
  return: ['returns', 'Return'],
  // Replays. The Audit Log page printed these as "action undo" -- the pack has
  // owned both words since the sale float shipped.
  action_undo: ['undo', 'Undo'],
  action_redo: ['redo', 'Redo'],
  // A protected action (restore, reset, retention change, forced maintenance clear) that the admin or password check refused.
  step_up_refused: ['step_up_refused', 'Protected action refused'],
  discount_confirmed: ['discount_confirmed', 'Discount given'],
  return_confirmed: ['record_kind_return_confirmed', 'Return confirmed'],
  // The steps of a request for a discount (cloudflare/src/lib/discountApproval.ts).
  discount_asked: ['audit_discount_asked', 'Discount asked for'],
  discount_approved: ['audit_discount_approved', 'Discount approved'],
  discount_changed: ['audit_discount_changed', 'Another price approved'],
  discount_rejected: ['audit_discount_rejected', 'Discount rejected'],
  discount_withdrawn: ['audit_discount_withdrawn', 'Request withdrawn'],
  // A request sent back to the person who asked, and one they dropped (cloudflare/src/routes/reviewQueue.ts).
  send_back: ['audit_send_back', 'Request sent back'],
  withdraw: ['audit_discount_withdrawn', 'Request withdrawn'],
  resubmit: ['review_sent_again', 'Sent again'],
  // 6.0.992: a locked return's money details were updated (never "format" on screen, owner 27 Oct 2026).
  return_money_convert: ['return_convert_title', 'Update money details'],
  // 6.0.1041: a read-switch flip (PUT /api/runtime/read-switches) writes this action under the 'read_switch' entity.
  read_switch_set: ['read_switch_changed', 'Switch updated'],
  // 6.0.2085: an administrator's rebuild of a range of the stored daily sales totals (POST /api/system/sales-daily/rebuild) writes this action under the 'system' entity.
  sales_daily_rebuild: ['sales_daily_rebuilt', 'Daily sales totals rebuilt'],
  // A return or a cancelled sale brought a removed product back; taking its units away again removed it again.
  product_removal_undo: ['audit_product_back', 'Product back on the list'],
  product_removal_redo: ['audit_product_removed_again', 'Product removed again'],
  // The rest of what the server writes on a product (tests/stockRecordWords.test.ts reads the server for the list).
  fold: ['audit_fold', 'Merged into this product'],
  conflict_mark: ['audit_conflict_mark', 'Marked for review'],
  conflict_unmark: ['audit_conflict_unmark', 'Review mark removed'],
  fill_details: ['audit_fill_details', 'Details filled in'],
  merge_brand_spellings: ['audit_merge_brand_spellings', 'Brand spelling merged'],
  undo: ['undo', 'Undo'],
  stock_revert: ['audit_stock_revert', 'Stock change undone'],
  stock_movement_reason_edit: ['audit_reason_edit', 'Reason changed'],
  stock_tagged_dispose: ['audit_tagged_dispose', 'Tagged stock discarded'],
  stock_tagged_restore: ['audit_tagged_restore', 'Tagged stock restored'],
  supplier_backfill: ['audit_supplier_backfill', 'Supplier added'],
  load_product_proposals: ['audit_load_product_proposals', 'Proposals loaded'],
  remove_product_proposals: ['audit_remove_product_proposals', 'Proposals removed'],
  wire_images: ['audit_wire_images', 'Pictures added'],
  unwire_images: ['audit_unwire_images', 'Pictures removed'],
  merge_duplicate: ['audit_merge_duplicate', 'Duplicate merged'],
  zero_quantity_delete: ['audit_zero_delete', 'Empty product removed'],
  lookup_replace: ['audit_lookup_replace', 'Name replaced'],
  cost_override: ['audit_cost_override', 'Cost changed by hand'],
  stock_revert_repair_before: ['audit_stock_repair_before', 'Before stock repair'],
  stock_revert_repair: ['audit_stock_repair', 'Stock repaired'],
  branch_cutover_approved_fold: ['audit_branch_fold', 'Merged in the branch change'],
  branch_cutover_inactive_fold: ['audit_branch_fold', 'Merged in the branch change'],
  // An administrator said what an old removal counts as (cloudflare/src/lib/lossSorting.ts), took it back, or gave it again.
  loss_sort: ['audit_old_losses_sorted', 'Old losses sorted'],
  loss_sort_undo: ['undo', 'Undo'],
  loss_sort_redo: ['redo', 'Redo'],
}

/**
 * audit_logs.entity (or the legacy table_name) -> [pack key, English fallback].
 *
 * Every entity that writes a before/after row is listed. That set is not a
 * guess: cloudflare/src/lib/audit.ts's changedFields() is called by users,
 * roles, products, contacts (customer / supplier / delivery_contact),
 * promotions, settings, fees and returns, and the transfer, stock-session,
 * shift and sale writers were already recording their own pairs. A fixture per
 * entity is pinned in frontend/tests/auditLogEntityLabels.test.ts.
 */
export const AUDIT_ENTITY_LABELS: Record<string, [string, string]> = {
  product: ['product', 'Product'],
  product_group: ['product_group', 'Product Group'],
  product_batch: ['batch', 'Received date'],
  product_image: ['image', 'Image'],
  customer: ['customer', 'Customer'],
  supplier: ['supplier', 'Supplier'],
  delivery_contact: ['delivery_contact', 'Delivery Contact'],
  user: ['user', 'User'],
  role: ['role', 'Role'],
  promotion: ['promotion', 'Promotion'],
  promotion_rule: ['promotion', 'Promotion'],
  settings: ['settings', 'Settings'],
  fee: ['expense', 'Expense'],
  fee_label: ['expense', 'Expense'],
  fee_type: ['expense', 'Expense'],
  return: ['return', 'Return'],
  // The create row is written under its own entity because it is keyed by a
  // receipt id; to a reader it is the same kind of record.
  return_create: ['return', 'Return'],
  return_reason: ['reason', 'Reason'],
  sale: ['sale', 'Sale'],
  sale_item: ['sale_item', 'Sale item'],
  discount_request: ['discount_request', 'Discount request'],
  stock: ['stock', 'Stock'],
  stock_transfer: ['stock_transfer', 'Stock Transfer'],
  stock_session: ['stock_in_session', 'Stock-in session'],
  shift_session: ['shift', 'Shift'],
  branch: ['branch', 'Branch'],
  brand: ['brand', 'Brand'],
  inventory: ['inventory', 'Inventory'],
  inventory_reason: ['reason', 'Reason'],
  backup: ['backup', 'Backup'],
  read_switch: ['read_switches_title', 'Read switches'],
  note: ['note', 'Note'],
  portal_submission: ['customer_photo', 'Customer photo'],
  file: ['files', 'Library'],
  audit_log: ['audit_log', 'Audit Log'],
  system: ['system', 'System'],
}

/** What an action is called, in the reader's language. */
export function auditActionLabel(action: unknown, label: LabelFn): string {
  const key = String(action ?? '').toLowerCase().trim()
  if (!key) return ''
  const entry = AUDIT_ACTION_LABELS[key]
  return entry ? label(entry[0], entry[1]) : titleCaseIdentifier(key)
}

/** What a record TYPE is called, in the reader's language. */
export function auditEntityLabel(entity: unknown, label: LabelFn): string {
  const key = String(entity ?? '').toLowerCase().trim()
  if (!key) return ''
  const entry = AUDIT_ENTITY_LABELS[key]
  return entry ? label(entry[0], entry[1]) : titleCaseIdentifier(key)
}
