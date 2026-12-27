import type { ReactNode, Ref } from 'react'
import FilterMenu, { type FilterOption, type FilterSection } from '../shared/FilterMenu.tsx'
import { isMultiActive, toggleMultiValue } from '../../utils/multiSelect.ts'
import ScanSearchButton from '../shared/ScanSearchButton.tsx'
import SearchInput from '../shared/SearchInput.tsx'
import { isImeComposingKey } from '../../utils/imeComposition.ts'
import { groupToAsk, type GroupChoice } from './inventoryCheckGroups.ts'
import { dayLabel } from './inventoryCheckDays.ts'

export type InventoryCheckFilters = {
  branchId: string
  stockState: string
  /** not_checked | in_check | ok | issue; inside a session the three item states in_check | ok | issue. */
  checkState: string
  /** 'YYYY-MM-DD': only the products last counted on that Cambodia business day (the date chips in the Submit row, wired list only). '' = every date. */
  checkedOn?: string
  brand: string
  category: string
  sortBy: string
  sortDirection: 'asc' | 'desc'
  /** Group by (grouped list): '' is the default, the last checked date. */
  group?: GroupChoice
}
/** The five values that live inside the Filters menu next to Sort. */
const FILTER_KEYS = ['branchId', 'checkState', 'stockState', 'brand', 'category'] as const
const DEFAULT_SORT = { sortBy: 'name', sortDirection: 'asc' } as const

const isDefaultSort = (filters: Pick<InventoryCheckFilters, 'sortBy' | 'sortDirection'>) => filters.sortBy === DEFAULT_SORT.sortBy && filters.sortDirection === DEFAULT_SORT.sortDirection

/** How many Filters-menu choices are off their default: the five filters plus a non-default Sort. A fixed sole branch and the Issues tab's built-in status are not choices. */
export function countActiveFilters(filters: InventoryCheckFilters, shown: { branch: boolean; state: boolean; group?: boolean }): number {
  return FILTER_KEYS.filter(key => filters[key] !== '' && (key !== 'branchId' || shown.branch) && (key !== 'checkState' || shown.state)).length + (isDefaultSort(filters) ? 0 : 1) + (shown.group && (filters.group === 'category' || filters.group === 'none') ? 1 : 0)
}

type Fields = Record<'stock' | 'brand' | 'category', boolean>
type Props = {
  /** What the box shows. Typing is read by the page after a pause. */
  query: string
  onQueryChange: (value: string) => void
  /** Enter or a camera scan: the page reads at once and treats it as a scan. */
  onQuerySubmit: (value: string) => void
  /** The <input> itself, so the page can focus it and anchor the scanner-gun hook on it. */
  searchRef?: Ref<HTMLInputElement>
  /** Show the word beside the camera icon: Scan is the main action of an open count session. */
  scanLabelled?: boolean
  filters: InventoryCheckFilters
  onFiltersChange: (patch: Partial<InventoryCheckFilters>) => void
  onClear: () => void
  fields: Fields
  branches: Array<{ id: number; name: string }>
  brands?: string[]
  categories?: string[]
  /** Inside a session the status choices are that session's item states. */
  inSession?: boolean
  /** Whether the Check status choice exists at all: the server must speak the check-status contract, and the Issues tab is already "status = issue". */
  showStateFilter?: boolean
  /** The server capped a facet list: that section says so once, where the person is choosing. */
  limited?: Partial<Record<'brands' | 'categories', boolean>>
  /** The wired list (ic_wired) has no stock sort: Products has none, and Inventory never reads stock to order by it. */
  wired?: boolean
  /** The groupings the server offers for this list (capabilities.groupings): the Group by choice exists only when it names some. */
  groupings?: readonly string[]
  /** The dates products were last counted on, newest first, each with how many. They are a choice in Filters (owner, 27 Dec), not a row of their own. */
  days?: ReadonlyArray<{ day: string; count?: number }>
  checkedOn?: string
  onCheckedOn?: (day: string) => void
  /** Inside a task's bar: on a phone Scan and Filters are as large as Back beside them. */
  touch?: boolean
  /** The branch chip beside Search (All, one or several). Given, the branch is not also a Filters choice. */
  branchPick?: ReactNode
  t: (key: string) => string
}

export default function InventoryCheckControls({ query, onQueryChange, onQuerySubmit, searchRef, scanLabelled = false, filters, onFiltersChange, onClear, fields, branches, brands = [], categories = [], inSession = false, showStateFilter = true, limited = {}, wired = false, groupings, days = [], checkedOn = '', onCheckedOn, touch = false, branchPick, t }: Props) {
  const soleBranch = branches.length === 1
  // Stock state, check state, brand and category take several choices at once, with All alone (owner, 27 Dec 2026). The older list (ic_wired off) takes one.
  const choice = (key: typeof FILTER_KEYS[number], value: string, text: string): FilterOption => ({
    id: value === '' ? 'all' : value, label: text, active: value === '' ? filters[key] === '' : wired ? isMultiActive(filters[key], value) : filters[key] === value,
    onClick: () => { const next = value === '' || !wired ? value : toggleMultiValue(filters[key], value); onFiltersChange({ [key]: next === 'all' ? '' : next }) },
  })
  const section = (key: typeof FILTER_KEYS[number], text: string, options: Array<[string, string]>, searchable = false, capped = false): FilterSection => ({
    id: key, label: text, searchable, multiple: wired, description: capped ? t('inventory_check_filter_options_limited') : undefined,
    options: [choice(key, '', t('all')), ...options.map(([value, optionText]) => choice(key, value, optionText))],
  })

  // Sort is a display order, folded into Filters (owner rule 31 Aug): one choice of field + direction, limited to what the viewer may see.
  const sortChoice = (sortBy: string, sortDirection: 'asc' | 'desc', text: string): FilterOption => ({
    id: `${sortBy}-${sortDirection}`, label: text, active: filters.sortBy === sortBy && filters.sortDirection === sortDirection, onClick: () => onFiltersChange({ sortBy, sortDirection }),
  })
  const named = (key: string, field: string) => t(key).replace('{field}', field)
  const highLow = (sortBy: string, field: string): FilterOption[] => [
    sortChoice(sortBy, 'desc', named('sort_field_high_low', field)), sortChoice(sortBy, 'asc', named('sort_field_low_high', field)),
  ]
  const grouped = !!groupings?.length && groupToAsk(filters.group, groupings) !== null
  const groupChoiceOption = (value: GroupChoice, text: string, active: boolean): FilterOption => ({ id: `group-${value || 'checked'}`, label: text, active, onClick: () => onFiltersChange({ group: value }) })
  const sortOptions: FilterOption[] = [sortChoice('name', 'asc', t('sort_name_az')), sortChoice('name', 'desc', t('sort_name_za'))]
  if (fields.stock && !wired) sortOptions.push(...highLow('stock', t('stock')))
  // The date order of the checks is Group by: Last checked (a grouping, newest first), so Sort offers names and stock only.

  // With a grouping the grouping is the order: the Sort choice comes back with "No grouping".
  const sections: FilterSection[] = []
  if (groupings?.length) sections.push({ id: 'group', label: t('inventory_check_group_by'), options: [
    ...(groupings.includes('checked') ? [groupChoiceOption('', t('inventory_check_group_checked'), grouped && groupToAsk(filters.group, groupings) === 'checked')] : []),
    ...(groupings.includes('category') ? [groupChoiceOption('category', t('inventory_check_group_category'), groupToAsk(filters.group, groupings) === 'category')] : []),
    groupChoiceOption('none', t('inventory_check_group_none'), !grouped),
  ] })
  if (!grouped) sections.push({ id: 'sort', label: t('sort'), options: sortOptions })
  if (!soleBranch && !branchPick) sections.push({
    id: 'branchId', label: t('branch'), searchable: true,
    options: [{ id: 'all', label: t('all_branches'), active: filters.branchId === '', onClick: () => onFiltersChange({ branchId: '' }) },
      ...branches.map(branch => ({ id: String(branch.id), label: branch.name, active: filters.branchId === String(branch.id), onClick: () => onFiltersChange({ branchId: String(branch.id) }) }))],
  })
  if (days.length && onCheckedOn) sections.push({ id: 'checkedOn', label: t('inventory_check_last_checked'), options: [
    { id: 'all', label: t('all'), active: checkedOn === '', onClick: () => onCheckedOn('') },
    ...days.map(entry => ({ id: entry.day, label: entry.count === undefined ? dayLabel(entry.day) : `${dayLabel(entry.day)} · ${entry.count}`, active: checkedOn === entry.day, onClick: () => onCheckedOn(entry.day) })),
  ] })
  // The wired page chooses a status in the chip rail above the list (one row, scrolling); the same choice is not repeated here.
  if (showStateFilter && !wired) sections.push(section('checkState', t('inventory_check_state'), inSession
    ? [['in_check', t('inventory_check_unstarted')], ['ok', t('done')], ['issue', t('inventory_check_status_differs')]]
    : [['not_checked', t('inventory_check_status_not_checked')], ['in_check', t('inventory_check_status_in_check')], ['ok', t('inventory_check_status_ok')], ['issue', t('inventory_check_status_differs')]]))
  if (fields.stock) sections.push(section('stockState', t('stock_status'), [['in_stock', t('in_stock')], ['low_stock', t('low_stock')], ['out_of_stock', t('out_of_stock')]]))
  if (fields.brand && brands.length) sections.push(section('brand', t('brand'), brands.map(brand => [brand, brand]), true, limited.brands))
  if (fields.category && categories.length) sections.push(section('category', t('category'), categories.map(category => [category, category]), true, limited.categories))
  const activeCount = countActiveFilters(filters, { branch: !soleBranch && !branchPick, state: showStateFilter && !wired, group: !!groupings?.length }) + (checkedOn ? 1 : 0)

  return (
    <div className="flex min-w-0 items-center gap-1" data-inventory-check-controls data-inventory-check-search-row>
      <SearchInput id="inventory-check-search" value={query} onChange={onQueryChange} inputRef={searchRef}
        ariaLabel={t('search')} placeholder={t('search')} className="block min-w-0 flex-1" inputClassName="h-10"
        onKeyDown={event => { if (event.key === 'Enter' && !isImeComposingKey(event)) { event.preventDefault(); onQuerySubmit(event.currentTarget.value) } }} />
      {branchPick}
      {/* A scan only fills Search and narrows the list; nothing is saved or picked for the person. */}
      <ScanSearchButton onDetected={onQuerySubmit} showLabel={scanLabelled} t={t} className={touch ? 'max-lg:min-h-11 max-lg:min-w-11' : ''} />
      <FilterMenu label={t('filters')} activeCount={activeCount} sections={sections} onClear={onClear} iconOnly large triggerClassName={touch ? 'max-lg:min-h-11 max-lg:min-w-11' : ''} />
    </div>
  )
}
