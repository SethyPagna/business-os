import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { consumeLongPressClick, createLongPressHandlers } from '../../utils/longPress.ts'
import type { ExportSource } from '../shared/ExportStepsDialog.tsx'
import type { ExportRequest } from '../../utils/exportSteps.ts'
import type { ComponentProps } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import Upload from 'lucide-react/dist/esm/icons/upload.js'
import Download from 'lucide-react/dist/esm/icons/download.js'
import Settings2 from 'lucide-react/dist/esm/icons/settings-2.js'
import Phone from 'lucide-react/dist/esm/icons/phone.js'
import List from 'lucide-react/dist/esm/icons/list.js'
import Receipt from 'lucide-react/dist/esm/icons/receipt.js'
import ContactToolbar, { contactPageActions } from './ContactToolbar.tsx'
import { DEFAULT_PAGE_SIZE } from '../shared/PaginationControls'
import type { PortalMenuItem } from '../shared/PortalMenu'
import { isBrokenLocalizedString as isBrokenLocalizedStringHook, useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import type { QueryParams } from '../../api/query.ts'
import { isWriteConflictError } from '../../api/http.ts'
import { fmtDateTime24 } from '../../utils/formatters'
import FilterMenu from '../shared/FilterMenu'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import SearchInput from '../shared/SearchInput'
import { loadSortSpec, saveSortSpec, type SortField, type SortSpec } from '../../utils/listSort'
import ActionHistoryBar from '../shared/ActionHistoryBar'
import RenameCascadeModal, { type RenameCascadeChoice, type RenameCascadeRequest } from '../shared/RenameCascadeModal.tsx'
import { ThreeDotMenu, DetailModal, ContactTable, buildSelectedSnapshots, countActiveFlags, useContactSelection, useLinkedSearch } from './shared'
import { withLoaderTimeout } from '../../utils/loaders.ts'
import { beginTrackedRequest, invalidateTrackedRequest, isTrackedRequestCurrent } from '../../utils/loaders.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { buildAlphabetActionSections, buildTimeActionSections, getAvailableYears, getTimeGroupingMode } from '../../utils/groupedRecords.ts'
import { buildPeriodFilterOptions } from '../../utils/periodFilterOptions.ts'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { cloneHistorySnapshot, extractHistoryResultId } from '../../utils/historyHelpers.ts'
import { runConcurrentTasks } from '../../utils/bulkOps.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import {
  buildContactOptionSummary,
  getPrimaryContactOption,
  parseStoredContactOptions,
  serializeContactOptions as serializeStoredContactOptions,
} from './contactOptionUtils'
import type { ContactOption } from './contactOptionUtils'
import { ALL_PHONE_FIELDS_SENT, UNDO_PHONE_HIDDEN_FALLBACK, undoNeedsHiddenPhone, withoutUntouchedPhoneFields, type UntouchedPhoneFields } from './contactPhoneFields.ts'
import { undoNeedsHiddenValue } from '../../utils/hiddenValueUndo.ts'
import { readContactDuplicateDecisionError, resolveContactDuplicateSyncError, type ContactDuplicateMatch } from './contactDuplicates'
import { contactWriteAccess, isContactFormAllowed } from './contactWriteAccess.ts'
import { contactBulkKeptMessage, customerRowShowsHistory, isContactHistoryRefusal, localizeContactHistoryRefusal } from './deliveryRefusal'
import { effectivePermissions, type PermissionUser } from '../../utils/permissions.ts'
import { useSavingGate } from '../../utils/useSavingGate.ts'
import { picksParam, togglePick } from '../../utils/filterPicks.ts'

type TranslateFn = (key: string) => string | undefined
type NotifyFn = (message: string, tone?: string) => void
type ContactModal = 'form' | 'import' | 'gender-restoration' | 'detail' | 'purchases' | 'records' | null
type SortDirection = 'asc' | 'desc'
type CustomerGroupMode = 'time' | 'alphabet'
type CustomerPayload = Partial<CustomerRow> & {
  userId?: string | number | null
  userName?: string | null
  // Only buildCustomerPayload (undo/redo replay + delete-restore) ever
  // sets this -- it needs to carry a deleted/edited customer's original
  // join date back through create/update so an undo doesn't reset it to
  // "now". The manual add/edit form's own payload is a separate plain
  // object literal in handleSave (`{ ...form, userId, userName }`) that
  // never has this key, since the form has no created_at input -- see
  // contacts.ts's CUSTOMERS.columns comment for the full reasoning.
  created_at?: string | null
  __rename_cascade?: 'carry' | 'record_only'
  // Set on every create call that replays a snapshot verbatim (redo of a
  // create, undo of a delete -- single or bulk): tells contacts.ts's POST
  // route that a colliding membership_number is a gap-fill race (the slot
  // this customer used to own may have been re-minted to someone else in
  // the undo window), not a manual-entry typo, so it should mint a fresh
  // number instead of the flat 400 a normal Add Customer submit still gets.
  // See membershipNumber.ts's header for the full decision.
  isUndoRestore?: boolean
}

interface CustomerMutationResult {
  success?: boolean
  error?: string
  id?: unknown
  data?: { id?: unknown } | null
}

interface AppUser extends NonNullable<PermissionUser> {
  id?: string | number | null
  name?: string | null
}

interface AppContextValue {
  settings?: Record<string, unknown>
  // App language ('en' | 'km'); drives the period filter's month names.
  language: string
  // Per-action gate (utils/permissionActions.ts) -- the same table the
  // admin permission editor renders, so a control's visibility here always
  // matches what an admin was shown when granting the tier.
  can: (permissionKey: string, actionKey: string) => boolean
  // Page-granularity tier, for the one control whose correctness depends on
  // it: the field-history float reads an endpoint whose 'view' tier answers
  // own-entries-only.
  getPermissionTier: (key: string) => string
  fmtUSD: (value: unknown) => string
  fmtKHR: (value: unknown) => string
  navigateTo: (pageId: string, anchor?: string) => void
  user?: AppUser | null
}

interface SyncContextValue {
  syncChannel?: {
    channel?: string | null
    ts?: string | number | null
  } | null
}

interface CustomersTabProps {
  t: TranslateFn
  notify: NotifyFn
  active?: boolean
  /** The place in the page's tab row for Manage and Add, when it has one. */
  actionHost?: HTMLElement | null
  // Set by Contacts.tsx when the operator clicks "Resolve" on a cluster in
  // the Possible Duplicates tab -- seeds this tab's own search box with
  // the contact's name so the two/more records land side by side in the
  // existing list, ready to edit/merge by hand with the tools already
  // here. Only seeds `search` once per value change (see the effect
  // below), so typing something else afterwards isn't repeatedly
  // stomped on.
  initialSearch?: string
  onLinkTaken?: () => void
}

interface CustomerRow extends Record<string, unknown> {
  id: number | string
  updated_at?: string | null
  name?: string | null
  membership_number?: string | null
  phone?: string | null
  email?: string | null
  address?: string | null
  notes?: string | null
  gender?: string | null
  created_at?: string | null
  points_balance?: number | string | null
  points_earned?: number | string | null
  points_redeemed?: number | string | null
  points_rewarded?: number | string | null
  points_deducted?: number | string | null
  // Present when this contact has signed up for a storefront account (§2);
  // null otherwise. Read-only flag joined by the customers list endpoint.
  portal_account?: { membershipId: string; createdAt: string | null } | null
}

// Sort vocabulary (driven by the filter-menu Sort/Group sections). This list
// is SERVER-paged, so both fields are sorted
// by the API (contacts.ts allowlist: created_at / lower(name)) -- a client
// sort would only reorder the loaded page. Points deliberately absent: the
// balance is computed after the page slice, so it can't be honestly
// server-sorted yet. Grouping follows the field: date -> time sections,
// name -> A-Z/Khmer alphabet sections.
const CUSTOMER_SORT_FIELD_DEFS = [
  { id: 'date', kind: 'date' as const, get: (customer: CustomerRow) => customer?.created_at },
  { id: 'name', kind: 'text' as const, get: (customer: CustomerRow) => customer?.name },
]

interface SectionRow extends Record<string, unknown> {
  __kind: 'section'
  section: {
    id: string
    label: string
    ids: Array<number | string>
    items: CustomerRow[]
  }
  collapsed: boolean
}

type CustomerDisplayRow = CustomerRow | SectionRow

interface CustomerApi {
  getCustomers: (query: QueryParams) => Promise<unknown>
  createCustomer: (payload: CustomerPayload) => Promise<unknown>
  updateCustomer: (id: number | string, payload: CustomerPayload | CustomerRow) => Promise<unknown>
  getCustomerRenameImpact: (id: number | string, to: string) => Promise<import('../../api/renameCascadeTransport.ts').RenameImpact>
  deleteCustomer: (id: number | string, expectedUpdatedAt?: string | null) => Promise<unknown>
}

interface ApiListResponse {
  items?: unknown
  total?: unknown
  page?: unknown
  pageSize?: unknown
  availableYears?: unknown
}

type ActionHistoryBarHistory = ComponentProps<typeof ActionHistoryBar>['history']

const useApp = useAppHook as () => AppContextValue
const useSync = useSyncHook as () => SyncContextValue
const isBrokenLocalizedString = isBrokenLocalizedStringHook as (value: unknown) => boolean

type ContactReadTransportModule = typeof import('../../api/contactReadTransport.ts')
type ContactWriteTransportModule = typeof import('../../api/contactWriteTransport.ts')

let contactReadTransportModulePromise: Promise<ContactReadTransportModule> | null = null
let contactWriteTransportModulePromise: Promise<ContactWriteTransportModule> | null = null

function loadContactReadTransportModule(): Promise<ContactReadTransportModule> {
  if (!contactReadTransportModulePromise) contactReadTransportModulePromise = import('../../api/contactReadTransport.ts')
  return contactReadTransportModulePromise
}

function loadContactWriteTransportModule(): Promise<ContactWriteTransportModule> {
  if (!contactWriteTransportModulePromise) contactWriteTransportModulePromise = import('../../api/contactWriteTransport.ts')
  return contactWriteTransportModulePromise
}

function getCustomerApi(): CustomerApi {
  return {
    getCustomers: async (query) => (await loadContactReadTransportModule()).getCustomers(query),
    createCustomer: async (payload) => (await loadContactWriteTransportModule()).createCustomer(payload),
    updateCustomer: async (id, payload) => (await loadContactWriteTransportModule()).updateCustomer(id, payload),
    getCustomerRenameImpact: async (id, to) => (await loadContactWriteTransportModule()).getCustomerRenameImpact(id, to),
    deleteCustomer: async (id, expectedUpdatedAt) => (await loadContactWriteTransportModule()).deleteCustomer(id, expectedUpdatedAt),
  }
}

function isSectionRow(row: CustomerDisplayRow | null | undefined): row is SectionRow {
  return row?.__kind === 'section'
}

function normalizeCustomerRows(value: unknown): CustomerRow[] {
  if (Array.isArray(value)) return value as CustomerRow[]
  const payload = value as ApiListResponse | null | undefined
  if (Array.isArray(payload?.items)) return payload.items as CustomerRow[]
  return []
}

function getApiListPayload(value: unknown): ApiListResponse | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ApiListResponse : null
}

// P4-4b item 6: handleSave's edit path used to call load({ silent: true })
// after every update -- a full re-search of the current
// filtered/sorted/paginated page (plus the loyalty-points and portal-
// account joins load() runs per row) just to reflect one row changing.
// updateCustomer's PUT response already IS that one row (`SELECT * FROM
// customers WHERE id = @id`, see routes/contacts.ts), so this patches it
// into place instead. It deliberately spreads the response OVER the
// existing row rather than replacing it outright: the write response is a
// bare table row and carries none of the computed fields load() joins in
// (points_balance/points_earned/points_redeemed/points_rewarded/
// points_deducted, portal_account) -- those keys are simply absent from
// `patch`, so the spread leaves the previously-loaded values in place
// instead of clobbering them with `undefined`. Returns null (asking the
// caller to fall back to a full load) when the id isn't present in the
// currently-loaded page at all, since there's no row to patch.
function patchCustomerRow(rows: CustomerRow[], id: number | string, patch: Record<string, unknown>): CustomerRow[] | null {
  let matched = false
  const next = rows.map((row) => {
    if (Number(row.id) !== Number(id)) return row
    matched = true
    return { ...row, ...patch }
  })
  return matched ? next : null
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function isLoyaltyPointsOn(value: unknown): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase())
}

function formatPoints(value: number | string | null | undefined): string {
  return Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })
}

export function parseContactOptions(raw: unknown): ContactOption[] {
  return parseStoredContactOptions(raw, { legacyField: 'address' })
}

export function serializeContactOptions(options: ContactOption[]): string {
  return serializeStoredContactOptions(options) || ''
}

function tr(t: TranslateFn, key: string, fallback: string): string {
  const value = typeof t === 'function' ? t(key) : null
  return value && value !== key ? value : fallback
}

const ContactImportModal = lazyRetry(() => import('./ContactImportModal'), 'customers-contact-import')
const CustomerGenderRestorationModal = lazyRetry(() => import('./CustomerGenderRestorationModal'), 'customers-gender-restoration')
const CustomerFormModal = lazyRetry(() => import('./CustomerFormModal'), 'customers-form-modal')
const CustomerPurchasesReportModal = lazyRetry(() => import('./CustomerPurchasesReportModal'), 'customers-purchases-report')
const ExportStepsDialog = lazyRetry(() => import('../shared/ExportStepsDialog.tsx'), 'customers-export-steps')

// The columns of the file, in order: the row's key, then the pack's word for it.
const CUSTOMER_EXPORT_COLUMNS = [
  ['Name', 'name', 'Name'], ['Membership_Number', 'membership_number', 'Membership number'], ['Phone', 'phone', 'Phone'], ['Email', 'email', 'Email'],
  ['Gender', 'gender', 'Gender'], ['Options', 'contact_options_title', 'Contact options'], ['Notes', 'notes', 'Notes'], ['Created', 'col_added', 'Added'],
] as const
// Loaded on open like every other modal here: the field history is a rare
// read, and its float pulls the shared change table with it.
const EntityRecordsFloat = lazyRetry(() => import('../shared/EntityRecordsFloat.tsx'), 'customers-records-float')
// The customer accounts-receivable ledger (migration 0094) -- the customer-side
// mirror of the supplier AP ledger, and the customer half of
// docs/DATA-VISIBILITY-AND-CREDIT-AUDIT.md's "who owes the shop" view. It was
// written, tested and inventoried but never mounted, so nothing in the app
// could reach it. Its own lazy chunk, fetched only when the Invoices section
// is opened, the same way SuppliersTab mounts SupplierInvoicesSection.
const ArInvoicesSection = lazyRetry(() => import('./ArInvoicesSection'), 'customers-ar-invoices')
const CUSTOMER_MUTATION_TIMEOUT_MS = 12000

// Top-level section of the Customers tab: the customer directory (rows) OR the
// receivables ledger -- one shown at a time, never stacked in the same scroll,
// matching the Suppliers tab's Directory / Invoices chips.
type CustomerSection = 'directory' | 'invoices'

function CustomersTab({ t, notify, active = true, initialSearch, onLinkTaken, actionHost }: CustomersTabProps) {
  const [pagerHost, setPagerHost] = useState<HTMLDivElement | null>(null)
  const { can, user, getPermissionTier, fmtUSD, fmtKHR, language, settings, navigateTo } = useApp()
  // Off: the membership id stays, balances are not shown (the Worker answers zeros without reading the ledgers).
  const pointsOn = isLoyaltyPointsOn(settings?.loyalty_points_enabled)
  const savingGate = useSavingGate()
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  // routes/contacts.ts 403s DELETE and POST /bulk-delete-jobs outright for
  // the Review Required tier rather than queueing them, so those controls
  // are withheld instead of rendered and then failing on click. Add stays
  // available (that tier may create directly) and edit stays available but
  // is narrowed server-side to the name column only -- see
  // utils/permissionActions.ts, where edit is 'limited' rather than
  // 'block'.
  // Add and Edit imply View (owner, 30 Sep 2026), so a role with either one
  // still reaches this tab; the Worker refuses POST/PUT without the matching
  // action, so the controls are withheld rather than rendered and 403'd.
  const contactWrite = contactWriteAccess(can)
  const { canAdd: canAddContact, canEdit: canEditContact } = contactWrite
  const canDeleteContact = can('contacts', 'delete')
  const canBulkDeleteContacts = can('contacts', 'bulk_delete')
  const canBulkContacts = can('contacts', 'bulk')
  const canBulkContactsRef = useRef(canBulkContacts)
  canBulkContactsRef.current = canBulkContacts
  // Import creates (Add) and updates (Edit) rows; the Worker decides per row, so offer it to a role that can do either.
  const canImportContacts = canBulkContacts && can('contacts', 'import') && (canAddContact || canEditContact)
  const canImportContactsRef = useRef(canImportContacts)
  canImportContactsRef.current = canImportContacts
  // Client-side export gated by the modeled 'contacts:export' action, matching
  // the Suppliers/Delivery tabs and the Products precedent.
  const canExportContacts = can('contacts', 'export')
  const canRef = useRef(can)
  canRef.current = can
  const mayExport = () => canRef.current('contacts', 'export')
  const canViewFinancialHistory = can('contacts', 'financial_history')
  // See the note on the records float at the bottom of this file.
  const canReadFieldHistory = getPermissionTier('audit_log') === 'full'
  // This evidence-backed repair is intentionally narrower than Import:
  // administrator identity AND the Full contacts tier are both required.
  // Review-tier edit can change names only, so can('contacts','edit') alone
  // is not sufficient for this gender-only bulk restoration.
  const permission = effectivePermissions(user)
  const canRestoreCustomerGender = permission.isAdmin
    && permission.getPermissionTier('contacts') === 'full'
    && permission.can('contacts', 'edit')
  const canRestoreCustomerGenderRef = useRef(canRestoreCustomerGender)
  canRestoreCustomerGenderRef.current = canRestoreCustomerGender

  const { syncChannel } = useSync()
  const loadRequestRef = useRef(0)
  const loadedOnceRef = useRef(false)
  const loadWatchdogRef = useRef<number | null>(null)
  const loadPromiseRef = useRef<Promise<void> | null>(null)
  const saveInFlightRef = useRef(false)
  const deleteInFlightRef = useRef(false)
  const bulkDeleteInFlightRef = useRef(false)
  const [section, setSection] = useState<CustomerSection>('directory')
  const [customers, setCustomers] = useState<CustomerRow[]>([])
  const [search, setSearch] = useState('')
  const showOnly = (name: string) => { setSection('directory'); setSearch(name); setYearFilter('all'); setMonthFilter('all'); setGenderPicks([]) }
  useLinkedSearch(initialSearch, onLinkTaken, showOnly)
  const [modal, setModal] = useState<ContactModal>(null)
  useEffect(() => {
    if (canViewFinancialHistory) return
    setSection('directory')
    setModal((current) => current === 'purchases' ? 'detail' : current)
  }, [canViewFinancialHistory])
  const [selected, setSelected] = useState<CustomerRow | null>(null)
  // The open form keeps the operator's edits (its state seeds once), but the
  // version it sends follows the list: a reload -- the 409 handler's, or a
  // broadcast's -- re-seeds `selected`, so the next save press carries the
  // version that won instead of the one this screen opened with.
  useEffect(() => {
    if (!selected) return
    const fresh = customers.find((row) => Number(row.id) === Number(selected.id))
    if (fresh && fresh.updated_at !== selected.updated_at) setSelected(fresh)
  }, [customers]) // eslint-disable-line react-hooks/exhaustive-deps -- list reloads only
  const [renameRequest, setRenameRequest] = useState<RenameCascadeRequest | null>(null)
  const renameResolveRef = useRef<((choice: RenameCascadeChoice) => void) | null>(null)
  const askRenameChoice = (request: RenameCascadeRequest) => new Promise<RenameCascadeChoice>((resolve) => {
    renameResolveRef.current = resolve
    setRenameRequest(request)
  })
  const handleRenameChoice = (choice: RenameCascadeChoice) => {
    setRenameRequest(null)
    const resolve = renameResolveRef.current
    renameResolveRef.current = null
    resolve?.(choice)
  }
  const [loading, setLoading] = useState(true)
  // Y1: true while ANY load is in flight, including the silent search
  // refetches -- so an empty re-filtered list can say "Searching..."
  // instead of the false "No matching customers" while the server query
  // for the current term is still running.
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [bulkActionBusy, setBulkActionBusy] = useState(false)
  const [customerPage, setCustomerPage] = useState(1)
  const [customerPageSize, setCustomerPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [customerTotal, setCustomerTotal] = useState(0)
  const [availableYears, setAvailableYears] = useState<string[]>([])
  const [yearFilter, setYearFilter] = useState('all')
  const [monthFilter, setMonthFilter] = useState('all')
  const [genderPicks, setGenderPicks] = useState<string[]>([])
  // Unified sort (listSort.ts spec, now driven from the filter menu -- Part
  // 567 moved the "arrange by" controls off the visible SortChip and into the
  // FilterMenu Sort/Group sections). The spec drives BOTH the server query's
  // ORDER BY and the grouping style (date -> time sections, name -> alphabet
  // sections), replacing the old separate direction + group-mode states.
  const [customerSortSpec, setCustomerSortSpec] = useState<SortSpec>(() => loadSortSpec(
    'customers:sort',
    { field: 'date', direction: 'desc' },
    CUSTOMER_SORT_FIELD_DEFS as unknown as ReadonlyArray<SortField<unknown>>,
  ))
  useEffect(() => { saveSortSpec('customers:sort', customerSortSpec) }, [customerSortSpec])
  const sortDirection: SortDirection = customerSortSpec.direction
  const groupMode: CustomerGroupMode = customerSortSpec.field === 'name' ? 'alphabet' : 'time'
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => new Set())
  const [historyReady, setHistoryReady] = useState(false)
  // Y1: the other list pages (Products/POS/Inventory/Sales) debounce
  // search at the shared canonical 180ms; this tab used only
  // useDeferredValue, so every keystroke could fire its own server query.
  const deferredSearch = useDebouncedValue(search, 180)
  const syncChannelName = String(syncChannel?.channel || '')
  const syncChannelTs = Number(syncChannel?.ts || 0)
  const actionHistory = useActionHistory({ limit: 3, notify, enabled: historyReady, user })
  const customerFilters = useMemo(() => ({
    search: deferredSearch.trim() || undefined,
    year: yearFilter !== 'all' ? yearFilter : undefined,
    month: yearFilter !== 'all' && monthFilter !== 'all' ? monthFilter : undefined,
    gender: picksParam(genderPicks),
    // Server-side ORDER BY (see CUSTOMER_SORT_FIELD_DEFS' comment).
    sort: customerSortSpec.field === 'date' ? 'created' : 'name',
    dir: customerSortSpec.direction,
  }), [customerSortSpec, deferredSearch, genderPicks, monthFilter, yearFilter])
  // A sort change re-orders the whole result set -- start back at page 1.
  useEffect(() => { setCustomerPage(1) }, [customerSortSpec])
  const customerQuery = useMemo(() => ({
    ...customerFilters,
    page: customerPage,
    pageSize: customerPageSize,
  }), [customerFilters, customerPage, customerPageSize])
  const customerTotalPages = Math.max(1, Math.ceil(Math.max(0, Number(customerTotal || 0)) / Math.max(1, Number(customerPageSize || 1))))

  // Same class of bug as Products.tsx/Inventory.tsx (see their comments):
  // cloudflare/src/routes/contacts.ts clamps `page` to [1, 100000], not to
  // the query's actual totalPages, and echoes the requested page straight
  // back (customerPage is reset from `payload.page` below, which is just
  // the same out-of-range value handed back). Deleting the last customer(s)
  // on a later page leaves customerPage stuck past the new last page, and
  // the fetched `customers` array comes back empty while customerTotal
  // still updates -- the pagination footer looks clamped, the table isn't.
  // Self-heal it client-side, same fix as the other two pages.
  useEffect(() => {
    if (customerPage > customerTotalPages) {
      setCustomerPage(customerTotalPages)
    }
  }, [customerPage, customerTotalPages])


  // Was a literal `.toLowerCase().includes(query)` check per field -- real,
  // confirmed gap: routes/contacts.ts's own customer search (part 108) now
  // Search, date, and gender are all applied by the D1 query BEFORE LIMIT/OFFSET.
  // Never re-filter a server page in the browser: doing so can hide a valid
  // FTS match or make a whole page look empty while matching records exist on
  // later pages. The client only groups the already-authoritative page rows.
  const timeMode = useMemo(() => getTimeGroupingMode(yearFilter, monthFilter), [monthFilter, yearFilter])
  const filteredSections = useMemo(() => (
    groupMode === 'alphabet'
      ? buildAlphabetActionSections(customers, {
        getName: (customer) => customer?.name,
        getItemId: (customer) => Number(customer?.id),
        sortDirection,
      })
      : buildTimeActionSections(customers, {
        getDate: (customer) => customer?.created_at,
        getItemId: (customer) => Number(customer?.id),
        // D1 already scopes year/month across the whole result set. Keeping
        // these at "all" prevents device-timezone parsing from narrowing the
        // page a second time around UTC+7 midnight. `timeMode` still controls
        // whether the visible groups are year/month/day sections.
        year: 'all',
        month: 'all',
        timeMode,
        groupMode: 'time',
        sortDirection,
      })
  ), [customers, groupMode, sortDirection, timeMode])

  useEffect(() => {
    setCollapsedSections((current) => new Set([...current].filter((id) => filteredSections.some((section) => section.id === id))))
  }, [filteredSections])

  const visibleCustomers = useMemo(
    () => filteredSections.flatMap((section) => section.items),
    [filteredSections],
  )
  const displayRows = useMemo<CustomerDisplayRow[]>(
    () => filteredSections.flatMap((section) => {
      const collapsed = collapsedSections.has(section.id)
      return [
        { __kind: 'section', section, collapsed },
        ...(!collapsed ? section.items : []),
      ] as CustomerDisplayRow[]
    }),
    [collapsedSections, filteredSections],
  )

  const contactSelection = useContactSelection(visibleCustomers)
  const { setSelectedIds, getRowLongPressState } = contactSelection
  const selectedIds = canBulkContacts ? contactSelection.selectedIds : new Set<number>()
  const selectionModeActive = canBulkContacts && contactSelection.selectionModeActive
  const toggleOne = (id: unknown) => {
    if (!canBulkContactsRef.current) return
    contactSelection.toggleOne(id)
  }
  const selectAllProp = {
    ...contactSelection.selectAllProp,
    onChange: (checked: boolean) => {
      if (!canBulkContactsRef.current) return
      contactSelection.selectAllProp.onChange(checked)
    },
  }
  useEffect(() => {
    if (canImportContacts) return
    setSelectedIds((current) => current.size ? new Set<number>() : current)
    setModal((current) => current === 'import' ? null : current)
  }, [canImportContacts, setSelectedIds])
  const [exportOpen, setExportOpen] = useState(false)
  useEffect(() => { setExportOpen(false) }, [canExportContacts, user?.id])
  // 11.1/11.2 (B6): in select mode a cell click toggles the row; out of it
  // the cell keeps opening the detail panel (long-press enters the mode).
  const handleContactCellClick = (customer: CustomerRow) => {
    if (selectionModeActive) {
      toggleOne(customer.id)
      return
    }
    setSelected(customer)
    setModal('detail')
  }
  // Gender/Created were already surfaced in the detail panel and XLSX
  // export (see the customer detail rows / export map below) but never
  // made it into this table's own column list -- added here so they're
  // visible without opening each row's detail panel.
  // 'Company' removed entirely (chat, Aug 25 2026) -- CustomerFormModal
  // never actually exposed an input for it, so it was a dead field a
  // customer could never set through the UI; dropped from the table
  // column set, search, form payload, and XLSX export. Suppliers keep
  // their own Company field (SuppliersTab.tsx) -- that form does expose
  // it and a business identity genuinely applies there.
  const customerColumns = [tr(t, 'name', 'Name'), tr(t, 'membership', 'Membership'), ...(pointsOn ? [tr(t, 'loyalty_points', 'Points')] : []), tr(t, 'phone', 'Phone'), tr(t, 'email', 'Email'), tr(t, 'gender', 'Gender'), tr(t, 'col_added', 'Added'), tr(t, 'options', 'Options')]

  const contactFilterSections = useMemo(() => ([
    // Part 567: the "arrange by" controls moved OFF the visible SortChip and
    // INTO the filter menu (user: "for customer move arrange by options to the
    // filter menu"), matching how Suppliers/Delivery already carry sort +
    // group inside their FilterMenu. Both still drive the single
    // `customerSortSpec` (server ORDER BY + section grouping), so persistence
    // and paging behaviour are unchanged -- only the control's home moved.
    {
      id: 'sort',
      label: tr(t, 'sort', 'Sort'),
      searchable: true,
      options: [
        { id: 'sort-desc', label: tr(t, 'newest_first', 'Newest first'), active: customerSortSpec.direction === 'desc', onClick: () => setCustomerSortSpec((current) => ({ ...current, direction: 'desc' })) },
        { id: 'sort-asc', label: tr(t, 'oldest_first', 'Oldest first'), active: customerSortSpec.direction === 'asc', onClick: () => setCustomerSortSpec((current) => ({ ...current, direction: 'asc' })) },
      ],
    },
    {
      id: 'group',
      label: tr(t, 'group_by', 'Group by'),
      options: [
        { id: 'group-time', label: tr(t, 'date', 'Date'), active: customerSortSpec.field === 'date', onClick: () => setCustomerSortSpec((current) => ({ ...current, field: 'date' })) },
        { id: 'group-alphabet', label: 'A-Z / ខ្មែរ', active: customerSortSpec.field === 'name', onClick: () => setCustomerSortSpec((current) => ({ ...current, field: 'name' })) },
      ],
    },
    // This section keeps the period narrowing it always bundled.
    {
      id: 'period',
      label: tr(t, 'period', 'Period'),
      searchable: true,
      options: buildPeriodFilterOptions({
        yearFilter, setYearFilter, monthFilter, setMonthFilter, availableYears,
        allTimeLabel: tr(t, 'all_time', 'All time'), language,
      }),
    },
    {
      id: 'gender',
      label: tr(t, 'gender', 'Gender'),
      multiple: true,
      options: [
        { id: 'gender-all', label: tr(t, 'all', 'All'), active: !genderPicks.length, onClick: () => setGenderPicks([]) },
        ...([['male', 'Male'], ['female', 'Female'], ['other', 'Other']] as const).map(([value, fallback]) => (
          { id: `gender-${value}`, label: tr(t, value, fallback), active: genderPicks.includes(value), onClick: () => setGenderPicks((current) => togglePick(current, value)) }
        )),
        { id: 'gender-unspecified', label: tr(t, 'no_gender', 'No gender'), active: genderPicks.includes('unspecified'), onClick: () => setGenderPicks((current) => togglePick(current, 'unspecified')) },
      ],
    },

  ]), [availableYears, customerSortSpec, genderPicks, language, monthFilter, t, yearFilter])
  const displayContactFilterSections = useMemo(() => (
    contactFilterSections.map((section) => {
      if (section.id !== 'group') return section
      return {
        ...section,
        options: section.options.map((option) => (
          option.id === 'group-alphabet' && isBrokenLocalizedString(option.label)
            ? { ...option, label: tr(t, 'alphabetical', 'A-Z / Khmer') }
            : option
        )),
      }
    })
  ), [contactFilterSections, t])
  const activeFilterCount = countActiveFlags([yearFilter !== 'all', monthFilter !== 'all', genderPicks.length > 0, customerSortSpec.direction !== 'desc', customerSortSpec.field !== 'date'])
  const hasActiveCustomerSearchOrFilters = deferredSearch.trim().length > 0 || activeFilterCount > 0
  const toggleSectionCollapsed = (sectionId: string) => setCollapsedSections((current) => {
    const next = new Set(current)
    if (next.has(sectionId)) next.delete(sectionId)
    else next.add(sectionId)
    return next
  })
  const isSectionFullySelected = (ids: Array<number | string> = []) => ids.length > 0 && ids.every((id) => selectedIds.has(Number(id)))
  const isSectionPartiallySelected = (ids: Array<number | string> = []) => ids.some((id) => selectedIds.has(Number(id))) && !isSectionFullySelected(ids)
  const toggleSectionSelection = (ids: Array<number | string>, checked: boolean) => {
    if (!canBulkContactsRef.current) return
    ids.forEach((id) => {
      const numericId = Number(id)
      const isSelected = selectedIds.has(numericId)
      if ((checked && !isSelected) || (!checked && isSelected)) toggleOne(numericId)
    })
  }

  const buildCustomerPayload = useCallback((customer: Partial<CustomerRow> = {}): CustomerPayload => ({
    name: String(customer.name || '').trim(),
    membership_number: String(customer.membership_number || '').trim().toUpperCase(),
    phone: customer.phone || '',
    email: customer.email || '',
    address: customer.address || '',
    notes: customer.notes || '',
    gender: customer.gender || '',
    // Carried through so a restored/redone customer keeps its original
    // join date -- contacts.ts's CUSTOMERS.columns allowlist accepts this
    // key specifically for this caller (see its own comment); left
    // undefined rather than '' when the snapshot has none, so pickColumns
    // skips the key entirely instead of writing an empty string over
    // whatever CURRENT_TIMESTAMP would have set.
    created_at: customer.created_at || undefined,
    userId: user?.id,
    userName: user?.name,
    __rename_cascade: 'carry',
    // Every caller of buildCustomerPayload replays an original snapshot
    // (undo/redo, not a fresh manual entry) -- see the type's own comment.
    // Harmless on the update call sites (PUT ignores it); on the create
    // call sites it lets a gap-fill race on the replayed membership_number
    // fall back to a fresh mint instead of a dead-end 400.
    isUndoRestore: true,
  }), [user?.id, user?.name])

  const runCustomerMutation = useCallback(async (loader: () => unknown | Promise<unknown>, label: string): Promise<CustomerMutationResult> => {
    try {
      return await withLoaderTimeout(loader, label, CUSTOMER_MUTATION_TIMEOUT_MS) as CustomerMutationResult
    } catch (error) {
      // Every delete (button, bulk, undo of an add, redo of a delete) passes here.
      throw localizeContactHistoryRefusal(error, (key, fallback) => tr(t, key, fallback), 'customer_has_history')
    }
  }, [t])

  const clearLoadWatchdog = useCallback(() => {
    if (loadWatchdogRef.current != null) {
      window.clearTimeout(loadWatchdogRef.current)
      loadWatchdogRef.current = null
    }
  }, [])

  const load = useCallback(async ({ silent = false, label = 'Customers' }: { silent?: boolean, label?: string } = {}): Promise<void> => {
    if (loadPromiseRef.current) return loadPromiseRef.current
    const requestId = beginTrackedRequest(loadRequestRef)
    const promise = (async () => {
      clearLoadWatchdog()
      setRefreshing(true)
      if (!silent || !loadedOnceRef.current) {
        setLoading(true)
        setLoadError('')
        loadWatchdogRef.current = window.setTimeout(() => {
          if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
          setLoadError(tr(t, 'customers_load_slow', 'Customers are slow to load. Tap Retry.'))
        }, 15000)
      }
      try {
        const baseQuery = { ...customerQuery, includePoints: '1' }
        const data = await withLoaderTimeout(() => getCustomerApi().getCustomers(baseQuery), label, 12000)
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        const items = normalizeCustomerRows(data)
        setCustomers(items)
        const payload = getApiListPayload(data)
        setCustomerTotal(Number(payload?.total || items.length || 0))
        if (payload) {
          setCustomerPage(Number(payload.page || customerPage) || 1)
          setCustomerPageSize(Number(payload.pageSize || customerPageSize) || customerPageSize)
          const years = Array.isArray(payload.availableYears)
            ? payload.availableYears.map((value) => String(value)).filter((value) => /^\d{4}$/.test(value))
            : getAvailableYears(items, (customer) => customer?.created_at)
          setAvailableYears(years)
        } else {
          setAvailableYears(getAvailableYears(items, (customer) => customer?.created_at))
        }
        loadedOnceRef.current = true
        setLoadError('')
      } catch (error: unknown) {
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        const message = getErrorMessage(error, 'Failed to load customers')
        if (!loadedOnceRef.current) {
          setLoadError(message)
          notify(message, 'error')
        } else {
          const refreshMessage = tr(t, 'customers_refresh_failed', 'Not refreshed. Showing the last list loaded.')
          setLoadError((current) => current || refreshMessage)
          notify(refreshMessage, 'warning')
        }
      } finally {
        clearLoadWatchdog()
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        setLoading(false)
        setRefreshing(false)
      }
    })()
    const wrappedPromise = promise.finally(() => {
      if (loadPromiseRef.current === wrappedPromise) {
        loadPromiseRef.current = null
      }
    })
    loadPromiseRef.current = wrappedPromise
    return wrappedPromise
  }, [clearLoadWatchdog, customerPage, customerPageSize, customerQuery, notify, t])

  useEffect(() => {
    setCustomerPage(1)
  }, [customerFilters])

  useEffect(() => {
    if (!active) {
      setHistoryReady(false)
      return undefined
    }
    if (!loadedOnceRef.current || loading) return undefined
    setHistoryReady(true)
    return undefined
  }, [active, loading])

  useEffect(() => {
    if (!active) {
      clearLoadWatchdog()
      invalidateTrackedRequest(loadRequestRef)
      loadPromiseRef.current = null
      setLoading(false)
      return undefined
    }
    load({ silent: loadedOnceRef.current })
    return () => {
      clearLoadWatchdog()
      invalidateTrackedRequest(loadRequestRef)
      loadPromiseRef.current = null
    }
  }, [active, clearLoadWatchdog, load])
  useEffect(() => {
    if (!active || syncChannelName !== 'customers') return
    load({ silent: true, label: 'Customers refresh' })
  }, [active, load, syncChannelName, syncChannelTs])

  const handleSave = async (form: Partial<CustomerRow>, untouched: UntouchedPhoneFields = ALL_PHONE_FIELDS_SENT) => {
    if (savingGate.blocked) {
      notify(savingGate.reason, 'error')
      return { success: false }
    }
    if (!beginSingleAction(saveInFlightRef)) return
    if (!String(form.name || '').trim()) {
      finishSingleAction(saveInFlightRef)
      notify(tr(t, 'name_required', 'Name required'), 'error')
      return
    }
    // Creating: a blank number is correct -- the server mints the next one in
    // the LC- house sequence. Editing: an existing customer must keep one.
    if (selected && !String(form.membership_number || '').trim()) {
      finishSingleAction(saveInFlightRef)
      notify(tr(t, 'membership_number_required', 'Membership number is required'), 'error')
      return
    }

    try {
      const existingSnapshot = selected ? cloneHistorySnapshot(selected) : null
      const payload: CustomerPayload = { ...form, ...(selected ? { updated_at: selected.updated_at } : {}), userId: user?.id, userName: user?.name } as CustomerPayload
      const oldName = selected ? String(selected.name || '').trim() : ''
      const newName = String(form.name || '').trim()
      if (selected && oldName && oldName.toLowerCase() !== newName.toLowerCase()) {
        const impact = await getCustomerApi().getCustomerRenameImpact(selected.id, newName)
        if (impact.target_exists) {
          notify(tr(t, 'contact_name_exists', '"{name}" already exists. Choose in Conflicts which to keep.').replace('{name}', () => newName), 'warning')
          return
        }
        const choice = await askRenameChoice({ kind: 'customer', from: oldName, to: newName, impact, choices: ['carry', 'only'] })
        if (choice === 'cancel') return
        payload.__rename_cascade = choice === 'carry' ? 'carry' : 'record_only'
      }
      const result = selected
        ? await runCustomerMutation(() => getCustomerApi().updateCustomer(selected.id, withoutUntouchedPhoneFields(payload, untouched)), 'Update customer')
        : await runCustomerMutation(() => getCustomerApi().createCustomer(payload), 'Create customer')
      if (result?.success === false) {
        notify(result.error || 'Failed', 'error')
        return
      }
      if (selected && existingSnapshot) {
        const nextSnapshot = cloneHistorySnapshot({ ...existingSnapshot, ...payload, id: selected.id })
        const undoBlocked = undoNeedsHiddenPhone(existingSnapshot, untouched) || undoNeedsHiddenValue(existingSnapshot, nextSnapshot)
        actionHistory.pushAction({
          label: `Edit customer ${existingSnapshot.name || nextSnapshot.name || ''}`.trim(),
          undoRefused: undoBlocked,
          undo: undoBlocked ? () => { throw new Error(tr(t, 'contact_undo_phone_hidden', UNDO_PHONE_HIDDEN_FALLBACK)) } : async () => {
            const restoreResult = await runCustomerMutation(
              () => getCustomerApi().updateCustomer(existingSnapshot.id, withoutUntouchedPhoneFields(buildCustomerPayload(existingSnapshot), untouched)),
              'Undo customer edit',
            )
            if (restoreResult?.success === false) throw new Error(restoreResult.error || 'Failed to restore customer')
            await load({ silent: true, label: 'Customers undo edit' })
          },
          redo: async () => {
            const redoResult = await runCustomerMutation(
              () => getCustomerApi().updateCustomer(nextSnapshot.id, withoutUntouchedPhoneFields(buildCustomerPayload(nextSnapshot), untouched)),
              'Redo customer edit',
            )
            if (redoResult?.success === false) throw new Error(redoResult.error || 'Failed to reapply customer changes')
            await load({ silent: true, label: 'Customers redo edit' })
          },
        })
      } else {
        let createdCustomerId = extractHistoryResultId(result)
        const createdSnapshot = cloneHistorySnapshot({ ...payload, id: createdCustomerId })
        if (createdCustomerId > 0) {
          actionHistory.pushAction({
            label: `Add customer ${createdSnapshot.name || ''}`.trim(),
            undo: async () => {
              await runCustomerMutation(() => getCustomerApi().deleteCustomer(createdCustomerId), 'Undo customer create')
              await load({ silent: true, label: 'Customers undo create' })
            },
            redo: async () => {
              const recreateResult = await runCustomerMutation(
                () => getCustomerApi().createCustomer(buildCustomerPayload(createdSnapshot)),
                'Redo customer create',
              )
              if (recreateResult?.success === false) throw new Error(recreateResult.error || 'Failed to recreate customer')
              createdCustomerId = extractHistoryResultId(recreateResult)
              await load({ silent: true, label: 'Customers redo create' })
            },
          })
        }
      }
      // Part 157: a Review Required edit now comes back with `partial:
      // true` when the server silently dropped every field except name
      // (see routes/contacts.ts's PUT handler) -- surface that instead of
      // the generic "Updated" toast so the user isn't left thinking their
      // full set of changes actually saved.
      if (selected && (result as { partial?: boolean } | null)?.partial) {
        notify(tr(t, 'contact_partial_update_notice', 'Only the name was saved -- your other changes need Full Access to Contacts.'), 'warning')
      } else {
        notify(selected ? tr(t, 'customer_updated', 'Updated') : tr(t, 'customer_added', 'Added'))
      }
      setModal(null)
      setSelected(null)
      // P4-4b item 6: an edit's PUT response already IS the updated row, so
      // patch it into place instead of re-running the whole filtered/
      // sorted/paginated search (with its loyalty-points/portal-account
      // joins) just to reflect one row changing. A create's correct
      // position on that same server-sorted/paginated list can't be
      // determined from the response alone (it may land on a different
      // page or sort slot entirely), so creates still take the full load()
      // -- same "patch only when the target position is already known"
      // rule productStockAdjustPatchNotRefetch.test.ts pins for Products.tsx.
      // Falls back to the full load() if the id somehow isn't present in
      // the currently-loaded page (patchCustomerRow returns null).
      if (selected && result && typeof result === 'object') {
        const patched = patchCustomerRow(customers, selected.id, result as Record<string, unknown>)
        if (patched) {
          setCustomers(patched)
        } else {
          await load({ silent: true, label: 'Customers after save' })
        }
      } else {
        await load({ silent: true, label: 'Customers after save' })
      }
      return { success: true }
    } catch (error: unknown) {
      const duplicateCheck = readContactDuplicateDecisionError(error)
      if (duplicateCheck) return { duplicateDecisionRequired: duplicateCheck }
      // A refused version: refresh the list so the row, and the form it
      // reopens with, carry the version that won instead of replaying the
      // one this screen loaded with.
      if (isWriteConflictError(error)) void load({ silent: true, label: 'Customers conflict reload' })
      notify(getErrorMessage(error, 'Failed'), 'error')
      return { success: false }
    } finally {
      finishSingleAction(saveInFlightRef)
    }
  }

  const handleUseExisting = async (match: ContactDuplicateMatch) => {
    try {
      const data = await withLoaderTimeout(
        () => getCustomerApi().getCustomers({ ids: [String(match.id)] }),
        'Load existing customer',
        12000,
      )
      const existing = normalizeCustomerRows(data).find((customer) => Number(customer.id) === Number(match.id))
      if (!existing) throw new Error('The existing customer could not be loaded')
      setSelected(existing)
      setModal('detail')
      resolveContactDuplicateSyncError(match)
    } catch (error) {
      notify(getErrorMessage(error, tr(t, 'contact_duplicate_existing_load_failed', 'Could not load the existing record. Try again.')), 'error')
    }
  }

  const handleDelete = async (customer: CustomerRow) => {
    if (!beginSingleAction(deleteInFlightRef)) return
    if (!(await askToConfirm({
      title: tr(t, 'confirm_delete_customer', 'Delete customer?'),
      message: customer.name,
      confirmLabel: tr(t, 'delete', 'Delete'),
      danger: true,
    }))) {
      finishSingleAction(deleteInFlightRef)
      return
    }
    try {
      const snapshot = cloneHistorySnapshot(customer)
      await runCustomerMutation(() => getCustomerApi().deleteCustomer(customer.id, customer.updated_at), 'Delete customer')
      let restoredCustomerId = 0
      actionHistory.pushAction({
        label: `Delete customer ${snapshot.name || ''}`.trim(),
        undo: async () => {
          const restoreResult = await runCustomerMutation(
            () => getCustomerApi().createCustomer(buildCustomerPayload(snapshot)),
            'Undo customer delete',
          )
          if (restoreResult?.success === false) throw new Error(restoreResult.error || 'Failed to restore customer')
          restoredCustomerId = extractHistoryResultId(restoreResult)
          await load({ silent: true, label: 'Customers undo delete' })
        },
        redo: async () => {
          const targetId = restoredCustomerId || Number(snapshot.id || 0)
          if (!targetId) return
          await runCustomerMutation(() => getCustomerApi().deleteCustomer(targetId), 'Redo customer delete')
          await load({ silent: true, label: 'Customers redo delete' })
        },
      })
      notify(tr(t, 'customer_deleted', 'Deleted'))
      setModal(null)
      setSelected(null)
      await load({ silent: true, label: 'Customers after delete' })
    } catch (error: unknown) {
      notify(getErrorMessage(error, 'Failed'), 'error')
    } finally {
      finishSingleAction(deleteInFlightRef)
    }
  }

  const handleBulkDelete = async () => {
    if (!canBulkContactsRef.current || !selectedIds.size || !beginSingleAction(bulkDeleteInFlightRef, { blocked: bulkActionBusy })) return
    const withHistory = buildSelectedSnapshots(customers, [...selectedIds]).filter(customerRowShowsHistory).length
    if (!(await askToConfirm({
      title: tr(t, 'confirm_delete_customers', 'Delete selected customers?'),
      items: [{ label: tr(t, 'selected', 'Selected'), value: selectedIds.size }, ...(withHistory ? [{ label: tr(t, 'contact_bulk_has_history', 'Has history, kept'), value: withHistory }] : [])],
      confirmLabel: tr(t, 'delete', 'Delete'),
      danger: true,
    }))) {
      finishSingleAction(bulkDeleteInFlightRef)
      return
    }
    const ids = [...selectedIds]
    const snapshots = buildSelectedSnapshots(customers, ids)
    const snapshotById = new Map(snapshots.map((row) => [Number(row.id), row]))
    const failedIds = []
    setBulkActionBusy(true)
    try {
      const deleteRun = await runConcurrentTasks(ids, async (id: number) => {
        await runCustomerMutation(() => getCustomerApi().deleteCustomer(id, snapshotById.get(Number(id))?.updated_at as string | null | undefined), 'Bulk delete customers')
        return Number(id)
      })
      const deletedCount = deleteRun.successes.length
      failedIds.push(...deleteRun.failures.map((entry) => Number(entry.item)).filter((id) => Number.isFinite(id)))
      setSelectedIds(new Set(failedIds))
      await load({ silent: true, label: 'Customers refresh after delete' })
      const failedIdSet = new Set(failedIds)
      const deletedSnapshots = snapshots.filter((snapshot) => !failedIdSet.has(Number(snapshot?.id || 0)))
      if (deletedCount > 0 && deletedSnapshots.length) {
        let restoredEntries: Array<{ restoredId: number }> = []
        actionHistory.pushAction({
          label: `Delete ${deletedCount} customer${deletedCount === 1 ? '' : 's'}`,
          undo: async () => {
            if (!canBulkContactsRef.current) throw new Error(t('no_permission') || 'No permission')
            const restoreRun = await runConcurrentTasks(deletedSnapshots, async (snapshot: CustomerRow) => {
              const result = await runCustomerMutation(() => getCustomerApi().createCustomer({
                name: snapshot.name || '',
                membership_number: snapshot.membership_number || '',
                phone: snapshot.phone || '',
                email: snapshot.email || '',
                address: snapshot.address || '',
                notes: snapshot.notes || '',
                userId: user?.id,
                userName: user?.name,
                // See CustomerPayload's isUndoRestore comment: this replays
                // each deleted customer's own membership_number verbatim, so
                // a gap-fill race on that freed slot must re-mint, not 400.
                isUndoRestore: true,
              }), 'Restore deleted customers')
              return { restoredId: Number(result?.id || result?.data?.id || 0) }
            })
            if (restoreRun.failures.length) throw (restoreRun.failures[0]?.error || new Error('Failed to restore customer'))
            restoredEntries = restoreRun.successes.map((entry) => entry.value as { restoredId: number })
            await load({ silent: true, label: 'Customers restore deleted' })
          },
          redo: async () => {
            if (!canBulkContactsRef.current) throw new Error(t('no_permission') || 'No permission')
            const idsToDelete = restoredEntries.map((entry) => Number(entry.restoredId || 0)).filter((id) => id > 0)
            const redoRun = await runConcurrentTasks(idsToDelete, async (id: number) => (
              runCustomerMutation(() => getCustomerApi().deleteCustomer(id), 'Redo bulk customer delete')
            ))
            if (redoRun.failures.length) throw (redoRun.failures[0]?.error || new Error('Failed to re-delete customer'))
            await load({ silent: true, label: 'Customers redo delete' })
          },
        })
      }
      const keptNames = deleteRun.failures.filter((entry) => isContactHistoryRefusal(entry.error)).map((entry) => String(snapshotById.get(Number(entry.item))?.name || `#${entry.item}`))
      if (keptNames.length) {
        notify(contactBulkKeptMessage((key, fallback) => tr(t, key, fallback), deletedCount, failedIds.length, keptNames), 'warning')
      } else if (failedIds.length) {
        notify(tr(t, 'delivery_contacts_bulk_partial', 'Deleted {deleted}, {failed} not deleted.').replace('{deleted}', String(deletedCount)).replace('{failed}', String(failedIds.length)), 'warning')
      } else {
        notify(`${deletedCount} ${tr(t, 'deleted', 'deleted')}`)
      }
    } finally {
      finishSingleAction(bulkDeleteInFlightRef)
      setBulkActionBusy(false)
    }
  }

  const customerExportRows = (rows: CustomerRow[]) => rows.map((customer) => {
    const gender = String(customer.gender || '').toLowerCase()
    return {
      Name: customer.name || '',
      Membership_Number: customer.membership_number || '',
      Phone: customer.phone || '',
      Email: customer.email || '',
      Gender: ['male', 'female', 'other'].includes(gender) ? tr(t, gender, gender) : customer.gender || '',
      Options: parseContactOptions(customer.address).map((option) => `[${option.label || tr(t, 'option', 'Option')}] ${[option.name, option.phone, option.email, option.address].filter(Boolean).join(' | ')}`).join(' || '),
      Notes: customer.notes || '',
      Created: customer.created_at ? fmtDateTime24(customer.created_at) : '',
    }
  })

  const readCustomerExport = async ({ signal, onProgress }: ExportRequest) => {
    try {
      const { sort, dir, ...filters } = customerFilters
      const answer = await (await loadContactReadTransportModule()).getContactExport('customers', filters, { sort, dir }, { signal, onProgress })
      return {
        ...answer,
        rows: customerExportRows(answer.rows as CustomerRow[]),
        stillCurrent: () => {
          if (answer.stillCurrent()) return true
          notify(tr(t, 'export_stopped', 'Export stopped. No file was saved.'), 'error')
          return false
        },
      }
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'export_unavailable') throw new Error(tr(t, 'export_not_available', 'Export is not available yet.'))
      if ((error as { name?: unknown } | null)?.name === 'AbortError') throw new Error('')
      throw error
    }
  }

  const exportSources = (): ExportSource[] => {
    const searched = deferredSearch.trim()
    const picked = [
      searched ? `"${searched}"` : '',
      genderPicks.map((value) => (value === 'unspecified' ? tr(t, 'no_gender', 'No gender') : tr(t, value, value))).join(', '),
      yearFilter === 'all' ? '' : monthFilter === 'all' ? yearFilter : `${monthFilter.padStart(2, '0')}/${yearFilter}`,
    ].filter(Boolean)
    const ticked = customers.filter((customer) => selectedIds.has(Number(customer.id)))
    return [
      {
        id: 'matching',
        label: tr(t, 'export_all_matching', 'All matching'),
        detail: picked.join(' · '),
        count: refreshing || loadError || search !== deferredSearch ? null : customerTotal,
        fileName: picked.length ? 'customers-filtered' : 'customers',
        load: readCustomerExport,
      },
      // A ticked row this page does not hold cannot be written, so the file is refused rather than cut.
      ...(selectedIds.size ? [{
        id: 'selected',
        label: tr(t, 'selected', 'Selected'),
        count: ticked.length,
        fileName: 'customers-selected',
        load: async () => ({ rows: customerExportRows(ticked), total: selectedIds.size, stopped: ticked.length < selectedIds.size }),
      }] : []),
    ]
  }

  const sectionChips: Array<{ key: CustomerSection; label: string; icon: typeof List }> = [
    { key: 'directory', label: tr(t, 'customer_directory', 'Directory'), icon: List },
    ...(canViewFinancialHistory ? [{ key: 'invoices' as const, label: tr(t, 'invoices', 'Invoices'), icon: Receipt }] : []),
  ]

  const sectionTabs = (
    <ChipRail label={tr(t, 'sections', 'Sections')} data-sub-sections="">
      {sectionChips.map((chip) => {
        const Icon = chip.icon
        return (
          <RailChip key={chip.key} selected={section === chip.key} onClick={() => setSection(chip.key)} icon={<Icon className="h-3.5 w-3.5" />}>
            {chip.label}
          </RailChip>
        )
      })}
    </ChipRail>
  )

  const showInvoices = canViewFinancialHistory && section === 'invoices'
  const pageActions = contactPageActions({
    manageLabel: tr(t, 'manage', 'Manage'),
    add: canAddContact ? { label: tr(t, 'add_customer', 'Add Customer'), short: tr(t, 'add', 'Add'), onClick: () => { setSelected(null); setModal('form') } } : null,
    manageItems: ([
            ...(canImportContacts ? [{ label: tr(t, 'import_contacts', 'Import'), onClick: () => { if (!canImportContactsRef.current) return; setModal('import') }, color: 'blue' as const, icon: <Download className="h-4 w-4 shrink-0" /> }] : []),
            ...(canRestoreCustomerGender ? [{
              label: tr(t, 'customer_gender_restore', 'Restore customer gender'),
              onClick: () => { if (!canRestoreCustomerGenderRef.current) return; setModal('gender-restoration') },
              color: 'orange' as const,
              icon: <Settings2 className="h-4 w-4 shrink-0" />,
            }] : []),
            ...(canExportContacts ? [{
              label: tr(t, 'export', 'Export'),
              color: 'green',
              icon: <Upload className="h-4 w-4 shrink-0" />,
              onClick: () => { if (mayExport()) setExportOpen(true) },
            }] : []),
          ] as PortalMenuItem[]),
  })

  return (
    <div className="flex flex-col gap-3">
      {showInvoices ? (
        <Suspense fallback={<>{sectionTabs}<div className="py-6 text-center text-sm text-gray-400">{tr(t, 'loading', 'Loading...')}</div></>}>
          <ArInvoicesSection t={t} leading={sectionTabs} onCustomer={showOnly} />
        </Suspense>
      ) : (
      <>
      <ContactToolbar
        tabs={sectionTabs}
        history={<ActionHistoryBar history={actionHistory as unknown as ActionHistoryBarHistory} summaryMode="compact" t={t} className="shrink-0" showLabel />}
        actions={pageActions}
        actionHost={actionHost}
        pagerRef={setPagerHost}
        search={(
          <SearchInput
            id="customer-search"
            name="customer_search"
            value={search}
            onChange={setSearch}
            placeholder={tr(t, 'search_customers_placeholder', `${tr(t, 'search', 'Search')} customers`)}
            className="block w-full"
          />
        )}
      >
          {loadError ? (
            <button
              type="button"
              className="btn-secondary whitespace-nowrap text-sm text-amber-700 dark:text-amber-300"
              onClick={() => load({ silent: false, label: 'Customers retry' })}
            >
              {tr(t, 'retry', 'Retry')}
            </button>
          ) : null}
          {canBulkContacts && selectedIds.size > 0 && canBulkDeleteContacts ? (
            <button
              className="btn-secondary whitespace-nowrap text-sm text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:cursor-not-allowed disabled:opacity-60"
              onClick={handleBulkDelete}
              disabled={bulkActionBusy}
            >
              {tr(t, 'delete_selected_count', 'Delete {count}').replace('{count}', String(selectedIds.size))}
            </button>
          ) : null}
          <FilterMenu
            label={tr(t, 'filters', 'Filters')}
            activeCount={activeFilterCount}
            sections={displayContactFilterSections}
            onClear={() => {
              setYearFilter('all')
              setMonthFilter('all')
              setCustomerSortSpec({ field: 'date', direction: 'desc' })
              setGenderPicks([])
            }}
            compact
            mobileIconOnly
          />
      </ContactToolbar>

      {loadError ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-900/20 dark:text-amber-200">
          {loadError}
        </div>
      ) : null}

      <ContactTable
        loading={loading}
        rows={displayRows}
        emptyLabel={
          refreshing
            ? tr(t, 'searching', 'Searching...')
            : hasActiveCustomerSearchOrFilters
              ? tr(t, 'no_matching_customers', 'No matching customers')
              : tr(t, 'no_customers', 'No customers')
        }
        compactEmptyState={hasActiveCustomerSearchOrFilters}
        columns={customerColumns}
        widthTable="contacts_customers"
        columnKeys={['name', 'membership', ...(pointsOn ? ['points'] : []), 'phone', 'email', 'gender', 'added', 'options']}
        selectAll={selectAllProp}
        selectionModeActive={selectionModeActive}
        totalCount={customerTotal || visibleCustomers.length}
        page={customerPage}
        pageSize={customerPageSize}
        onPageChange={setCustomerPage}
        onPageSizeChange={setCustomerPageSize}
        onRetry={() => load({ silent: false, label: 'Customers retry' })}
        loadingLabel={tr(t, 'loading_customers', 'Loading customers...')}
        loadingDetails={tr(t, 'contacts_loading_details', 'Fetching customers, filters, and grouped sections.')}
        t={t}
        renderRow={(customer) => {
          if (isSectionRow(customer)) {
            const section = customer.section
            return (
              <tr key={section.id} className="bg-slate-100/90 dark:bg-slate-800/80">
                <td colSpan={customerColumns.length + 2} className="px-4 py-2">
                  <div className="flex items-center justify-between gap-3">
                    <label className="inline-flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
                      {selectionModeActive ? (
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded"
                        checked={isSectionFullySelected(section.ids)}
                        ref={(node) => {
                          if (node) node.indeterminate = isSectionPartiallySelected(section.ids)
                        }}
                        onChange={(event) => toggleSectionSelection(section.ids, event.target.checked)}
                        aria-label={`${t('select')} ${section.label}`}
                      />
                      ) : null}
                      <span>{section.label}</span>
                      <span className="normal-case tracking-normal text-slate-400">{section.items.length}</span>
                    </label>
                    <div className="flex items-center gap-1">
                      <button type="button" className="edge-control inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-white/70 hover:text-slate-700 dark:text-slate-300 dark:hover:bg-slate-700/60 dark:hover:text-white" onClick={() => toggleSectionCollapsed(section.id)}>
                        {customer.collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        {customer.collapsed ? (t('expand') || 'Expand') : (t('collapse') || 'Collapse')}
                      </button>
                    </div>
                  </div>
                </td>
              </tr>
            )
          }
          const customerRow = customer as CustomerRow
          const options = parseContactOptions(customerRow.address)
          const primaryOption = getPrimaryContactOption(options, {
            fallback: {
              name: customerRow.name || '',
              phone: customerRow.phone || '',
              email: customerRow.email || '',
              address: '',
            },
          })
          const rowLongPressState = getRowLongPressState(Number(customerRow.id))
          const rowLongPress = createLongPressHandlers(rowLongPressState, {
            disabled: !canBulkContacts || selectionModeActive,
            onLongPress: () => {
              if (!selectedIds.has(Number(customerRow.id))) toggleOne(customerRow.id)
            },
            // No onClick: plain taps keep hitting the cells' own handlers.
          })
          return (
            <tr
              key={customerRow.id}
              aria-current={modal === 'detail' && selected?.id === customerRow.id ? 'true' : undefined}
              className={`table-row cursor-pointer select-none hover:bg-gray-50 dark:hover:bg-gray-700/30 ${selectedIds.has(Number(customerRow.id)) ? 'bg-blue-50 dark:bg-blue-900/20' : ''}`}
              {...(canBulkContacts && !selectionModeActive ? rowLongPress : {})}
              onClickCapture={(event) => {
                // Swallow the ghost click that follows a fired long-press so
                // entering select mode doesn't also open the detail panel.
                if (consumeLongPressClick(rowLongPressState)) {
                  event.preventDefault()
                  event.stopPropagation()
                }
              }}
            >
              <td className={selectionModeActive ? 'w-10 px-3 py-2' : 'w-0 px-0 py-2'} onClick={(event) => event.stopPropagation()}>
                {selectionModeActive ? (
                <>
                <label htmlFor={`customer-select-${customerRow.id}`} className="sr-only">{`${t('select')} ${customerRow.name}`}</label>
                <input id={`customer-select-${customerRow.id}`} name={`customer_select_${customerRow.id}`} type="checkbox" className="h-4 w-4 cursor-pointer rounded" checked={selectedIds.has(Number(customerRow.id))} onChange={() => toggleOne(customerRow.id)} />
                </>
                ) : null}
              </td>
              <td className="max-w-[10rem] cursor-pointer px-3 py-1.5 font-medium text-gray-900 xl:max-w-[13rem] dark:text-white" onClick={() => handleContactCellClick(customerRow)}>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="detail-scroll-text">{customerRow.name}</span>
                  {customerRow.portal_account ? (
                    <span className="inline-flex shrink-0 items-center rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300" title={tr(t, 'portal_account_flag_title', 'Has a storefront account')}>
                      {tr(t, 'portal_account_flag', 'Account')}
                    </span>
                  ) : null}
                </span>
              </td>
              <td className="max-w-[10rem] cursor-pointer px-3 py-1.5 font-mono text-[11px] text-blue-600 dark:text-blue-400" title={customerRow.membership_number || undefined} onClick={() => handleContactCellClick(customerRow)}><span className="detail-scroll-text">{customerRow.membership_number || '--'}</span></td>
              {pointsOn ? (
                <td className="beside:hidden cursor-pointer px-3 py-1.5 font-semibold text-blue-600 dark:text-blue-300" onClick={() => handleContactCellClick(customerRow)}>
                  {formatPoints(customerRow.points_balance)}
                </td>
              ) : null}
              <td className="cursor-pointer whitespace-nowrap px-3 py-1.5 text-gray-500" onClick={() => handleContactCellClick(customerRow)}>{primaryOption.phone || customerRow.phone || '-'}</td>
              <td className="beside:hidden max-w-[12rem] cursor-pointer px-3 py-1.5 text-[11px] text-gray-500" onClick={() => handleContactCellClick(customerRow)}><span className="detail-scroll-text">{primaryOption.email || customerRow.email || '-'}</span></td>
              <td className="beside:hidden cursor-pointer px-3 py-1.5 text-gray-500" onClick={() => handleContactCellClick(customerRow)}>{customerRow.gender ? tr(t, customerRow.gender, customerRow.gender) : tr(t, 'unspecified', 'Unspecified')}</td>
              <td className="beside:hidden cursor-pointer whitespace-nowrap px-3 py-1.5 text-[11px] text-gray-500" onClick={() => handleContactCellClick(customerRow)}>{fmtDateTime24(customerRow.created_at)}</td>
              <td className="beside:hidden cursor-pointer px-3 py-1.5" onClick={() => handleContactCellClick(customerRow)}>
                {options.length === 0 ? (
                  <span className="text-xs text-gray-400">-</span>
                ) : (
                  <div className="flex flex-wrap items-center gap-1">
                    {options.slice(0, 2).map((option, index) => (
                      <span key={index} className="badge-blue max-w-[90px] detail-scroll-text text-xs">{option.label || `${tr(t, 'option', 'Option')} ${index + 1}`}</span>
                    ))}
                    {options.length > 2 ? <span className="text-xs text-gray-400">+{options.length - 2}</span> : null}
                  </div>
                )}
              </td>
              <td className="beside:hidden px-2 py-1.5 text-right" onClick={(event) => event.stopPropagation()}>
                <ThreeDotMenu onDetails={() => { setSelected(customerRow); setModal('detail') }} onEdit={canEditContact ? () => { setSelected(customerRow); setModal('form') } : undefined} onDelete={canDeleteContact && !customerRowShowsHistory(customerRow) ? () => handleDelete(customerRow) : undefined} />
              </td>
            </tr>
          )
        }}
        renderCard={(customer) => {
          if (isSectionRow(customer)) {
            const section = customer.section
            return (
              <div key={section.id} className="rounded-xl bg-slate-100 px-3 py-2 dark:bg-slate-800/70">
                <div className="flex items-center justify-between gap-3">
                  <label className="inline-flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
                    {selectionModeActive ? (
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded"
                      checked={isSectionFullySelected(section.ids)}
                      ref={(node) => {
                        if (node) node.indeterminate = isSectionPartiallySelected(section.ids)
                      }}
                      onChange={(event) => toggleSectionSelection(section.ids, event.target.checked)}
                      aria-label={`${t('select')} ${section.label}`}
                    />
                    ) : null}
                    <span>{section.label}</span>
                    <span className="normal-case tracking-normal text-slate-400">{section.items.length}</span>
                  </label>
                  <div className="flex items-center gap-1">
                    <button type="button" className="edge-control inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-white/70 hover:text-slate-700 dark:text-slate-300 dark:hover:bg-slate-700/60 dark:hover:text-white" onClick={() => toggleSectionCollapsed(section.id)}>
                      {customer.collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              </div>
            )
          }
          const customerRow = customer as CustomerRow
          const options = parseContactOptions(customerRow.address)
          const primaryOption = getPrimaryContactOption(options, {
            fallback: {
              name: customerRow.name || '',
              phone: customerRow.phone || '',
              email: customerRow.email || '',
              address: '',
            },
          })
          const cardLongPressState = getRowLongPressState(Number(customerRow.id))
          const cardLongPress = createLongPressHandlers(cardLongPressState, {
            disabled: !canBulkContacts || selectionModeActive,
            onLongPress: () => {
              if (!selectedIds.has(Number(customerRow.id))) toggleOne(customerRow.id)
            },
          })
          // Contact-method count shown next to the name: the default
          // phone/email counts as 1 (customers store extra options in the
          // `address` JSON separately from the phone/email columns), so a
          // customer with only a default reads "1" and each extra option
          // bumps it -- one default + one option = 2.
          const contactCount = options.length + ((customerRow.phone || customerRow.email) ? 1 : 0)
          const cardPhone = primaryOption.phone || customerRow.phone || ''
          return (
            <div
              key={customerRow.id}
              className={`card flex min-h-11 cursor-pointer select-none items-center gap-2 px-3 py-2 ${selectedIds.has(Number(customerRow.id)) ? 'bg-blue-50 ring-2 ring-blue-400 dark:bg-blue-900/20' : ''}`}
              onClick={() => handleContactCellClick(customerRow)}
              {...(canBulkContacts && !selectionModeActive ? cardLongPress : {})}
              onClickCapture={(event) => {
                if (consumeLongPressClick(cardLongPressState)) {
                  event.preventDefault()
                  event.stopPropagation()
                }
              }}
            >
              {selectionModeActive ? (
              <div className="flex-shrink-0" onClick={(event) => { event.stopPropagation(); toggleOne(customerRow.id) }}>
                <label htmlFor={`customer-card-select-${customerRow.id}`} className="sr-only">{`${t('select')} ${customerRow.name}`}</label>
                <input id={`customer-card-select-${customerRow.id}`} name={`customer_card_select_${customerRow.id}`} type="checkbox" className="h-5 w-5 cursor-pointer rounded" checked={selectedIds.has(Number(customerRow.id))} onChange={() => toggleOne(customerRow.id)} />
              </div>
              ) : null}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="detail-scroll-text text-sm font-semibold text-gray-900 dark:text-white">{customerRow.name}</span>
                  {contactCount > 0 ? (
                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-semibold text-blue-600 dark:bg-blue-900/40 dark:text-blue-300" title={`${contactCount} ${tr(t, 'contact_options', 'contact options')}`}>
                      <Phone className="h-2.5 w-2.5" />{contactCount}
                    </span>
                  ) : null}
                  {customerRow.portal_account ? (
                    <span className="inline-flex shrink-0 items-center rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300" title={tr(t, 'portal_account_flag_title', 'Has a storefront account')}>
                      {tr(t, 'portal_account_flag', 'Account')}
                    </span>
                  ) : null}
                </div>
                <div className="detail-scroll-text text-[11px] text-gray-500">
                  {cardPhone ? <span className="mr-2">{cardPhone}</span> : null}
                  {customerRow.membership_number ? <span className="font-mono text-blue-500">{customerRow.membership_number}</span> : null}
                  {pointsOn && customerRow.membership_number ? <span className="mx-1 text-gray-300 dark:text-gray-600">·</span> : null}
                  {pointsOn ? <span className="font-semibold text-blue-600 dark:text-blue-300">{formatPoints(customerRow.points_balance)} {tr(t, 'points_short', 'pts')}</span> : null}
                </div>
              </div>
            </div>
          )
        }}
        pagerHost={pagerHost}
      />
      </>
      )}

      {modal === 'form' && isContactFormAllowed(contactWrite, selected) ? (
        <Suspense fallback={null}>
          <CustomerFormModal customer={selected} onSave={handleSave} onUseExisting={handleUseExisting} onClose={() => { setModal(null); setSelected(null) }} savingBlockedText={savingGate.reason} t={t} />
        </Suspense>
      ) : null}
      {canImportContacts && modal === 'import' ? (
        <Suspense fallback={null}>
          <ContactImportModal type="customer" onClose={() => setModal(null)} onDone={() => load({ silent: true, label: 'Customers after import' })} />
        </Suspense>
      ) : null}
      {canRestoreCustomerGender && modal === 'gender-restoration' ? (
        <Suspense fallback={null}>
          <CustomerGenderRestorationModal
            t={t}
            notify={notify}
            user={user}
            onClose={() => {
              setModal(null)
              void Promise.all([
                load({ silent: true, label: 'Customers after gender restoration' }),
                actionHistory.refreshServerItems(),
              ])
            }}
            onDone={() => Promise.all([
              load({ silent: true, label: 'Customers after gender restoration' }),
              actionHistory.refreshServerItems(),
            ]).then(() => undefined)}
          />
        </Suspense>
      ) : null}
      {modal === 'detail' && selected ? (
        <DetailModal
          item={selected}
          fields={[
            [tr(t, 'name', 'Name'), selected.name],
            [tr(t, 'membership', 'Membership'), selected.membership_number],
            ...(pointsOn ? [
              [tr(t, 'loyalty_points', 'Points'), Number(selected.points_balance || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })],
              [tr(t, 'points_earned', 'Points earned'), Number(selected.points_earned || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })],
              [tr(t, 'points_redeemed', 'Points Redeemed'), Number(selected.points_redeemed || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })],
              [tr(t, 'points_reward', 'Reward points'), Number(selected.points_rewarded || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })],
              [tr(t, 'points_deducted', 'Points deducted'), Number(selected.points_deducted || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })],
            ] as Array<[string, string]> : []),
            [tr(t, 'phone', 'Phone'), selected.phone],
            [tr(t, 'email', 'Email'), selected.email],
            [tr(t, 'gender', 'Gender'), selected.gender ? tr(t, selected.gender, selected.gender) : tr(t, 'unspecified', 'Unspecified')],
            [tr(t, 'contact_options_title', 'Contact options'), buildContactOptionSummary(parseContactOptions(selected.address))],
            [tr(t, 'notes', 'Notes'), selected.notes],
            [tr(t, 'col_added', 'Added'), fmtDateTime24(selected.created_at)],
          ]}
          onEdit={canEditContact ? () => setModal('form') : undefined}
          onDelete={canDeleteContact && !customerRowShowsHistory(selected) ? () => handleDelete(selected) : undefined}
          onClose={() => { setModal(null); setSelected(null) }}
          t={t}
          extraButtons={[
            ...(canViewFinancialHistory ? [{ label: tr(t, 'customer_purchases', 'Purchases'), onClick: () => setModal('purchases') }] : []),
            ...(canReadFieldHistory ? [{ label: tr(t, 'field_history', 'Records'), onClick: () => setModal('records') }] : []),
          ]}
        />
      ) : null}
      {/* The contact's field history: who changed this name, phone, address
          or note, when, and what it was before -- including the pre-image a
          merge keeps. Same float and same change table as the sale's and the
          return's. Its rows are audit rows, read through the audit_log
          permission, whose 'view' tier answers with the CALLER'S OWN entries
          only; a list scoped to one reader presented as this contact's history
          would be a wrong answer, so the button appears only at the tier that
          sees all of it. */}
      {modal === 'records' && selected ? (
        <Suspense fallback={null}>
          <EntityRecordsFloat
            entity="customer"
            entityId={selected.id as number}
            subject={String(selected.name || '')}
            onClose={() => setModal('detail')}
            t={(key) => t(key) || key}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
          />
        </Suspense>
      ) : null}
      {exportOpen && canExportContacts ? (
        <Suspense fallback={null}>
          <ExportStepsDialog
            title={t('export_options_title') || 'Export options'}
            fileBaseName="customers"
            sources={exportSources()}
            columns={CUSTOMER_EXPORT_COLUMNS.map(([key, word, fallback]) => ({ key, label: tr(t, word, fallback) }))}
            rememberKey="contacts-customers"
            canExport={mayExport}
            t={t}
            notify={notify}
            onClose={() => setExportOpen(false)}
          />
        </Suspense>
      ) : null}
      {/* X4: per-customer purchase totals -- the customer leg of the
          per-contact drills (suppliers: D5; couriers: X3). */}
      {canViewFinancialHistory && modal === 'purchases' && selected ? (
        <Suspense fallback={null}>
          <CustomerPurchasesReportModal
            customerId={selected.id as number}
            customerName={String(selected.name || '')}
            t={t}
            onClose={() => setModal('detail')}
            navigate={can('sales', 'view') ? (page, anchor) => { setModal(null); navigateTo(page, anchor) } : undefined}
          />
        </Suspense>
      ) : null}
      <RenameCascadeModal request={renameRequest} busy={false} t={(key, fallback) => tr(t, key, fallback || key)} onChoose={handleRenameChoice} />
      {confirmDialog}
    </div>
  )
}

export { CustomersTab }
