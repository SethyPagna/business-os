import { getActionTier, getMergedPermissions, hasPermission, isAdminControlUser, type PermissionUser } from './permissions'
import { canViewAcquisitionCosts } from './acquisitionCostAccess'

export const INVENTORY_CHECK_FIELDS = ['price', 'barcode', 'category', 'brand', 'stock', 'received', 'sales', 'customers', 'cost'] as const
export type InventoryCheckField = typeof INVENTORY_CHECK_FIELDS[number]
export type InventoryCheckAccess = {
  canView: boolean
  canCheck: boolean
  canViewCustomerDetails: boolean
  fields: Record<InventoryCheckField, boolean>
}

// Counting is its own grant (owner, 21 Oct 2026: Full = main access only). Inventory Full / Review
// no longer implies it: the `inventory_checks` key, its :view / :check overrides and the nine
// inventory_check_show_* fields are read strictly. Migration 0270 wrote every previously implied
// value out, so no existing principal changed.
export function getInventoryCheckAccess(user: PermissionUser): InventoryCheckAccess {
  const permissions = getMergedPermissions(user)
  const admin = isAdminControlUser(user)
  const canView = admin || getActionTier(user, 'inventory_checks', 'view') === 'full'
  const fields = Object.fromEntries(INVENTORY_CHECK_FIELDS.map(field => {
    return [field, canView && (admin || permissions[`inventory_check_show_${field}`] === true)]
  })) as Record<InventoryCheckField, boolean>
  // One switch for cost everywhere: the shared acquisition-cost rule (the retired inventory_check_show_cost field is no longer consulted).
  fields.cost = canView && canViewAcquisitionCosts(user)
  return {
    canView,
    canCheck: admin || canView && getActionTier(user, 'inventory_checks', 'check') === 'full',
    canViewCustomerDetails: fields.customers && getActionTier(user, 'contacts', 'view') !== 'none',
    fields,
  }
}

/** Approving or rejecting a submitted count (ic_fix_stock) is its own extra, admin by default and never implied by counting. It needs the stock field (the figures being approved) on top of the extra; setting stock also needs Adjust at Full, which the stock writer enforces. */
export function canApproveInventoryCounts(user: PermissionUser): boolean {
  const access = getInventoryCheckAccess(user)
  return access.canView && access.fields.stock && hasPermission(user, 'inventory_check_approve')
}

/** Approving a count task that waits (owner, 4 Dec 2026): an administrator or a holder of `inventory_check_approve`, who can see the Inventory page. No stock field is needed: approving changes no stock. */
export function canApproveInventoryCountTasks(user: PermissionUser): boolean {
  return getInventoryCheckAccess(user).canView && hasPermission(user, 'inventory_check_approve')
}

/** The own-count rule (a person does not approve what they counted while another approver exists) holds for everyone but an administrator (owner, 25 Dec 2026). */
export const ownCountBars = (user: PermissionUser): boolean => !isAdminControlUser(user)

/**
 * Issuing count tasks, closing any task and handing back someone else's pickup is its own extra of the count sessions (owner, 18 Nov 2026): off unless granted, admins always pass, and it never implies counting.
 * It needs the count grant too: every writer does, so a role with the extra and no count grant would be offered what the Worker refuses.
 */
export function canIssueInventoryCountTasks(user: PermissionUser): boolean {
  const access = getInventoryCheckAccess(user)
  return access.canView && access.canCheck && hasPermission(user, 'inventory_check_issue')
}

/** Seeing the Tasks, picking one up and counting it is the action `inventory_checks:tasks`: on for everyone who can count, and an administrator can switch it off for a role. It needs the count grant on top. */
export function canWorkInventoryCountTasks(user: PermissionUser): boolean {
  return getInventoryCheckAccess(user).canCheck && getActionTier(user, 'inventory_checks', 'tasks') === 'full'
}

const IDENTITY_FIELDS = ['id', 'name', 'image_path', 'image_url', 'unit', 'parent_id', 'is_group', 'is_grouped_cached', 'checkable', 'matches_filters'] as const
/** The simplified page's per-row check facts (ic_simple). The reader already withholds counts and names the viewer may not see. */
const CHECK_FIELDS = ['check_status', 'check_counted_quantity', 'check_note', 'check_by', 'check_at', 'check_session_id', 'check_branch_id'] as const
/** The groups the simplified page no longer carries: sales stats, customers, price and cost leave the row. */
const SIMPLE_RETIRED: readonly InventoryCheckField[] = ['price', 'sales', 'customers', 'cost']
const PRODUCT_FIELDS: Record<InventoryCheckField, readonly string[]> = {
  price: ['selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr'],
  barcode: ['barcode', 'sku'],
  category: ['category', 'categories'],
  brand: ['brand', 'brands'],
  stock: ['quantity', 'damaged_quantity', 'stock_consistent', 'stock_diagnostics', 'recorded_ordinary_quantity', 'recorded_lot_quantity', 'recorded_damaged_quantity', 'recorded_cache_quantity', 'stock_quantity', 'display_quantity', 'low_stock_threshold', 'out_of_stock_threshold', 'stock_state', 'is_low_stock', 'is_out_of_stock'],
  received: ['received_date', 'received_at', 'latest_received_at', 'earliest_received_at', 'batch_count', 'next_expiry_date'],
  sales: ['qty_sold', 'net_sold_qty'],
  customers: ['customer_count', 'unique_customer_count'],
  cost: ['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr', 'cost_needs_review'],
}
type ProductScalar = string | number | boolean | null

export function projectInventoryCheckProduct(product: Record<string, unknown> | null | undefined, access: InventoryCheckAccess, simple = false): Record<string, ProductScalar> {
  const output: Record<string, ProductScalar> = {}
  if (!access.canView || !product) return output
  const keys: string[] = [...IDENTITY_FIELDS]
  if (simple) keys.push(...CHECK_FIELDS)
  for (const field of INVENTORY_CHECK_FIELDS) if (access.fields[field] && !(simple && SIMPLE_RETIRED.includes(field))) keys.push(...PRODUCT_FIELDS[field])
  if (!simple && access.fields.stock && access.fields.cost) keys.push('stock_value_usd', 'stock_value_khr', 'stock_value_unknown')
  for (const key of keys) {
    if (!Object.hasOwn(product, key)) continue
    const value = product[key]
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) output[key] = value
  }
  return output
}

export class InventoryCheckQueryError extends Error {
  readonly status: 400 | 403
  readonly code: string
  readonly parameter: string
  constructor(status: 400 | 403, code: string, parameter: string) {
    super(code === 'inventory_check_field_hidden' ? 'This Inventory field is hidden.' : 'This Inventory query is not allowed.')
    this.name = 'InventoryCheckQueryError'
    this.status = status
    this.code = code
    this.parameter = parameter
  }
}

// Several choices are for LOOKING only (the list, its overlay and its sales columns). Every writer takes exactly one branch.
export const INVENTORY_CHECK_MAX_BRANCHES = 20
/** The Tasks page (its boards and its counts) names fewer: a board is read as one branch's, at up to four D1 calls each. */
export const INVENTORY_CHECK_MAX_BOARD_BRANCHES = 10

/** The choices of a comma list, each once; none when it names nothing or one of them is "all". */
export function pickedChoices(value: string | undefined): string[] {
  const words = (value ?? '').split(',').map((word) => word.trim()).filter(Boolean)
  return words.some((word) => word.toLowerCase() === 'all') ? [] : [...new Set(words)]
}

/** branchId as one id or several, ascending; none means no restriction. */
export function pickedBranchIds(value: string | undefined, most = INVENTORY_CHECK_MAX_BRANCHES): number[] {
  const invalid = (): never => { throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', 'branchId') }
  const ids = [...new Set(pickedChoices(value).map((word) => /^\d+$/.test(word) && Number.isSafeInteger(Number(word)) && Number(word) > 0 ? Number(word) : invalid()))]
  return ids.length > most ? invalid() : ids.sort((a, b) => a - b)
}

const QUERY_ALIASES: Record<string, string> = {
  q: 'query', search: 'query', branch_id: 'branchId', stock_state: 'stockState', group_state: 'groupState',
  page_size: 'pageSize', sort_by: 'sortBy', sort_direction: 'sortDirection', search_fields: 'searchFields',
  start_date: 'startDate', end_date: 'endDate',
}
const QUERY_KEYS = new Set(['query', 'searchFields', 'branchId', 'category', 'brand', 'barcode', 'stockState', 'groupState', 'initial', 'page', 'pageSize', 'startDate', 'endDate', 'createdFrom', 'createdTo', 'sortBy', 'sortDirection'])
const SORT_FIELDS: Record<string, InventoryCheckField | null> = { name: null, stock: 'stock', qty_sold: 'sales', customer_count: 'customers', received_date: 'received', price: 'price', cost: 'cost' }
// ic_simple: the owner's closed list (1 Nov 2026). Dates, sales sorts, price and cost sorts, and the code-only filters have no screen and are refused (400, never a 403 that hints they exist).
// checkedOn (the day filter of the wired list) is NOT one of them: a caller that cannot honour it (the older products list, the scope of a new session) answers 400 for it, as it always did, never accepts it and ignores it.
const SIMPLE_QUERY_KEYS = new Set(['query', 'branchId', 'category', 'brand', 'stockState', 'checkState', 'page', 'pageSize', 'sortBy', 'sortDirection', 'summary', 'groupBy'])
const SIMPLE_SORT_FIELDS: Record<string, InventoryCheckField | null> = { name: null, stock: 'stock' }
export const CHECK_STATES = ['not_checked', 'in_check', 'ok', 'issue'] as const
export type InventoryCheckState = typeof CHECK_STATES[number]

/** A real calendar date written YYYY-MM-DD (strict: no other spelling, no day the calendar does not have, no year before 1000). */
export function isCalendarDay(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return false
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (year < 1000) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

export function validateInventoryCheckQuery(query: Record<string, unknown>, access: InventoryCheckAccess, simple = false, options: { checkedOn?: boolean } = {}): Record<string, string> {
  if (!access.canView) throw new InventoryCheckQueryError(403, 'inventory_check_view_required', '')
  const result: Record<string, string> = {}
  const invalid = (parameter: string): never => { throw new InventoryCheckQueryError(400, 'inventory_check_invalid_query', parameter) }
  const requireField = (field: InventoryCheckField, parameter: string): void => {
    if (!access.fields[field]) throw new InventoryCheckQueryError(403, 'inventory_check_field_hidden', parameter)
  }
  const keys = simple ? (options.checkedOn ? new Set([...SIMPLE_QUERY_KEYS, 'checkedOn']) : SIMPLE_QUERY_KEYS) : QUERY_KEYS, sorts = simple ? SIMPLE_SORT_FIELDS : SORT_FIELDS
  for (const [rawKey, rawValue] of Object.entries(query)) {
    const key = QUERY_ALIASES[rawKey] || rawKey
    if (!keys.has(key)) invalid(rawKey)
    if (rawValue == null || rawValue === '') continue
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') invalid(rawKey)
    const value = String(rawValue).trim()
    if (!value) continue
    if (value.length > 4096 || Object.hasOwn(result, key) && result[key] !== value) invalid(rawKey)
    result[key] = value
  }
  for (const field of ['brand', 'category'] as const) {
    if (result[field] && result[field].toLowerCase() !== 'all') requireField(field, field)
  }
  if (result.barcode) requireField('barcode', 'barcode')
  if (result.stockState && result.stockState !== 'all') {
    requireField('stock', 'stockState')
    if (!['in_stock', 'low_stock', 'out_of_stock'].includes(result.stockState)) invalid('stockState')
  }
  if (result.sortBy) {
    if (!Object.hasOwn(sorts, result.sortBy)) invalid('sortBy')
    const field = sorts[result.sortBy]
    if (field) requireField(field, 'sortBy')
  }
  // ic_simple grouping: the grouping defines the order, so a sort beside it is refused; a category grouping needs the category field like the category filter does.
  if (result.groupBy) {
    if (!['checked', 'category'].includes(result.groupBy)) invalid('groupBy')
    if (result.sortBy) invalid('sortBy')
    if (result.sortDirection) invalid('sortDirection')
    if (result.groupBy === 'category') requireField('category', 'groupBy')
  }
  if (result.checkState && !(CHECK_STATES as readonly string[]).includes(result.checkState)) invalid('checkState')
  if (result.summary && !['0', '1'].includes(result.summary)) invalid('summary')
  if (result.checkedOn && !isCalendarDay(result.checkedOn)) invalid('checkedOn')
  if (result.sortDirection) {
    result.sortDirection = result.sortDirection.toLowerCase()
    if (!['asc', 'desc'].includes(result.sortDirection)) invalid('sortDirection')
  }
  if (result.searchFields && !['name', 'title'].includes(result.searchFields)) {
    if (result.searchFields === 'barcode') requireField('barcode', 'searchFields')
    invalid('searchFields')
  }
  if (!simple) result.searchFields = 'name'
  return result
}
