// DELETE /api/delivery-contacts/:id answers 409 { code: 'contact_has_sales' } for a delivery person a sale or delivery fee still names.
// Every surface that deletes one (the delete button, undo of an add, redo of a delete, bulk delete and its redo) shows the translated
// sentence, never the server's English text.
export const DELIVERY_HAS_SALES_CODE = 'contact_has_sales'

type Translate = (key: string, fallback: string) => string

export function isDeliveryHasSalesRefusal(error: unknown): boolean {
  return Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === DELIVERY_HAS_SALES_CODE
}

// The same refusal with the translated message (code and status kept); any other error is returned unchanged.
export function localizeDeliveryHasSalesRefusal<E>(error: E, tr: Translate): E | Error {
  if (!isDeliveryHasSalesRefusal(error)) return error
  const original = error as unknown as { message?: unknown; status?: unknown }
  return Object.assign(new Error(tr('delivery_contact_has_sales', String(original.message || ''))), { code: DELIVERY_HAS_SALES_CODE, status: original.status })
}

// DELETE /api/customers/:id and /api/suppliers/:id answer 409 { code: 'contact_has_history' } for a contact with sales,
// returns, points, stock, invoices or a website account. Same rule as above: the translated sentence on every surface.
export const CONTACT_HAS_HISTORY_CODE = 'contact_has_history'

export type HistoryRefusalKey = 'customer_has_history' | 'supplier_has_history'

export function isContactHistoryRefusal(error: unknown): boolean {
  return Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === CONTACT_HAS_HISTORY_CODE
}

export function localizeContactHistoryRefusal<E>(error: E, tr: Translate, key: HistoryRefusalKey): E | Error {
  if (!isContactHistoryRefusal(error)) return error
  const original = error as unknown as { message?: unknown; status?: unknown }
  return Object.assign(new Error(tr(key, String(original.message || ''))), { code: CONTACT_HAS_HISTORY_CODE, status: original.status })
}

// A list row that already shows history (a website account, or points earned or spent): no Delete is offered for it.
// A row that shows none can still be refused by the server.
export function customerRowShowsHistory(row: object): boolean {
  const fields = row as Record<string, unknown>
  return Boolean(fields.portal_account)
    || ['points_balance', 'points_earned', 'points_redeemed', 'points_rewarded', 'points_deducted'].some((key) => Number(fields[key] || 0) !== 0)
}

// The bulk toast when some were refused for their history: names them, at most five.
export function contactBulkKeptMessage(tr: Translate, deleted: number, notDeleted: number, keptNames: string[]): string {
  const names = keptNames.slice(0, 5).join(', ') + (keptNames.length > 5 ? ` +${keptNames.length - 5}` : '')
  return tr('contacts_bulk_kept_history', 'Deleted {deleted}, {failed} not deleted. Kept because they have history: {names}')
    .replace('{deleted}', String(deleted)).replace('{failed}', String(notDeleted)).replace('{names}', () => names)
}

// "Deleted 3, 2 not deleted." plus, when any refusal was the has-sales one, what to do instead.
export function deliveryBulkDeleteMessage(tr: Translate, deleted: number, notDeleted: number, anyOnSales: boolean): string {
  const head = tr('delivery_contacts_bulk_partial', 'Deleted {deleted}, {failed} not deleted.')
    .replace('{deleted}', String(deleted)).replace('{failed}', String(notDeleted))
  return anyOnSales ? `${head} ${tr('delivery_contact_has_sales', '')}`.trim() : head
}
