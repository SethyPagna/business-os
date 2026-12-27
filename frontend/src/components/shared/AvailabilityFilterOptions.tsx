import type { FilterSection } from './FilterMenu'
import { isMultiActive } from '../../utils/multiSelect'

// Stock, Branch and Groups for Products and the till, built once. FilterMenu draws `parts` as three ordinary
// filters; `summary` and `active` describe the three together.

interface NamedOption {
  id?: string | number
  name?: unknown
  is_default?: unknown
}

export interface BuildAvailabilityFilterSectionParams {
  t?: (key: string) => string | undefined
  branches?: NamedOption[]
  stockFilter: string
  setStockFilter: (value: string) => void
  groupFilter?: string
  setGroupFilter?: (value: string) => void
  branchFilter: string
  setBranchFilter: (value: string) => void
}

export function buildAvailabilityFilterSection({
  t,
  branches = [],
  stockFilter,
  setStockFilter,
  groupFilter = 'all',
  setGroupFilter,
  branchFilter,
  setBranchFilter,
}: BuildAvailabilityFilterSectionParams): FilterSection {
  // t() returns the raw key itself (never undefined/empty) on a miss, so
  // `t(key) || fallback` never actually falls back -- same fix as
  // ProductDetailModal.tsx/ProductHistoryPreviewModal.tsx's T().
  const T = (key: string, fallback: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : fallback
  }
  // Some callers (older POS state) used 'grouped'/'parent'/'variant' as
  // synonyms for the "group" bucket -- normalize so the section's active
  // check lines up with whichever spelling a given page's state uses.
  const normalizedGroupFilter = ['grouped', 'parent', 'variant'].includes(groupFilter) ? 'group' : groupFilter

  const stockOptions = [
    { id: 'all', label: T('all', 'All'), active: stockFilter === 'all', onClick: () => setStockFilter('all') },
    { id: 'in_stock', label: T('in_stock', 'In Stock'), active: isMultiActive(stockFilter, 'in_stock'), onClick: () => setStockFilter('in_stock') },
    { id: 'healthy', label: T('healthy_stock', 'Healthy'), active: isMultiActive(stockFilter, 'healthy'), onClick: () => setStockFilter('healthy') },
    { id: 'low', label: T('low_stock', 'Low'), active: isMultiActive(stockFilter, 'low'), onClick: () => setStockFilter('low') },
    { id: 'out', label: T('out_of_stock', 'Out'), active: isMultiActive(stockFilter, 'out'), onClick: () => setStockFilter('out') },
  ]
  const groupOptions = [
    { id: 'all', label: T('all', 'All'), active: normalizedGroupFilter === 'all', onClick: () => setGroupFilter?.('all') },
    { id: 'group', label: T('groups', 'Groups'), active: isMultiActive(groupFilter, 'group'), onClick: () => setGroupFilter?.('group') },
    { id: 'standalone', label: T('standalone', 'Standalone'), active: isMultiActive(groupFilter, 'standalone'), onClick: () => setGroupFilter?.('standalone') },
  ]
  const branchOptions = [
    { id: 'all', label: T('all', 'All'), active: branchFilter === 'all', onClick: () => setBranchFilter('all') },
    ...branches.map((branch) => ({
      id: branch.id ?? String(branch.name),
      // default_label ("Default" / Khmer), not the bare `default` key: that one
      // is lowercase in en.json for StockAdjustModal/SuppliersTab and would
      // render "Main (default)" here instead of the established "Main (Default)".
      label: branch.is_default ? `${String(branch.name)} (${T('default_label', 'Default')})` : String(branch.name),
      active: isMultiActive(branchFilter, String(branch.id)),
      onClick: () => setBranchFilter(String(branch.id)),
    })),
  ]

  // Combined summary for the merged section's collapsed trigger row -- the
  // first active (non-"all") label found across the three, joined, so e.g.
  // "Healthy \u00b7 Groups" instead of a bare "3 selected" that wouldn't say
  // *which* three dimensions.
  const activeLabels = [
    stockFilter !== 'all' ? stockOptions.find((o) => o.active && o.id !== 'all')?.label : null,
    normalizedGroupFilter !== 'all' ? groupOptions.find((o) => o.active && o.id !== 'all')?.label : null,
    branchFilter !== 'all' ? branchOptions.find((o) => o.active && o.id !== 'all')?.label : null,
  ].filter((label): label is string => typeof label === 'string')
  const availabilitySummary = activeLabels.length ? activeLabels.join(' \u00b7 ') : T('all', 'All')
  const availabilityActive = stockFilter !== 'all' || normalizedGroupFilter !== 'all' || branchFilter !== 'all'

  return {
    id: 'availability',
    label: T('availability', 'Availability'),
    summary: availabilitySummary,
    active: availabilityActive,
    parts: [
      { id: 'availability-stock', label: T('stock', 'Stock'), options: stockOptions },
      ...(branches.length > 0 ? [{ id: 'availability-branch', label: T('branch', 'Branch'), options: branchOptions }] : []),
      { id: 'availability-group', label: T('groups', 'Groups'), options: groupOptions },
    ],
  }
}
