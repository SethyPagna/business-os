import type { InventoryCheckFilters } from './InventoryCheckControls.tsx'

/** What a new count session will be taken from, in words: search and every chosen filter. */
export function describeCountScope(t: (key: string) => string, args: { query: string; filters: InventoryCheckFilters; stateApplies: boolean }): string {
  const { query, filters } = args
  const stateText: Record<string, string> = { not_checked: t('inventory_check_status_not_checked'), in_check: t('inventory_check_status_in_check'), waiting: t('inventory_check_approval_pending'), pending: t('inventory_check_approval_pending'), ok: t('inventory_check_status_ok'), issue: t('inventory_check_status_differs') }
  const stockText: Record<string, string> = { in_stock: t('in_stock'), low_stock: t('low_stock'), out_of_stock: t('out_of_stock') }
  // A filter can hold several choices (a comma list): each is said in words.
  const said = (value: string, names: Record<string, string> = {}) => value.split(',').map(word => names[word] ?? word).join(', ')
  const parts = [
    query.trim() && `${t('search')}: ${query.trim()}`,
    args.stateApplies && filters.checkState && `${t('inventory_check_state')}: ${said(filters.checkState, stateText)}`,
    filters.stockState && `${t('stock_status')}: ${said(filters.stockState, stockText)}`,
    filters.brand && `${t('brand')}: ${said(filters.brand)}`,
    filters.category && `${t('category')}: ${said(filters.category)}`,
  ]
  return parts.filter(Boolean).join(' · ')
}
