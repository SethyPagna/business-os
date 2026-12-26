import Check from 'lucide-react/dist/esm/icons/check.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import Filter from 'lucide-react/dist/esm/icons/filter.js'
import Search from 'lucide-react/dist/esm/icons/search.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { useApp } from '../../AppContext.tsx'
import LazyPortalMenu from './LazyPortalMenu'

type CloseMenu = () => void

export type FilterOption = {
  id: string | number
  label: ReactNode
  title?: string
  active?: boolean
  disabled?: boolean
  onClick?: () => void
  // Set by a shared builder whose picks add up (categories).
  multiple?: boolean
}

export type FilterSection = {
  id: string | number
  label: ReactNode
  description?: ReactNode
  options?: Array<FilterOption | null | undefined | false>
  // Several choices at once; left out, allowsSeveral decides.
  multiple?: boolean
  // Drawn as these separate filters instead of one.
  parts?: FilterSection[]
  render?: (helpers: { closeMenu: CloseMenu }) => ReactNode
  // Shows a small search box above this section's pills once it has more
  // options than SEARCH_THRESHOLD -- long lists (brands, suppliers, users,
  // etc.) become hard to scan/tap through as flat pill walls, so letting
  // the person type a few letters to narrow them down keeps the section
  // usable without changing its behavior for short lists.
  searchable?: boolean
  // For custom `render` sections only: the auto-computed "All"/"N selected"
  // summary only works for the plain options list, so a render section that
  // wants its collapsed row to reflect its actual state (e.g. a merged
  // Sort+Year+Month section showing "Newest first \u00b7 2026") supplies its
  // own summary text and active flag here instead.
  summary?: ReactNode
  active?: boolean
}

// Below this option count a search box adds friction rather than removing
// it (nothing to narrow down), so it only appears once a section actually
// needs it.
const SEARCH_THRESHOLD = 8

type FilterMenuProps = {
  label?: string
  activeCount?: number
  sections?: Array<FilterSection | null | undefined | false>
  onClear?: (() => void) | null
  compact?: boolean
  mobileIconOnly?: boolean
  // Always-icon-only trigger (no text label at any breakpoint) -- used by
  // toolbar rows consolidated down to icon buttons. Active-count shows as a
  // small badge instead of "(n)" text.
  iconOnly?: boolean
  // Bigger tap target with the label always visible (never collapses to
  // icon-only) -- for rows like POS's where the Filter trigger is a primary
  // touch control competing for space next to a language-dependent toggle
  // (e.g. Khmer AND/OR labels run much longer than "AND"/"OR"), so it needs
  // to stay both label-first and easy to tap at any breakpoint.
  large?: boolean
  onOpenChange?: ((open: boolean) => void) | null
  /** Extra classes for the button that opens the menu (a page that needs a larger touch area). */
  triggerClassName?: string
}

const SECTION_LABEL_FALLBACKS: Record<string, string> = {
  action: 'Action',
  brand: 'Brand',
  brands: 'Brand',
  branch: 'Branch',
  branches: 'Branch',
  category: 'Category',
  createdmonth: 'Month',
  createdyear: 'Year',
  groupby: 'Group by',
  group: 'Groups',
  groups: 'Groups',
  month: 'Month',
  sort: 'Sort',
  stock: 'Stock',
  stockstatus: 'Stock',
  supplier: 'Supplier',
  user: 'User',
  year: 'Year',
}

function getSectionFallbackLabel(sectionId: string | number): string {
  const rawId = String(sectionId || '').trim()
  const normalizedId = rawId.toLowerCase()
  const compactId = normalizedId.replace(/[^a-z0-9]+/g, '')
  if (SECTION_LABEL_FALLBACKS[normalizedId]) return SECTION_LABEL_FALLBACKS[normalizedId]
  if (SECTION_LABEL_FALLBACKS[compactId]) return SECTION_LABEL_FALLBACKS[compactId]
  return rawId
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function resolveSectionLabel(section: FilterSection): ReactNode {
  if (typeof section.label !== 'string') return section.label
  const label = section.label.trim()
  const fallback = getSectionFallbackLabel(section.id)
  if (!label) return fallback || section.label
  if (label.toLowerCase() === 'back') return fallback || section.label
  return section.label
}

function optionMatchesQuery(option: FilterOption, query: string): boolean {
  if (!query) return true
  const haystack = [option.label, option.title].filter((value) => typeof value === 'string').join(' ').toLowerCase()
  return haystack.includes(query)
}

function optionLabelText(option: FilterOption | undefined): string {
  if (!option) return 'All'
  if (typeof option.label === 'string') return option.label
  if (typeof option.title === 'string') return option.title
  return 'All'
}

// Whether an option is a REAL "All" choice, using the marking convention
// every FilterMenu caller already uses (grepped across every section that
// builds one: products/helpers/productMenuHelpers.ts, AvailabilityFilterOptions,
// CategoryFilterOptions, periodFilterOptions, CustomersTab/SuppliersTab/
// DeliveryTab/AuditLog scope sections, ...): id is the bare string 'all' or
// '' (empty-string sentinel some pickers use), or ends in an '-all' suffix
// (e.g. 'cat-all', 'gender-all', 'period-all'). A section that has none of
// these (Returns' Scope, sort/group-by pairs, the AND/OR search mode,
// FilesPage's rows-per-page) is a mandatory single-choice list with no
// "show everything" option at all -- its first option is just its default
// choice, not an All row, and must not be treated as one.
function isAllOptionId(id: FilterOption['id']): boolean {
  if (id === 'all' || id === '') return true
  return typeof id === 'string' && id.endsWith('-all')
}

// Pages hand their sections over without saying whether picks add up, so this follows how each page handles a
// pick (tests/filterMenuColumns.test.ts holds the pages to it). `panel` is the ids of the filters shown together:
// the same id means different things on different pages.
function allowsSeveral(section: FilterSection, panel: ReadonlySet<string>): boolean {
  if (section.multiple !== undefined) return section.multiple
  const options = (section.options || []).filter(Boolean) as FilterOption[]
  if (options.some((option) => option.multiple)) return true
  const id = String(section.id)
  // Products replaces the Stock, Branch and Groups choice; the till adds to it. Only Products has a Rows filter.
  if (id.startsWith('availability-')) return !panel.has('row_visibility')
  // Brand adds up on Products and the till (both show availability), not in Inventory Check.
  if (id === 'brand') return panel.has('availability-stock')
  // Type adds up on Returns (which has Scope), not on Expenses, Files or Duplicates.
  if (id === 'type') return panel.has('scope')
  // Status adds up on Sales only, whose choices are the sale states.
  if (id === 'status') return options.some((option) => option.id === 'awaiting_payment')
  return ['user', 'movement-type', 'movement-user', 'action', 'record_kind'].includes(id)
}

// The value button's words: what is chosen, "first +N" when there are more.
function summarizeOptions(options: FilterOption[], t?: (key: string) => string, several = false): string {
  const T = (key: string, fallback: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : fallback
  }
  const allLabel = T('all', 'All')
  const hasRealAllOption = options.length > 0 && isAllOptionId(options[0].id)
  const allOption = hasRealAllOption ? options[0] : undefined
  const restOptions = hasRealAllOption ? options.slice(1) : options
  if (!restOptions.length) return allOption ? allLabel : optionLabelText(options[0])
  const activeOptions = restOptions.filter((option) => option.active)
  if (allOption?.active || !activeOptions.length) {
    // A one-choice list with no All row always has one entry chosen, so its own label stands in; a several-choice
    // list with nothing picked filters nothing.
    return allOption || several ? allLabel : optionLabelText(restOptions[0])
  }
  const first = optionLabelText(activeOptions[0])
  return activeOptions.length === 1 ? first : `${first} +${activeOptions.length - 1}`
}

// A section is highlighted and opened first when it is off its default: the first option, All or not (Returns'
// Scope = Customer, a sort pair's first direction). A several-choice list with no All row has no default.
function sectionIsActive(options: FilterOption[], several = false): boolean {
  if (several && options.length && !isAllOptionId(options[0].id)) return options.some((option) => option.active)
  const [defaultOption, ...restOptions] = options
  if (!restOptions.length) return false
  if (defaultOption?.active || restOptions.every((option) => !option.active)) return false
  return true
}

const ROW_CLASS = 'flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500 disabled:opacity-50 [@media(pointer:coarse)]:min-h-10'

// The choices of one filter, one compact row each, in the list's own order (a real All row first). One choice
// allowed: the chosen row is tinted and checked. Several: every row has a tick box.
export function SectionOptionList({
  options,
  several = false,
  name,
}: {
  options: FilterOption[]
  several?: boolean
  name?: string
}) {
  const { t } = useApp() as { t?: (key: string) => string }
  const T = (key: string, fallback: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : fallback
  }
  const [query, setQuery] = useState('')
  const normalizedQuery = query.trim().toLowerCase()
  // Searching never hides a REAL All option (see isAllOptionId).
  const hasRealAllOption = options.length > 0 && isAllOptionId(options[0].id)
  const allOption = hasRealAllOption ? options[0] : undefined
  const restOptions = hasRealAllOption ? options.slice(1) : options
  const matchingOptions = useMemo(
    () => restOptions.filter((option) => optionMatchesQuery(option, normalizedQuery)),
    [restOptions, normalizedQuery],
  )

  const renderOptionRow = (option: FilterOption) => (
    <button
      key={option.id}
      type="button"
      disabled={option.disabled}
      onClick={() => option.onClick?.()}
      role="option"
      aria-selected={!!option.active}
      data-filter-choice=""
      className={`${ROW_CLASS} ${
        option.active && !several
          ? 'bg-primary-50 text-primary-800 dark:bg-primary-900/30 dark:text-primary-300'
          : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700'
      }`}
      title={option.title || (typeof option.label === 'string' ? option.label : undefined)}
    >
      {several ? (
        <span
          data-filter-tick=""
          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${
            option.active ? 'border-primary-600 bg-primary-600 text-white' : 'border-slate-400 dark:border-slate-500'
          }`}
          aria-hidden="true"
        >
          {option.active ? <Check className="h-3 w-3" /> : null}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 truncate">{option.label}</span>
      {!several && option.active ? (
        <span data-filter-check="" className="shrink-0" aria-hidden="true"><Check className="h-3.5 w-3.5" /></span>
      ) : null}
    </button>
  )

  return (
    <div className="min-w-0">
      {options.length > SEARCH_THRESHOLD ? (
        <label className="relative mb-1.5 block">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" aria-hidden="true" />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={`${T('search', 'Search')}...`}
            className="min-h-9 w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-2 text-xs text-slate-700 outline-none transition focus:border-primary-300 focus:ring-2 focus:ring-primary-500 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 [@media(pointer:coarse)]:min-h-10"
          />
        </label>
      ) : null}
      <div className="max-h-56 overflow-y-auto rounded-lg" role="listbox" aria-label={name} aria-multiselectable={several || undefined}>
        {allOption ? renderOptionRow(allOption) : null}
        {matchingOptions.map(renderOptionRow)}
        {!matchingOptions.length ? (
          <div className="px-2 py-3 text-center text-xs text-slate-400">{T('noMatches', 'No matches')}</div>
        ) : null}
      </div>
    </div>
  )
}

// Up and Down move through a filter's choices; from the value button or the search box they land on the chosen one.
function moveThroughChoices(event: ReactKeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const rows = (Array.from(event.currentTarget.querySelectorAll('[data-filter-choice]')) as HTMLButtonElement[]).filter((row) => !row.disabled)
  if (!rows.length) return
  event.preventDefault()
  const step = event.key === 'ArrowDown' ? 1 : -1
  const at = rows.indexOf(document.activeElement as HTMLButtonElement)
  const chosen = rows.findIndex((row) => row.getAttribute('aria-selected') === 'true')
  const start = chosen >= 0 ? chosen : step > 0 ? 0 : rows.length - 1
  rows[at >= 0 ? (at + step + rows.length) % rows.length : start].focus()
}

// One filter, two columns: its name (and nothing else) at the left; at the right the chosen value, with the
// choices opening under it in the same column (owner, 24 Dec 2026).
function FilterMenuSectionRow({
  section,
  several,
  closeMenu,
  open,
  onToggle,
}: {
  section: FilterSection
  several: boolean
  closeMenu: CloseMenu
  open: boolean
  onToggle: () => void
}) {
  const { t } = useApp() as { t?: (key: string) => string }
  const id = String(section.id)
  const options = (section.options || []).filter(Boolean) as FilterOption[]
  const isCustomRender = typeof section.render === 'function'
  const label = resolveSectionLabel(section)
  const name = typeof label === 'string' ? label : id
  const value = isCustomRender ? (section.summary ?? name) : summarizeOptions(options, t, several)
  const valueText = typeof value === 'string' ? value : undefined
  const isActive = isCustomRender ? !!section.active : sectionIsActive(options, several)

  return (
    <div
      className={`grid grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-2 rounded-xl p-2 ring-1 transition-colors ${
        open
          ? 'bg-white ring-primary-200 dark:bg-slate-900 dark:ring-primary-700/60'
          : 'bg-slate-50 ring-slate-100 dark:bg-slate-800 dark:ring-slate-700'
      }`}
      data-filter-menu-section={id}
      onKeyDown={moveThroughChoices}
    >
      <span
        className="col-start-1 row-start-1 min-w-0 break-words py-2 text-xs font-semibold text-gray-600 dark:text-gray-300 [@media(pointer:coarse)]:py-2.5"
        data-filter-menu-section-label={id}
      >
        {label}
      </span>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={valueText ? `${name}: ${valueText}` : name}
        title={valueText}
        data-filter-value={id}
        className={`col-start-2 row-start-1 flex min-h-9 w-full min-w-0 items-center justify-between gap-1.5 rounded-lg border border-slate-200 bg-white px-2 text-left text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 dark:border-slate-600 dark:bg-slate-800 [@media(pointer:coarse)]:min-h-10 ${
          isActive ? 'text-primary-700 dark:text-primary-300' : 'text-slate-600 dark:text-slate-300'
        }`}
      >
        <span className="min-w-0 truncate">{value}</span>
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open ? (
        <div className="col-start-2 mt-1.5 min-w-0">
          {section.description ? (
            <p className="mb-1.5 text-xs text-gray-500 dark:text-gray-400">{section.description}</p>
          ) : null}
          {isCustomRender ? section.render!({ closeMenu }) : <SectionOptionList options={options} several={several} name={name} />}
        </div>
      ) : null}
    </div>
  )
}

// Panel body -- owns which section is expanded (one at a time; the section
// with active picks starts open so a returning user lands where their
// filters already are, the first section otherwise).
function FilterMenuPanel({
  label,
  sections,
  onClear,
  closeMenu,
}: {
  label: string
  sections: FilterSection[]
  onClear: (() => void) | null
  closeMenu: CloseMenu
}) {
  const { t } = useApp() as { t?: (key: string) => string }
  const T = (key: string, fallback: string): string => {
    const value = t?.(key)
    return value && value !== key ? value : fallback
  }
  const filters = sections.flatMap((section) => section.parts ?? [section])
  const panel = new Set(filters.map((section) => String(section.id)))
  const [openSectionId, setOpenSectionId] = useState<string | number | null>(() => {
    const activeSection = filters.find((section) => (
      typeof section.render === 'function'
        ? !!section.active
        : sectionIsActive((section.options || []).filter(Boolean) as FilterOption[], allowsSeveral(section, panel))
    ))
    return (activeSection ?? filters[0])?.id ?? null
  })
  const panelRef = useRef<HTMLDivElement | null>(null)

  // Escape closes the open filter first; with none open it reaches the floating menu, which closes the panel.
  // Capture phase, because after a mouse pick the focus can still be on the Filters button outside the panel.
  useEffect(() => {
    if (openSectionId === null) return undefined
    const closeOpenFilter = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      const layers = document.querySelectorAll('[data-portal-menu-content]')
      if (!panelRef.current || !layers[layers.length - 1]?.contains(panelRef.current)) return
      event.preventDefault()
      event.stopPropagation()
      panelRef.current.querySelector<HTMLElement>(`[data-filter-value="${openSectionId}"]`)?.focus()
      setOpenSectionId(null)
    }
    document.addEventListener('keydown', closeOpenFilter, true)
    return () => document.removeEventListener('keydown', closeOpenFilter, true)
  }, [openSectionId])

  return (
    <div ref={panelRef} className="max-h-[min(32rem,70vh)] overflow-auto rounded-[1.35rem] p-2.5">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <div className="text-sm font-semibold text-gray-900 dark:text-white">{label}</div>
        <div className="flex items-center gap-2">
          {typeof onClear === 'function' ? (
            <button
              type="button"
              className="text-xs font-medium text-primary-700 hover:text-primary-800 dark:text-primary-300 dark:hover:text-primary-200"
              onClick={() => {
                onClear()
                closeMenu()
              }}
            >
              {T('clear', 'Clear')}
            </button>
          ) : null}
          <button
            type="button"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-700 dark:border-slate-700 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
            onClick={closeMenu}
            aria-label={`Close ${label}`}
            title={`Close ${label}`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="space-y-1.5">
        {filters.map((section) => (
          <FilterMenuSectionRow
            key={section.id}
            section={section}
            several={allowsSeveral(section, panel)}
            closeMenu={closeMenu}
            open={openSectionId === section.id}
            onToggle={() => setOpenSectionId((current) => (current === section.id ? null : section.id))}
          />
        ))}
      </div>
    </div>
  )
}

export default function FilterMenu({
  label = 'Filters',
  activeCount = 0,
  sections = [],
  onClear = null,
  compact = false,
  mobileIconOnly = false,
  iconOnly = false,
  large = false,
  onOpenChange = null,
  triggerClassName = '',
}: FilterMenuProps) {
  const hasActions = typeof onClear === 'function'
  const triggerLabel = activeCount > 0 ? `${label} (${activeCount})` : label

  // Active picks show only INSIDE the menu now -- each section's collapsed row
  // carries its own summary ("2 selected", a date range, "OR", etc.) and the
  // trigger shows the total count. The active picks used to ALSO render as
  // removable chips outside the trigger, in the toolbar row next to the search
  // box; that was removed (user, Aug 31 2026) so the row stays just Search +
  // the Filters button and nothing spills out beside it.
  return (
    <LazyPortalMenu
      align="auto"
      menuClassName="w-[min(22rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] overflow-hidden rounded-[1.35rem] border border-slate-200 bg-white p-0 shadow-xl shadow-slate-900/10 dark:border-slate-700 dark:bg-slate-900 dark:shadow-black/30"
      onOpenChange={onOpenChange}
      trigger={(
        <button
          type="button"
          className={
            // Default sizing bumped up one notch app-wide (Aug 19 2026 UI
            // request: "filter buttons can be made larger") -- no call
            // site was passing `large` before this change, so the old
            // default was effectively the only size anyone saw. `large`
            // is bumped to match, so it stays visibly a step above the
            // (now bigger) default rather than collapsing to the same size.
            iconOnly
              ? `relative inline-flex shrink-0 items-center justify-center rounded-xl border transition-colors ${large ? 'h-10 w-10' : 'h-9 w-9'} ${triggerClassName} ${
                  activeCount > 0
                    ? 'border-primary-700 bg-primary-600 text-white shadow-sm'
                    : 'border-slate-300 bg-white text-slate-700 shadow-sm hover:border-primary-400 hover:text-primary-800 hover:bg-primary-50/60 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-primary-500 dark:hover:text-primary-300 dark:hover:bg-slate-700/80'
                }`
              : `inline-flex shrink-0 items-center gap-1.5 rounded-xl border font-semibold transition-colors ${
                  large ? 'px-4 py-2.5 text-sm sm:text-base' : 'px-3.5 py-2 text-sm'
                } ${
                  activeCount > 0
                    ? 'border-primary-700 bg-primary-600 text-white shadow-sm'
                    : 'border-slate-300 bg-white text-slate-700 shadow-sm hover:border-primary-400 hover:text-primary-800 hover:bg-primary-50/60 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-primary-500 dark:hover:text-primary-300 dark:hover:bg-slate-700/80'
                } ${compact ? 'max-w-[9.5rem] px-2 py-1.5 sm:max-w-none sm:px-2.5' : ''}`
          }
          aria-label={label}
          title={triggerLabel}
        >
          <Filter className={large ? 'h-5 w-5 shrink-0' : 'h-[1.125rem] w-[1.125rem] shrink-0'} />
          {iconOnly ? (
            activeCount > 0 ? (
              <span className="absolute -right-1 -top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary-600 px-1 text-[10px] font-bold text-white ring-2 ring-white dark:ring-slate-900">
                {activeCount}
              </span>
            ) : null
          ) : (
            <>
              <span className={`truncate whitespace-nowrap ${mobileIconOnly ? 'hidden sm:inline' : ''}`}>{triggerLabel}</span>
              {mobileIconOnly && activeCount > 0 ? (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-white/20 px-1 text-[10px] font-bold sm:hidden">
                  {activeCount}
                </span>
              ) : null}
            </>
          )}
        </button>
      )}
      content={({ closeMenu }) => (
        <FilterMenuPanel
          label={label}
          sections={sections.filter(Boolean) as FilterSection[]}
          onClear={hasActions ? onClear : null}
          closeMenu={closeMenu}
        />
      )}
    />
  )
}
