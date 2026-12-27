import type { Context, MiddlewareHandler } from 'hono'
import { getMergedPermissions, isAdminControlUser, type PermissionUser } from './permissions'

// Owner ruling, 17 Nov 2026 (reverses the 15 Nov admin-only rule): cost, profit, margin, stock value and removal-loss money
// is admin only BY DEFAULT and follows an editable grant. "View product costs" / "Edit product costs"
// (product_cost_view, product_cost_edit) are role- and user-level switches in the permission editor. Administrator-control
// actors always hold both, even if a stored override is false. Cost and profit share ONE switch: selling price minus
// profit reveals cost. Backups, restore and Drive sync are NOT governed by it (isAdminControlUser at their own gates).
export function canViewAcquisitionCosts(user: PermissionUser): boolean {
  return holdsCostViewGrant(user)
}
export function canEditAcquisitionCosts(user: PermissionUser): boolean {
  return holdsCostEditGrant(user)
}

export function holdsCostViewGrant(user: PermissionUser): boolean {
  return isAdminControlUser(user) || getMergedPermissions(user).product_cost_view === true
}
export function holdsCostEditGrant(user: PermissionUser): boolean {
  return isAdminControlUser(user) || getMergedPermissions(user).product_cost_edit === true
}

/**
 * LIKE patterns for the stored text that projectAcquisitionCosts redacts: a cost, profit, margin, stock value or
 * removal-loss key, a supplier compensation or loss figure, and a supplier-scope row. A superset is the safe
 * direction: it only keeps the audit-log search from matching inside rows the response redacts.
 */
export const ACQUISITION_COST_TEXT_PATTERNS: readonly string[] = [
  '%cost%', '%cogs%', '%profit%', '%margin%', '%purchase%price%', '%stock%value%', '%removal%loss%', '%revenue%after%loss%',
  '%credit%open%', '%compensation%', '%loss%usd%', '%loss%khr%', '%scope%supplier%',
  '%positive_value%', '%positivevalue%', '%total_value%', '%totalvalue%',
]

// These import formats materialize acquisition costs, including normalized
// defaults and saved staging snapshots. Contact-only imports do not.
export function isAcquisitionCostImport(type: unknown): boolean {
  return ['products', 'inventory', 'sales', 'stock_actions'].includes(String(type || '').trim().toLowerCase())
}

// Courier/delivery expenses retain their separate amendment policy.
export function isAcquisitionCostKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  if (/(^|_)(delivery|courier)(_|$)/.test(normalized)) return false
  if (['actual_cost_usd', 'actual_cost_khr', 'actual_cost_count', 'actual_cost_before', 'actual_cost_after'].includes(normalized)) return false
  // positive_value / total_value: a branch's stock total (quantity x cost); divided by one product's quantity it is that cost.
  return /(^|_)(cost|costs|cogs|profit|margin|purchase_price|stock_value|removal_loss|positive_value|total_value)(_|$)/.test(normalized)
    || normalized === 'revenue_after_losses_usd' || normalized === 'credit_open_usd'
    // Supplier loss + compensation reconstructs acquisition cost. These
    // aliases also occur in aggregate/audit envelopes without return_scope.
    || /^(supplier_)?(compensation|loss)_(usd|khr)$/.test(normalized)
}

const CATALOG_COST_FIELDS = new Set(['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr'])
export function hasCatalogCostWrite(body: Record<string, unknown>, user: PermissionUser): boolean {
  return !canEditAcquisitionCosts(user) && Object.keys(body).some(key => CATALOG_COST_FIELDS.has(key))
}

const SERIALIZED_FIELDS = new Set(['details', 'old_value', 'new_value', 'undo_payload', 'redo_payload', 'request_json',
  'response_json', 'receipt_json', 'targets_json', 'pricing_snapshot_json', 'payload_json', 'source_json', 'allocations_json',
  'physical_json', 'snapshot_json', 'steps_json', 'baseline_json', 'repair_json', 'original_json'])

const MAX_SERIALIZED_CHARS = 2_000_000

const MAX_DEPTH = 32

const MAX_DECODED_BYTES = 16 * 1024 * 1024

const FINANCIAL_ROW_FIELDS = new Set(['records', 'rows', 'items', 'events', 'segments', 'invoices', 'changes', 'targets', 'allocations', 'shares', 'lines', 'native_sources'])

const LITERAL_ARRAY_FIELDS = new Set(['names', 'product_names', 'merged_names', 'labels', 'tags', 'categories', 'brands', 'source_ids', 'source_ids_json',
  'image_gallery', 'image_names', 'image_paths', 'current_gallery', 'previous_gallery', 'images_moved_to_keeper', 'gallery',
  'absorbed_barcodes', 'reparented_tables', 'fields', 'choices_applied', 'from', 'backfilled', 'unknown_after_fields',
  'source_group_keys', 'source_group_keys_json', 'case_keys', 'processed_case_keys', 'pending_case_keys', 'merge_operation_ids',
  'undo_pending_operation_ids', 'undo_unavailable_operation_ids', 'operation_ids', 'closes_stock_sessions',
  'configured_methods', 'configured_before', 'configured_after', 'historical_snapshots_preserved', 'phones', 'allowed_actions',
  'editable_columns', 'partial_fields', 'available_years', 'customer', 'supplier', 'units', 'suppliers',
  'keys', 'added', 'entries', 'membership_to_notes', 'changed_columns',
  'conflicts', 'errors', 'kept', 'ignored', 'auto_wired', 'duplicate_header_keys', 'unmatched', 'ambiguous'].map(keyFingerprint))

const CONTACT_NAME_TUPLE_FIELDS = new Set(['products_by_name', 'product_batches_by_name', 'supplier_invoices_by_name', 'customer_receivables_by_name'].map(keyFingerprint))

function isContactNameTuple(value: unknown, depth: number): value is [number, string | null] {
  return depth + 2 <= MAX_DEPTH && Array.isArray(value) && value.length === 2
    && Number.isSafeInteger(value[0]) && value[0] > 0 && (typeof value[1] === 'string' || value[1] === null)
}

function isLiteralArrayField(key: string): boolean {
  return LITERAL_ARRAY_FIELDS.has(keyFingerprint(key))
}

function isFinancialRowContainer(key: string): boolean {
  const normalized = keyFingerprint(key)
  return [...FINANCIAL_ROW_FIELDS].some(field => normalized === keyFingerprint(field) || normalized === keyFingerprint(field) + 'json')
}

type DecodeBudget = { bytes: number }

function decodeFinancialContainer(input: string, depth: number, budget: DecodeBudget): { value: object; depth: number; layers: number } | null {
  let value: unknown = input
  let layers = 0
  while (typeof value === 'string') {
    if (depth > MAX_DEPTH || value.length > MAX_SERIALIZED_CHARS) return null
    const bytes = new TextEncoder().encode(value).byteLength
    if (bytes > budget.bytes) { budget.bytes = 0; return null }
    budget.bytes -= bytes
    try { value = JSON.parse(value) } catch { return null }
    depth++
    layers++
  }
  return value && typeof value === 'object' && depth <= MAX_DEPTH ? { value, depth, layers } : null
}

function encodeFinancialContainer(value: unknown, layers: number): string {
  let encoded = value
  while (layers-- > 0) encoded = JSON.stringify(encoded)
  return encoded as string
}

function keyFingerprint(key: string): string {
  return key.toLowerCase().replace(/[\s_-]/g, '')
}

const SUPPLIER_MONEY_FIELDS = new Set(['line_total_usd', 'total_usd', 'paid_usd', 'outstanding_usd',
  'taxable_amount_usd', 'vat_amount_usd', 'total_amount_usd', 'amount_paid_usd', 'outstanding_balance_usd',
  'total_khr', 'total_refund_usd', 'total_refund_khr', 'applied_price_usd', 'applied_price_khr',
  'supplier_compensation_usd', 'supplier_compensation_khr', 'supplier_loss_usd', 'supplier_loss_khr',
  'refund_usd', 'refund_khr'])

function isSupplierGroupKey(key: string): boolean {
  return keyFingerprint(key) === 'periodsupplierreturns'
}

const SERIALIZED_KEYS = new Set([...SERIALIZED_FIELDS].map(keyFingerprint))
const SUPPLIER_MONEY_KEYS = new Set([...SUPPLIER_MONEY_FIELDS].map(keyFingerprint))

function isSerializedCostEnvelope(key: string): boolean {
  const normalized = key.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return SERIALIZED_KEYS.has(keyFingerprint(key)) || normalized.endsWith('_json') || isSupplierGroupKey(key)
}

function hasSupplierContext(source: Record<string, unknown>): boolean {
  return Object.entries(source).some(([key, value]) => ['scope', 'returnscope'].includes(keyFingerprint(key))
    && typeof value === 'string' && value.trim().toLowerCase() === 'supplier')
}

function isPrivateMoneyField(key: string, supplier: boolean): boolean {
  return isAcquisitionCostKey(key) || (supplier && SUPPLIER_MONEY_KEYS.has(keyFingerprint(key)))
}

function selectedPrivateField(source: Record<string, unknown>, supplier: boolean): [string, unknown] | undefined {
  return Object.entries(source).find(([key, value]) => keyFingerprint(key) === 'field'
    && typeof value === 'string' && isPrivateMoneyField(value, supplier))
}

export function hasAcquisitionCostInput(value: unknown, user: PermissionUser): boolean {
  if (canEditAcquisitionCosts(user)) return false
  const budget = { bytes: MAX_DECODED_BYTES }
  function contains(input: unknown, depth: number, supplier = false, governed = false, literalStrings = false, literalNameTuples = false): boolean {
    if (depth > MAX_DEPTH) return true
    if (Array.isArray(input)) return input.some(item => !(literalStrings && typeof item === 'string')
      && !(literalNameTuples && isContactNameTuple(item, depth)) && contains(item, depth + 1, supplier, governed))
    if (typeof input === 'string' && governed) {
      const decoded = decodeFinancialContainer(input, depth, budget)
      return !decoded || contains(decoded.value, decoded.depth, supplier, true)
    }
    if (!input || typeof input !== 'object') return false
    const source = input as Record<string, unknown>
    supplier = supplier || hasSupplierContext(source)
    if (selectedPrivateField(source, supplier)) return true
    return Object.entries(source).some(([key, child]) => {
      if (isPrivateMoneyField(key, supplier)) return true
      const childSupplier = supplier || isSupplierGroupKey(key)
      const childGoverned = isSerializedCostEnvelope(key)
        || isFinancialRowContainer(key) || (governed && typeof child !== 'string')
      const literalArray = isLiteralArrayField(key)
      const nameTuples = CONTACT_NAME_TUPLE_FIELDS.has(keyFingerprint(key))
      if (typeof child === 'string' && (isSerializedCostEnvelope(key) || childGoverned)) {
        if (!child.trim()) return false
        const decoded = decodeFinancialContainer(child, depth, budget)
        return !decoded || contains(decoded.value, decoded.depth, childSupplier, childGoverned, literalArray, nameTuples)
      }
      return contains(child, depth + 1, childSupplier, childGoverned, literalArray, nameTuples)
    })
  }
  return contains(value, 0)
}

export function projectAcquisitionCosts(value: unknown, user: PermissionUser, supplierMoney = false): unknown {
  if (canViewAcquisitionCosts(user)) return value
  const budget = { bytes: MAX_DECODED_BYTES }
  function project(input: unknown, depth: number, supplier = supplierMoney, governed = false, literalStrings = false, literalNameTuples = false): unknown {
    if (depth > MAX_DEPTH) return null
    if (Array.isArray(input)) return input.map(item => literalStrings && typeof item === 'string' ? item
      : literalNameTuples && isContactNameTuple(item, depth) ? [...item] : project(item, depth + 1, supplier, governed))
    if (typeof input === 'string' && governed) {
      const decoded = decodeFinancialContainer(input, depth, budget)
      return decoded ? encodeFinancialContainer(project(decoded.value, decoded.depth, supplier, true), decoded.layers) : null
    }
    if (!input || typeof input !== 'object') return input
    const source = input as Record<string, unknown>
    supplier = supplier || hasSupplierContext(source)
    const field = selectedPrivateField(source, supplier)
    if (field) return { field: field[1], redacted: true }
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(source)) {
      if (isPrivateMoneyField(key, supplier)) continue
      const childSupplier = supplier || isSupplierGroupKey(key)
      const childGoverned = isSerializedCostEnvelope(key)
        || isFinancialRowContainer(key) || (governed && typeof child !== 'string')
      const literalArray = isLiteralArrayField(key)
      const nameTuples = CONTACT_NAME_TUPLE_FIELDS.has(keyFingerprint(key))
      if (typeof child === 'string' && (isSerializedCostEnvelope(key) || childGoverned)) {
        if (!child.trim()) { result[key] = child; continue }
        const decoded = decodeFinancialContainer(child, depth, budget)
        result[key] = decoded ? encodeFinancialContainer(project(decoded.value, decoded.depth, childSupplier, childGoverned, literalArray, nameTuples), decoded.layers) : null
      } else {
        result[key] = project(child, depth + 1, childSupplier, childGoverned, literalArray, nameTuples)
      }
    }
    return result
  }
  return project(value, 0)
}

// ---- "View supplier" (product_supplier_view) --------------------------------------------------------------------------------------------
// Owner, 26 Dec 2026: a product's supplier is granted like "View product costs": administrators always, a role or person only by an explicit
// true. It lives beside the cost rule because it is the same wall on the same routes. Choosing a supplier while receiving stock stays with
// the stock and supplier-edit permissions.
export function canViewSupplier(user: PermissionUser): boolean {
  return isAdminControlUser(user) || getMergedPermissions(user).product_supplier_view === true
}

export const SUPPLIER_VIEW_REFUSAL = {
  error: 'You do not have permission to view suppliers of products',
  code: 'product_supplier_view_required',
} as const

// supplier, suppliers, supplier_name, batch_supplier_id, supplierIds, supplier_state_count ...; not supplier money such as supplier_loss_usd.
function isSupplierKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return /(^|_)suppliers?(_(id|ids|name|names|key|state|state_count))?(_json)?$/.test(normalized)
}

function hideSupplier(value: unknown, depth: number): unknown {
  // Deeper than any real answer: kept only when it names no supplier at all.
  if (depth > MAX_DEPTH) return /supplier/i.test(JSON.stringify(value) ?? '') ? null : value
  if (Array.isArray(value)) return value.map((entry) => hideSupplier(entry, depth + 1))
  if (!value || typeof value !== 'object') return value
  const source = value as Record<string, unknown>
  // A change entry names its field: { field: 'supplier', old, new }.
  if (typeof source.field === 'string' && isSupplierKey(source.field)) return { field: source.field, redacted: true }
  const result: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(source)) {
    if (isSupplierKey(key)) {
      // A list stays a list, so a page that maps over it shows nothing instead of failing.
      if (Array.isArray(child)) result[key] = []
      continue
    }
    if (typeof child === 'string' && isSerializedCostEnvelope(key) && /^\s*[[{]/.test(child)) {
      try { result[key] = JSON.stringify(hideSupplier(JSON.parse(child), depth + 1)) } catch { result[key] = /supplier/i.test(child) ? null : child }
      continue
    }
    result[key] = hideSupplier(child, depth + 1)
  }
  return result
}

export function projectSupplier<T>(value: T, user: PermissionUser): T {
  return canViewSupplier(user) ? value : hideSupplier(value, 0) as T
}

const SUPPLIER_BODY_KEYS = ['supplier', 'supplier_name', 'supplier_id'] as const
/** A person who cannot see the supplier sends the field back blank: that is "not sent", never "clear it". */
export function dropUnseenBlankSupplier(body: object, user: PermissionUser): void {
  if (canViewSupplier(user)) return
  const fields = body as Record<string, unknown>
  if (SUPPLIER_BODY_KEYS.some((key) => String(fields[key] ?? '').trim() !== '')) return
  for (const key of SUPPLIER_BODY_KEYS) delete fields[key]
}

/** A new variant takes its product's supplier. A person who cannot see it leaves the box empty: the Worker copies it from the product named. */
export async function copyUnseenSupplier(body: object, user: PermissionUser, name: string, readProduct: (id: number) => Promise<{ name?: unknown; supplier?: unknown } | null | undefined>): Promise<void> {
  const fields = body as Record<string, unknown>
  const fromId = Number(fields.supplier_from_product_id)
  delete fields.supplier_from_product_id
  if (canViewSupplier(user) || String(fields.supplier ?? '').trim() || !Number.isSafeInteger(fromId) || fromId <= 0) return
  const source = await readProduct(fromId)
  const key = (value: unknown) => String(value ?? '').trim().toLowerCase()
  if (source && String(source.supplier ?? '').trim() && key(source.name) === key(name)) fields.supplier = source.supplier
}

export function asksBySupplier(query: Record<string, string>): boolean {
  return ['supplier', 'supplierId', 'supplier_id'].some((key) => {
    const value = String(query[key] ?? '').trim().toLowerCase()
    return value !== '' && value !== 'all'
  })
}

// The supplier directory and the return records are contacts and returns data with their own permissions, not a product's supplier.
const SUPPLIER_RECORD_PATHS = /^(\/api)?\/(suppliers|returns)(\/|$)/

/**
 * Installed only on catalog/inventory/history routes. Project the object passed
 * to c.json after cache reads, before serialization. Never buffer/reparse an
 * HTTP Response or change objects used by calculations and server-side undo.
 */
export const acquisitionCostResponses: MiddlewareHandler = async (c, next) => {
  const json: Function = c.json
  const hidesSupplier = !SUPPLIER_RECORD_PATHS.test(c.req.path) && !canViewSupplier(c.get('user'))
  if (hidesSupplier && c.req.method === 'GET' && asksBySupplier(c.req.query())) return c.json(SUPPLIER_VIEW_REFUSAL, 403)
  c.json = ((...args: Parameters<Context['json']>) => {
    args[0] = projectAcquisitionCosts(args[0], c.get('user'), /^\/api\/suppliers(?:\/|$)/.test(c.req.path)) as typeof args[0]
    if (hidesSupplier) args[0] = hideSupplier(args[0], 0) as typeof args[0]
    c.header('Cache-Control', 'private, no-store')
    // Preserve Hono's status/header overloads without re-instantiating its
    // recursive JSON type at this already typed serialization boundary.
    return Reflect.apply(json, c, args)
  }) as Context['json']
  await next()
}
