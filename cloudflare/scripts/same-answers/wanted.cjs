'use strict'
// What a manager or a cashier is not shown on purpose though the page opens for them, by address and field, each with its reason. One line for each: a group would hide the next
// field that is emptied by mistake. '[]' is a whole row, '[] (search)' a row that only a search leaves out, '' the whole answer.
const COST = 'tells how a cost was worked out, for who may see costs', NAMES = 'names of staff are for the administrator', SUPPLIER = 'the supplier of a product is for who may see suppliers'
const PRECISION = 'how exactly cost and profit were added up, for who may see costs; no page reads it', DOCTOR = 'whether the keys of the shop can be kept safe, for the administrator', OWN = 'the record of the person who asks, not of the administrator'
const WANTED = {
  '/api/action-history': { 'items[]': 'everybody sees their own acts' },
  '/api/action-history/:id/details': { '': 'everybody opens their own acts' },
  '/api/analytics': { 'lossPeriods[]': COST, 'totals.money_precision_mode': PRECISION, 'prevTotals.money_precision_mode': PRECISION },
  '/api/auth/bootstrap': { 'user.updated_at': OWN },
  '/api/auth/me': { 'user.updated_at': OWN },
  '/api/batches': { 'batches[].supplier_name': SUPPLIER },
  '/api/dashboard/startup': { 'analytics.lossPeriods[]': COST, 'analytics.totals.money_precision_mode': PRECISION, 'analytics.prevTotals.money_precision_mode': PRECISION },
  '/api/files': { 'items[].created_by_name': NAMES },
  '/api/import-jobs': { 'jobs[]': 'a file of products, stock or sales holds costs: its import is listed for who may see costs' },
  '/api/inventory-checks/list': { 'items[].supplier': SUPPLIER, 'items[].lots[].supplier_name': SUPPLIER },
  '/api/inventory-checks/overlay': { 'items[].check.by': NAMES },
  '/api/inventory-checks/products': { 'items[].check_by': NAMES },
  '/api/inventory-checks/sessions': { 'items[]': 'asked for "mine" each person gets their own counts', 'items[].creator_name': NAMES, 'items[].review.approved_by_name': NAMES },
  '/api/inventory-checks/sessions/:id': { 'review.approved_by_name': NAMES },
  '/api/inventory-checks/sessions/:id/history': { 'items[].actor_name': NAMES },
  '/api/notes': { 'notes[]': 'everybody has their own notes' },
  '/api/notifications/summary': { 'sections[]': 'a part of the bell belongs to a page this person may not open' },
  '/api/portal-telegram': { '': 'the connection with Telegram is for the administrator, and says to others that it is not there' },
  '/api/products': { '[].supplier': SUPPLIER },
  '/api/products/bootstrap': { 'filters.suppliers[]': SUPPLIER, 'items[].supplier': SUPPLIER },
  '/api/products/filters': { 'suppliers[]': SUPPLIER },
  '/api/products/merge-duplicates/preview': { 'costReview.groups[]': COST, 'costReview.reviewed_digest': COST, 'groups[].costAuthority.source': COST },
  '/api/products/possible-duplicates/merge-preview': { 'costReview.reviewed_digest': COST, 'identity.costVerdict': COST },
  '/api/products/search': { 'items[].supplier': SUPPLIER, 'items[].lots[].supplier_name': SUPPLIER, 'tagged_lots[]': 'goods set aside (broken and so on) are for who may open Stock' },
  '/api/reports/business-summary/sales': { 'rows[].money_precision_mode': PRECISION },
  '/api/reports/grouped': { 'rows[].money_precision_mode': PRECISION, 'totals.money_precision_mode': PRECISION },
  '/api/reports/overview': { 'expenses.by_type[]': 'expenses are for who may open Expenses', 'sales.totals.money_precision_mode': PRECISION },
  '/api/reports/periods': { 'rows[]': 'a day without a sale is there only for its losses at cost, for who may see costs', 'rows[].money_precision_mode': PRECISION },
  '/api/sales': { '[].creation_snapshot_json': 'the sealed record of how a sale was made holds costs; no page reads it' },
  '/api/shifts/:id/history': { 'shift.reconciliation_source': 'the money of a shift is for who may manage shifts' },
  '/api/system/audit-logs': { 'items[] (search)': 'a search does not look inside a text that holds a cost: its finding would tell that the figure occurs', 'items[].details{}.cost_review.kind': COST, 'items[].details{}.cost_review.merge_operation_id': COST, 'items[].details{}.cost_review.operation_key': COST, 'items[].details{}.cost_review.root_key': COST },
  '/api/system/integration-doctor': { 'checks.secretEncryption.message': DOCTOR, 'checks.secretEncryption.status': DOCTOR, 'item.checks.secretEncryption.message': DOCTOR, 'item.checks.secretEncryption.status': DOCTOR },
}

// What the new version answers otherwise on purpose, by address and field, each with its reason; any other difference counts against it. Emptied when a release is live.
const DISCOUNT = 'the discount on items counts every piece of a line; the right sum is held against the books in test-exact-one-figure-pure.cjs and test-report-line-discount-pure.cjs'
const CHANGED = {
  '/api/analytics': { 'body.periodData[].item_discount_usd': DISCOUNT, 'body.periodData[].total_discount_usd': DISCOUNT, 'body.totals.item_discount_usd': DISCOUNT, 'body.totals.pending_item_discount_usd': DISCOUNT, 'body.totals.total_discount_usd': DISCOUNT },
  '/api/dashboard/startup': { 'body.analytics.periodData[].item_discount_usd': DISCOUNT, 'body.analytics.periodData[].total_discount_usd': DISCOUNT, 'body.analytics.totals.item_discount_usd': DISCOUNT, 'body.analytics.totals.pending_item_discount_usd': DISCOUNT, 'body.analytics.totals.total_discount_usd': DISCOUNT },
  '/api/reports/business-summary/sales': { 'body.rows[].item_discount_usd': DISCOUNT },
  '/api/reports/grouped': { 'body.rows[].item_discount_usd': DISCOUNT, 'body.rows[].pending_item_discount_usd': DISCOUNT, 'body.rows[].total_discount_usd': DISCOUNT, 'body.totals.item_discount_usd': DISCOUNT, 'body.totals.pending_item_discount_usd': DISCOUNT, 'body.totals.total_discount_usd': DISCOUNT },
  '/api/reports/overview': { 'body.sales.totals.item_discount_usd': DISCOUNT, 'body.sales.totals.pending_item_discount_usd': DISCOUNT, 'body.sales.totals.total_discount_usd': DISCOUNT },
  '/api/reports/periods': { 'body.rows[].item_discount_usd': DISCOUNT, 'body.rows[].pending_item_discount_usd': DISCOUNT, 'body.rows[].total_discount_usd': DISCOUNT },
  '/api/sales/daily-report': { 'body.days[].item_discount_usd': DISCOUNT, 'body.days[].total_discount_usd': DISCOUNT },
  '/api/sales/day-report': { 'body.totals.item_discount_usd': DISCOUNT, 'body.totals.pending_item_discount_usd': DISCOUNT, 'body.totals.total_discount_usd': DISCOUNT },
  '/api/sales/stats-strip': { 'body.totals.item_discount_usd': DISCOUNT, 'body.totals.pending_item_discount_usd': DISCOUNT, 'body.totals.total_discount_usd': DISCOUNT },
}
module.exports = { WANTED, CHANGED }
