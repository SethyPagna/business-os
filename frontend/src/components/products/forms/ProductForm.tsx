import Sentences from '../../shared/Sentences.tsx'
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { ComponentType, Dispatch, DragEvent, SetStateAction } from 'react'
import { lazyRetry, preloadLazy } from '../../../utils/lazyImport.ts'
import { warmScanner } from '../scanning/scannerWarmup.ts'
import { registerDirtyWork } from '../../../utils/dirtyWork.ts'
import { useApp as useAppHook } from '../../../AppContext.tsx'
import ScanLine from 'lucide-react/dist/esm/icons/scan-line.js'
import ChevronLeft from 'lucide-react/dist/esm/icons/chevron-left.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import Trash2Icon from 'lucide-react/dist/esm/icons/trash-2.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import LockIcon from 'lucide-react/dist/esm/icons/lock.js'
import Store from 'lucide-react/dist/esm/icons/store.js'
import Loader2 from 'lucide-react/dist/esm/icons/loader-2.js'
import AlertTriangleIcon from 'lucide-react/dist/esm/icons/alert-triangle.js'
import Modal from '../../shared/Modal'
import MinimizeButton from '../../shared/MinimizeButton.tsx'
import ChipRail, { RailChip } from '../../shared/kit/ChipRail.tsx'
import AppSelect, { type AppSelectOption } from '../../shared/AppSelect.tsx'
import { INVALID_INPUT_CLASS, RequiredMark } from '../../shared/fieldMarks.tsx'
import DateEntryInput from '../../shared/DateEntryInput.tsx'
import SuggestionTextInput, { type SuggestionOption } from '../../shared/SuggestionTextInput.tsx'
import { suggestionEmptyState } from '../../../utils/suggestionMatching.ts'
import { MarginCard, DualPriceInput, parseNumericInput, sanitizeNumericInput } from '../shared/primitives'
import { costInputToPayload, costInputPreview, editableCostText, isValidCostInput } from '../helpers/productWriteHelpers.ts'
import { editableMoneyValue, normalizeInternalMoney, normalizePriceValue } from '../../../utils/pricing.ts'
import RenameCascadeModal, { type RenameCascadeChoice, type RenameCascadeRequest } from '../../shared/RenameCascadeModal.tsx'
import ConfirmDialog, { ConfirmDialogLayerContext, type ConfirmReviewItem } from '../../shared/ConfirmDialog.tsx'
import { getRenameImpact } from '../../../api/renameCascadeTransport.ts'
import { classifyCreateMatches, type CreateMatchVerdict, type CreateMatchCandidate } from '../helpers/productCreateMatch.ts'
import { foldNativeDigits } from '../../../utils/searchMatch.ts'
import {
  PRODUCT_MATCH_DEBOUNCE_MS,
  buildProductNameSuggestions,
  shouldSearchProductMatches,
} from '../helpers/productNameSuggestions.ts'
import { lookUpExistingProducts } from '../helpers/existingProductLookup.ts'
import { parseServerTimestampMs } from '../../../utils/formatters.ts'
import { isDraftAuthorityCurrent } from '../../../utils/draftAuthority.ts'
import { useFrozenDraftAuthority } from '../../../utils/useFrozenDraftAuthority.ts'
import DraftAuthorityNotice from '../../shared/DraftAuthorityNotice.ts'
import { readWorkDraft, scheduleWorkDraftWrite, writeWorkDraft, clearWorkDraft, flushPendingWorkDraft, scopedWorkDraftKey, hasUnscopedWorkDraft, clearUnchangedWorkDraft } from '../../../utils/workDrafts.ts'
import { createClientRequestId } from '../../../api/requestIds.ts'
import { searchProducts as searchProductsForMatch, getProductFilters, getProductsByIds } from '../../../api/methods.ts'
import { buildCacheBustedMediaPath, canonicalizePersistedMediaPath } from '../../../utils/mediaUpload.ts'
import { pickFiles } from '../../../utils/filePicker.ts'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../../utils/loaders.ts'
import { ADMIN_MAX_PRODUCT_GALLERY_IMAGES, MAX_PRODUCT_GALLERY_IMAGES } from '../helpers/productGalleryHelpers.ts'
import { effectivePermissions, isAdminControlUser } from '../../../utils/permissions.ts'
import { canViewSupplier } from '../../../utils/supplierAccess.ts'
import { canChangeProductPrices } from '../../../utils/productMergePriceAccess.ts'
import { isProductSupplierLocked } from '../../../utils/productSupplierAccess.ts'
import { canViewAcquisitionCosts, canEditAcquisitionCosts, omitUnauthorizedCatalogCosts } from '../../../utils/acquisitionCostAccess.ts'
import { branchChoiceSettled } from '../../../utils/branchScope.ts'

const useApp = useAppHook as unknown as () => { notify: (message: string, type?: string) => void }

const importBarcodeScannerModal = () => import('../scanning/BarcodeScannerModal')
const BarcodeScannerModal = lazyRetry(importBarcodeScannerModal, 'product-form-barcode-scanner-modal')
// The scanner opens its camera as soon as it mounts (one tap, no Start
// button), so this chunk is warmed from the pointer/hover/focus that precedes
// the click rather than fetched inside the click's gesture window. Same module
// as ScanSearchButton's scanner, so either entry point warms both.
const preloadBarcodeScannerModal = preloadLazy(importBarcodeScannerModal)
const PRODUCT_SUPPLIERS_TIMEOUT_MS = 8000
const PRODUCT_FORM_IMAGE_UPLOAD_TIMEOUT_MS = 30000

type EntityId = string | number
type EditableNumber = string | number | null | undefined
type ProductFormTab = 'basic' | 'pricing' | 'stock' | 'expiry'
type ScannerField = 'barcode'
type Translate = (key: string) => string

// `source` is set by GET /api/categories and /api/units: 'lookup' for a real
// row in the lookup table, 'products' for a name that only exists because
// products carry it (cloudflare/src/lib/lookupSuggestions.ts). Both are
// suggestible; only 'lookup' rows are manageable, and only a 'lookup' unit
// may become a new product's DEFAULT unit -- see initialForm below.
export type LookupSuggestionSource = 'lookup' | 'products'

export interface CategoryOption {
  id: EntityId
  name: string
  source?: LookupSuggestionSource
}

export interface UnitOption {
  id: EntityId
  name: string
  source?: LookupSuggestionSource
}

export interface BranchOption {
  id: EntityId
  name: string
  is_default?: boolean | number | null
}

export interface ProductUser {
  id?: EntityId
  name?: string
  username?: string
  role_code?: string
  permissions?: unknown
  role_permissions?: unknown
}

export interface GroupCandidate {
  id?: EntityId | null
  name?: string | null
}

// Exactly the two columns /api/suppliers?fields=names returns.
interface SupplierOption {
  id: EntityId
  name?: string | null
}

export interface ProductFormState extends GroupCandidate {
  /** Create only: put on the save payload from the draft's request id. */
  client_request_id?: string
  name?: string
  barcode?: string
  category?: string
  brand?: string
  description?: string
  selling_price_usd?: EditableNumber
  selling_price_khr?: EditableNumber
  wholesale_price_usd?: EditableNumber
  wholesale_price_khr?: EditableNumber
  discount_enabled?: number | boolean
  discount_type?: 'percent' | 'fixed' | string
  discount_percent?: EditableNumber
  discount_amount_usd?: EditableNumber
  discount_amount_khr?: EditableNumber
  discount_label?: string
  discount_badge_color?: string
  discount_starts_at?: string | null
  discount_ends_at?: string | null
  cost_price_usd?: EditableNumber
  cost_price_khr?: EditableNumber
  stock_quantity?: EditableNumber
  received_date?: string | null
  low_stock_threshold?: EditableNumber
  out_of_stock_threshold?: EditableNumber
  expiry_date?: string | null
  expiry_alert_days?: EditableNumber
  unit?: string
  supplier?: string
  tag_label?: string
  image_path?: string | null
  image_gallery?: unknown[]
  branch_stock?: Array<{ branch_id?: EntityId | null; quantity?: unknown }>
  branch_id?: EntityId | ''
}

interface ProductSavePayload extends ProductFormState {
  selling_price_usd: number
  selling_price_khr: number
  wholesale_price_usd: number
  wholesale_price_khr: number
  discount_enabled: 0 | 1
  discount_type: 'percent' | 'fixed'
  discount_percent: number
  discount_amount_usd: number
  discount_amount_khr: number
  discount_label: string
  discount_badge_color: string
  discount_starts_at: string | null
  discount_ends_at: string | null
  cost_price_usd?: number | null
  cost_price_khr?: number | null
  stock_quantity: number
  received_date?: string | null
  low_stock_threshold: number
  out_of_stock_threshold: number
  expiry_date: string | null
  expiry_alert_days: number
  image_gallery: string[]
  image_path: string
}

interface ProductImageUploadResult {
  public_path?: unknown
  path?: unknown
  cache_version?: unknown
  asset?: {
    public_path?: unknown
    updated_at?: unknown
    created_at?: unknown
  } | null
  data?: {
    path?: unknown
  } | null
}

interface FilePickerModalProps {
  open: boolean
  mediaType: string
  title: string
  onClose: () => void
  // F3 slice 2: minimize (−) -- the HOST parks the flow as a chip and
  // closes this modal WITHOUT touching the draft (slice 1 persists it).
  // Only offered in create mode; the label is the typed name so the chip
  // reads "Add product — Dior 999", not a bare generic.
  onMinimize?: (label: string) => void
  onSelect: (publicPath: string, asset?: { updated_at?: string }) => void
  layer?: 'default' | 'nested'
}

interface ProductFormProps {
  product?: ProductFormState | null
  categories: CategoryOption[]
  units: UnitOption[]
  branches: BranchOption[]
  brandOptions?: string[]
  groupCandidates?: GroupCandidate[]
  onSave: (payload?: ProductSavePayload, opened?: ProductFormState | null) => unknown | Promise<unknown>
  onClose: () => void
  // Optional -- only supplied by callers that already have a delete flow
  // wired (Products.tsx routes this through its DeleteConfirmModal, same
  // as every other delete entry point on that page). Omitted entirely
  // when this form is used to CREATE a new product (there's nothing yet
  // to delete), and the footer button below only renders when both this
  // prop is present AND `product` is set, so a fresh "Add product" form
  // never shows it.
  onDelete?: () => void
  // When supplied, the modal shows a − minimize control and passes the host
  // the exact actor-scoped draft/entity identity it just flushed. The host
  // owns declarative parking, permission metadata and current-row restore.
  onMinimize?: (label: string, detail?: { draftKey: string; productId: EntityId | null }) => void
  // S4-12: values a CREATE starts pre-filled with, layered over this form's
  // own blank defaults (so the defaults below stay the single source of
  // truth for every field the caller does not seed). Used by the
  // create-products session header, which captures brand/supplier/branch
  // once and hands them to every item entered afterwards. Ignored in edit
  // mode -- an existing product's own row always wins.
  createDefaults?: Partial<ProductFormState>
  // Create forms are not one global draft. Callers name the workflow/session
  // item so a scanner miss, a create-products item, and standalone Add Product
  // cannot restore or clear one another's work. Existing products continue to
  // use their stable entity id regardless of caller.
  draftScope?: string
  /** Session-local warning only; catalog identity stays governed by classifyCreateMatches. */
  sessionDuplicateCheck?: (candidate: { name?: unknown; barcode?: unknown }) => boolean
  // Session shells keep their parent mounted while this form floats above it.
  // The shared Modal's nested layer prevents the newer surface from falling
  // behind the parent; ordinary standalone create/edit callers omit it.
  modalLayer?: 'default' | 'nested'
  // Stock-session item forms expose the receipt date as a child override.
  // Ordinary catalog create/edit callers omit this so receipt-only metadata
  // never leaks into the product API payload.
  showReceivedDate?: boolean
  t: Translate
  usdSymbol: string
  khrSymbol: string
  exchangeRate: number
  user?: ProductUser | null
  initialTab?: ProductFormTab
}

interface PickImageFilesOptions {
  accept?: string
  capture?: string
}

// A photo the person just chose: shown from its local object URL the moment it is picked, while compression and
// upload run, and kept (failed) with its file so Retry can send the same photo again without picking it twice.
interface PendingImage {
  id: string
  file: File
  previewUrl: string
  status: 'uploading' | 'failed'
  error: string
  uploadName: string | undefined
}

type ProductFormDraftPayload = {
  form: Partial<ProductFormState>
  imageList: string[]
  /** Create only: the request id of this draft's save attempt, kept beside the form so that no rebuild of the form drops it. */
  requestId?: string
  /** The row the person's values were typed over, so a restored draft is judged against what they saw. */
  opened?: ProductFormState | null
}

interface NumericInputOptions {
  allowDecimal?: boolean
  allowNegative?: boolean
}

const FilePickerModal = lazyRetry(async () => ({
  default: (await import('../../files/FilePickerModal')).default as ComponentType<FilePickerModalProps>,
}), 'product-form-file-picker-modal')

type ProductImageUploadTransportModule = typeof import('../../../api/productImageUploadTransport.ts')
type SupplierPickerModule = typeof import('../../shared/SupplierPickerField.tsx')

let productImageUploadTransportModulePromise: Promise<ProductImageUploadTransportModule> | null = null
let supplierPickerModulePromise: Promise<SupplierPickerModule> | null = null

function loadSupplierPickerModule(): Promise<SupplierPickerModule> {
  if (!supplierPickerModulePromise) supplierPickerModulePromise = import('../../shared/SupplierPickerField.tsx')
  return supplierPickerModulePromise
}

function loadProductImageUploadTransportModule(): Promise<ProductImageUploadTransportModule> {
  if (!productImageUploadTransportModulePromise) {
    productImageUploadTransportModulePromise = import('../../../api/productImageUploadTransport.ts')
  }
  return productImageUploadTransportModulePromise
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function canManageProductImages(user?: ProductUser | null): boolean {
  return effectivePermissions(user).can('products', 'image')
}

// A starting quantity on a new product is a stock-in. The Worker (routes/products.ts openingStockRefusal ->
// lib/createFold.ts foldStockInPermissionRefusal) refuses it with a 403 unless the caller holds Inventory >
// Adjust / receive at Full -- the same answer the role editor gives the "Opening stock" control -- so the box is
// locked for everyone else instead of letting them type a number the save will refuse.
function canSetOpeningStock(user?: ProductUser | null): boolean {
  return effectivePermissions(user).can('inventory', 'adjust')
}

function normalizeGallery(product?: ProductFormState | null, limit = MAX_PRODUCT_GALLERY_IMAGES): string[] {
  const source = Array.isArray(product?.image_gallery)
    ? product.image_gallery
    : (product?.image_path ? [product.image_path] : [])
  const seen = new Set<string>()
  const list: string[] = []
  for (const entry of source) {
    const value = canonicalizePersistedMediaPath(entry)
    if (!value || seen.has(value)) continue
    seen.add(value)
    list.push(value)
    if (list.length >= limit) break
  }
  return list
}

export function normalizeProductFormDraft(value: unknown): { form: Partial<ProductFormState>; imageList?: string[]; requestId?: string; opened?: ProductFormState } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { form: {} }
  const record = value as Record<string, unknown>
  if (record.form && typeof record.form === 'object' && !Array.isArray(record.form)) {
    return {
      ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
      ...(record.opened && typeof record.opened === 'object' ? { opened: record.opened as ProductFormState } : {}),
      form: record.form as Partial<ProductFormState>,
      imageList: Array.isArray(record.imageList)
        ? normalizeGallery({ image_gallery: record.imageList }, ADMIN_MAX_PRODUCT_GALLERY_IMAGES)
        : undefined,
    }
  }
  const form = record as Partial<ProductFormState>
  return { form, imageList: normalizeGallery(form, ADMIN_MAX_PRODUCT_GALLERY_IMAGES) }
}

// Mirrors cloudflare/src/lib/importImageMatch.ts's buildImageDisplayName --
// same "ProductName" / "ProductName_2" convention, kept as a small local
// copy since that module lives in the Workers backend, not a package
// shared with the frontend. A single image for a product gets the plain
// product name; two or more get a 1-based "_N" suffix so multiple photos
// of the same product don't collide on one name.
//
// Root cause of "image renaming missing _1/_2 suffixes": uploadPickedImages
// used to pass the exact same `productName` for every file in a multi-file
// selection, so a 3-photo album for "Coca Cola" tried to name every file
// "Coca Cola" -- only the backend's opaque timestamp+random storage suffix
// kept them from physically colliding, and none of them got a human-
// readable _1/_2/_3 to tell them apart. Now each upload (including ones
// added later to a product that already has photos) gets its own position
// counted against the gallery's final size.
function buildGalleryImageName(productName: string, position: number, total: number): string {
  const base = String(productName || '').trim() || 'product'
  return total > 1 ? `${base}_${position}` : base
}

function previewUrlFor(file: File): string {
  try {
    return URL.createObjectURL(file)
  } catch {
    return ''
  }
}

function editablePrice(value: unknown, fallback = 0): string {
  if (value === '' || value === null || typeof value === 'undefined') return editableMoneyValue(fallback)
  return editableMoneyValue(value)
}

export function productFormDraftBaseKey(productId: unknown, draftScope = 'standalone-create'): string {
  const id = String(productId ?? '').trim()
  if (id) return `product_${id}`
  const scope = String(draftScope || 'standalone-create').trim() || 'standalone-create'
  return `product_new_${scope}`
}

// Before create flows were isolated, standalone ProductForm drafts used the
// actor-scoped `product_new` base key. Only standalone create can safely claim
// that history: session/stock-in callers must never inspect the ambiguous key.
export function legacyStandaloneProductDraftBaseKey(productId: unknown, draftScope = 'standalone-create'): string | null {
  if (String(productId ?? '').trim()) return null
  const scope = String(draftScope || 'standalone-create').trim() || 'standalone-create'
  return scope === 'standalone-create' ? 'product_new' : null
}

// ProductForm receives reference data and mapped product objects from a busy
// catalog page. Those references may change during background refreshes even
// though the operator is still editing the same entity/session item. React
// state therefore hydrates only when the caller's stable key changes.
export function useStableHydratedState<T>(initialState: T, hydrationKey: string): [T, Dispatch<SetStateAction<T>>] {
  const [state, setState] = useState<T>(initialState)
  const hydratedKeyRef = useRef(hydrationKey)
  useEffect(() => {
    if (hydratedKeyRef.current === hydrationKey) return
    hydratedKeyRef.current = hydrationKey
    setState(initialState)
  }, [hydrationKey, initialState])
  return [state, setState]
}

// Returns save()'s own resolved value instead of swallowing it: onSave's
// caller (Products.tsx's handleSaveWithGallery) already reads its own
// folded_into/merged_into off the API response it awaits internally to
// toast+refresh the survivor, but a future caller that only has access to
// what onSave resolves to (not its own inner request) needs this plumbed
// through rather than discarded, same as every other write path in this
// codebase (see extractHistoryResultId's callers).
export async function clearAfterSuccessfulProductSave(
  save: () => unknown | Promise<unknown>,
  clear: () => void,
  close: () => void,
): Promise<unknown> {
  const result = await Promise.resolve(save())
  clear()
  close()
  return result
}

function editableInitialForm(initialForm: ProductFormState): ProductFormState {
  return {
    ...initialForm,
    selling_price_usd: editablePrice(initialForm.selling_price_usd),
    selling_price_khr: editablePrice(initialForm.selling_price_khr),
    // Wholesale is independent from selling price; never borrow its value.
    wholesale_price_usd: editablePrice(initialForm.wholesale_price_usd),
    wholesale_price_khr: editablePrice(initialForm.wholesale_price_khr),
    discount_enabled: Number(initialForm.discount_enabled || 0),
    discount_type: initialForm.discount_type || 'percent',
    discount_percent: editablePrice(initialForm.discount_percent || 0),
    discount_amount_usd: editablePrice(initialForm.discount_amount_usd || 0),
    discount_amount_khr: editablePrice(initialForm.discount_amount_khr || 0),
    discount_label: initialForm.discount_label || '',
    discount_badge_color: initialForm.discount_badge_color || '#e11d48',
    discount_starts_at: initialForm.discount_starts_at || '',
    discount_ends_at: initialForm.discount_ends_at || '',
    expiry_date: initialForm.expiry_date || '',
    expiry_alert_days: editablePrice(initialForm.expiry_alert_days ?? 30),
    cost_price_usd: editableCostText(initialForm.cost_price_usd),
    cost_price_khr: editableCostText(initialForm.cost_price_khr),
  }
}

export default function ProductForm(props: ProductFormProps) {
  const identity = scopedWorkDraftKey(productFormDraftBaseKey(props.product?.id, props.draftScope))
  return <ProductFormContent key={identity} {...props} />
}

function ProductFormContent({
  product,
  categories,
  units,
  branches,
  // NO `= []` default: an empty array and "this host never supplied a list"
  // have to stay distinguishable. FastStockInModal renders this form with no
  // brandOptions at all, and with a default they looked identical -- the
  // Brand field then claimed "Nothing saved yet" over 205 real brands
  // instead of fetching them. See ensureBrandSuggestions below.
  brandOptions,
  groupCandidates = [],
  onSave,
  onDelete,
  onClose,
  onMinimize,
  createDefaults,
  draftScope,
  sessionDuplicateCheck,
  modalLayer = 'default',
  showReceivedDate = false,
  t,
  usdSymbol,
  khrSymbol,
  exchangeRate,
  user,
  initialTab = 'basic',
}: ProductFormProps) {
  const canViewCosts = canViewAcquisitionCosts(user)
  const canEditCosts = canEditAcquisitionCosts(user)
  // Owner, 5 Oct 2026: the DEFAULT selling and wholesale price is its own action (off for the Employee default, who
  // adjust a price per sale in the POS cart). The Worker refuses a changed price with product_price_edit_required.
  const canEditPrices = canChangeProductPrices(user)
  const [blindCostInputs, setBlindCostInputs] = useState({ usd: '', khr: '' })
  const defaultBranchId = branches.find((branch) => branch.is_default)?.id?.toString()
    || branches[0]?.id?.toString()
    || ''
  const currentProductId = Number(product?.id || 0)
  useEffect(() => { setBlindCostInputs({ usd: '', khr: '' }) }, [currentProductId, canViewCosts])
  // A riel price follows its dollar price at today's rate on every keystroke, until the person types a riel price.
  const rielTyped = useRef({ selling: false, wholesale: false, cost: false })
  useEffect(() => { rielTyped.current = { selling: false, wholesale: false, cost: false } }, [currentProductId])
  const rielFor = (usd: unknown): string => String(usd ?? '').trim() === '' ? '' : String(normalizePriceValue(parseNumericInput(usd) * exchangeRate))
  const rielApart = (usd: unknown, khr: unknown) => {
    const today = parseNumericInput(usd) * exchangeRate
    if (!(today > 0 && parseNumericInput(khr) > 0 && Math.abs(parseNumericInput(khr) - normalizePriceValue(today)) > 100)) return null
    return <p data-riel-apart="" className="mt-1 text-xs text-amber-700 dark:text-amber-300">{tr('price_khr_apart', 'At today\'s rate: {amount}', 'តាមអត្រាថ្ងៃនេះ៖ {amount}').replace('{amount}', `${Math.round(today).toLocaleString('en-US')}${khrSymbol}`)}</p>
  }
  const isCreateMode = !product?.id
  const isEditMode = !isCreateMode
  // Owner, 19 Oct 2026: the supplier of an existing product is its own action (off for the Employee default). A new
  // product's supplier follows Add, as the Worker does.
  const supplierLocked = isProductSupplierLocked(user, isCreateMode)
  // The Worker leaves the supplier of a product out for someone without "View supplier": an empty box would look like "no supplier".
  const supplierHidden = !isCreateMode && !canViewSupplier(user)
  const imageLimit = isAdminControlUser(user) ? ADMIN_MAX_PRODUCT_GALLERY_IMAGES : MAX_PRODUCT_GALLERY_IMAGES
  const draftKey = scopedWorkDraftKey(productFormDraftBaseKey(product?.id, draftScope))
  const openedRef = useRef(product)
  if (openedRef.current?.id !== product?.id) openedRef.current = product
  // The account and server this form was opened under (the form remounts on a new draft key, so this is its own).
  const draftAuthority = useFrozenDraftAuthority(productFormDraftBaseKey(product?.id, draftScope))
  const legacyDraftBaseKey = legacyStandaloneProductDraftBaseKey(product?.id, draftScope)
  const legacyDraftKey = legacyDraftBaseKey ? scopedWorkDraftKey(legacyDraftBaseKey) : null
  const unscopedDraftAvailable = hasUnscopedWorkDraft(productFormDraftBaseKey(product?.id, draftScope)) || Boolean(legacyDraftBaseKey && hasUnscopedWorkDraft(legacyDraftBaseKey))

  const initialForm = useMemo<ProductFormState>(() => {
    if (product?.id) {
      return { ...product, ...(!canViewCosts ? { cost_price_usd: '', cost_price_khr: '', purchase_price_usd: '', purchase_price_khr: '' } : {}) }
    }
    return {
      name: '',
      barcode: '',
      category: '',
      brand: '',
      description: '',
      selling_price_usd: 0,
      selling_price_khr: 0,
      wholesale_price_usd: 0,
      wholesale_price_khr: 0,
      discount_enabled: 0,
      discount_type: 'percent',
      discount_percent: 0,
      discount_amount_usd: 0,
      discount_amount_khr: 0,
      discount_label: '',
      discount_badge_color: '#e11d48',
      discount_starts_at: '',
      discount_ends_at: '',
      cost_price_usd: null,
      cost_price_khr: null,
      stock_quantity: 0,
      ...(showReceivedDate ? { received_date: '' } : {}),
      low_stock_threshold: 10,
      out_of_stock_threshold: 0,
      expiry_date: '',
      expiry_alert_days: 30,
      // The default unit must come from the MANAGED list, not from whatever
      // unit string happens to sort first among the ones products carry: the
      // units read now returns both (see LookupSuggestionSource above), and
      // an unmanaged 'btl' silently becoming every new product's default
      // would be a behaviour change nobody asked for.
      //
      // Checked BOTH ways because a caller may narrow the rows before handing
      // them over: FastStockInModal's normalizeLookupOptions keeps only
      // {id, name} and drops `source`, so the synthetic 'used:' id is the
      // tell that survives there. A row with neither marker (offline mirror,
      // older payloads) counts as managed -- exactly the pre-union behaviour.
      unit: units.find((option) => option.source !== 'products' && !String(option.id).startsWith('used:'))?.name || 'pcs',
      supplier: '',
      tag_label: '',
      image_path: '',
      image_gallery: [],
      branch_id: defaultBranchId,
      // S4-12: seeded LAST so a create-products session's brand/supplier/
      // branch override the blanks above, while every other field keeps the
      // one set of defaults defined here.
      ...(createDefaults || {}),
      // Backward-compatible support for a caller that supplies a no-id seed:
      // it is still CREATE mode and must retain all normal create defaults.
      ...(product || {}),
    }
  }, [product, units, defaultBranchId, createDefaults, showReceivedDate, canViewCosts])

  const hydratedInitialForm = useMemo(() => editableInitialForm(initialForm), [initialForm])
  const [form, setForm] = useStableHydratedState<ProductFormState>(hydratedInitialForm, draftKey)
  // Always retain/display a pre-existing admin gallery. The ordinary-user
  // limit controls additions; it must not truncate positions 4-5 merely
  // because someone edited an unrelated product field.
  const [imageList, setImageList] = useState(() => normalizeGallery(initialForm, ADMIN_MAX_PRODUCT_GALLERY_IMAGES))
  const formRef = useRef(form)
  const imageListRef = useRef(imageList)
  formRef.current = form
  imageListRef.current = imageList
  const [imageRenderVersions, setImageRenderVersions] = useState<Record<string, string>>({})
  const imageHydrationKeyRef = useRef(draftKey)
  const [activeTab, setActiveTab] = useState<ProductFormTab>(initialTab || 'basic')
  const lastTabResetKeyRef = useRef<string>(`${draftKey}:${initialTab || 'basic'}`)
  // One id per new product draft, minted at the first Save and retired only with the draft (saved, or discarded). It is not
  // part of the form state: the form object is rebuilt on every edit, and by the name question in the middle of a save.
  const createRequestIdRef = useRef('')
  const requestIdInDraft = (): { requestId?: string } => (createRequestIdRef.current ? { requestId: createRequestIdRef.current } : {})
  const [supplierList, setSupplierList] = useState<SupplierOption[]>([])
  // Distinguishes "the names read came back and there are none" from "it has
  // not come back yet"; only the first may say "Nothing saved yet".
  const [supplierListLoaded, setSupplierListLoaded] = useState(false)
  const [supplierReferenceVersion, setSupplierReferenceVersion] = useState(0)
  const [filePickerOpen, setFilePickerOpen] = useState(false)
  const [scannerField, setScannerField] = useState<ScannerField | ''>('')
  const [scannerLaunchingField, setScannerLaunchingField] = useState<ScannerField | ''>('')
  const [saving, setSaving] = useState(false)
  // A save was refused for an empty needed field: it turns red until it is filled.
  const [saveRefused, setSaveRefused] = useState(false)
  const [saveAuthorityWarning, setSaveAuthorityWarning] = useState<string | null>(null)
  const currentFormDraftKeyRef = useRef(draftKey)
  currentFormDraftKeyRef.current = draftKey
  const [imageUploading, setImageUploading] = useState(false)
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([])
  const pendingImagesRef = useRef<PendingImage[]>([])
  const nextPendingImageIdRef = useRef(0)
  // Times Save or Minimize was refused for a failed photo (a count, so each refusal refocuses Retry); 0 once none is left.
  const [failedPhotoRefusals, setFailedPhotoRefusals] = useState(0)
  const firstFailedRetryRef = useRef<HTMLButtonElement>(null)
  // Which gallery tile is currently being drag-reordered, if any (Part 242) --
  // see reorderImage/moveImage above.
  const [dragImageIndex, setDragImageIndex] = useState<number | null>(null)
  const supplierRequestRef = useRef(0)
  const restoredLegacyDraftKeyRef = useRef<string | null>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const productFormContentRef = useRef<HTMLDivElement>(null)
  // Locked-name-of-a-grouped-product feature (this session). isGroupedProduct
  // is computed off the SAVED name this form loaded with (initialForm.name),
  // not the live-edited form.name -- the lock question is "does this
  // product currently belong to a name-based group", which is a fact about
  // what's already saved, not about whatever the person is mid-typing.
  // Uses groupCandidates rather than a separate fetch: any OTHER product in that list
  // sharing this product's exact name (case/whitespace-insensitive) means
  // the app's own name-based grouping (see routes/products.ts and
  // productGrouping.ts's resolveGroupKey) already treats this row as part
  // of a group. A brand-new product (no id yet) is never "grouped".
  const isGroupedProduct = useMemo(() => {
    const name = String(initialForm.name || '').trim().toLowerCase()
    if (!name || !currentProductId) return false
    return (Array.isArray(groupCandidates) ? groupCandidates : [])
      .some((candidate) => Number(candidate?.id || 0) !== currentProductId
        && String(candidate?.name || '').trim().toLowerCase() === name)
  }, [groupCandidates, initialForm.name, currentProductId])
  // A group is ONE product to the customer, so it carries ONE set of photos.
  // The owner is the lowest-id row sharing the name -- the same "first row
  // wins" tie-break the identity rule uses everywhere else, so every surface
  // independently agrees on which row that is without needing a stored flag.
  //
  // Non-image-source rows therefore do not get their own uploader: the Choose File /
  // Take Photo / Open Files controls are hidden for them and the group's
  // images are managed from the group title instead (Products.tsx's
  // renderGroupActions "Add image", which opens THIS form for the lead).
  // Without that, three sibling rows could each hold three different photos
  // and the group header would show whichever row happened to be lead --
  // the other six silently invisible.
  //
  // Renaming a row out of the group makes it a standalone product, at
  // which point this recomputes and it regains its own uploader. That falls
  // out of name-based grouping rather than needing its own code path, which
  // is exactly why the name is the group axis.
  const groupImageOwnerId = useMemo(() => {
    if (!isGroupedProduct || !currentProductId) return null
    const name = String(initialForm.name || '').trim().toLowerCase()
    const ids = (Array.isArray(groupCandidates) ? groupCandidates : [])
      .filter((candidate) => String(candidate?.name || '').trim().toLowerCase() === name)
      .map((candidate) => Number(candidate?.id || 0))
      .filter((id) => id > 0)
    ids.push(currentProductId)
    return Math.min(...ids)
  }, [groupCandidates, initialForm.name, currentProductId, isGroupedProduct])
  // Which rows share this product's name, oldest first. This is the GROUP --
  // the thing the Products list draws a header for and pages as one unit.
  const groupMembers = useMemo(() => {
    const name = String(initialForm.name || '').trim().toLowerCase()
    if (!name || !currentProductId) return []
    const others = (Array.isArray(groupCandidates) ? groupCandidates : [])
      .filter((candidate) => String(candidate?.name || '').trim().toLowerCase() === name)
      .map((candidate) => Number(candidate?.id || 0))
      .filter((id) => id > 0 && id !== currentProductId)
    return [...others, currentProductId].sort((a, b) => a - b)
  }, [groupCandidates, initialForm.name, currentProductId])
  const groupPosition = groupMembers.indexOf(currentProductId ?? -1) + 1

  // True when this row belongs to a same-name group but another peer row is
  // the deterministic image source for the virtual group title. There is no
  // stored parent/child relation -- every row remains an ordinary product row.
  const imagesOwnedByGroupLead = groupImageOwnerId != null && groupImageOwnerId !== currentProductId

  // Unlocked only for this open/edit session -- resets on every tab-reset
  // (see the effect below), never persisted, so reopening the form always
  // starts locked again for a still-grouped product.
  const [nameUnlocked, setNameUnlocked] = useState(false)
  const [nameUnlockConfirmOpen, setNameUnlockConfirmOpen] = useState(false)
  const nameLocked = isGroupedProduct && !nameUnlocked
  const canManageImages = canManageProductImages(user)
  const aliveRef = useRef(true)
  const { notify } = useApp()
  // imageUploadInFlightRef is the upload lock. Waiting on the OS picker holds only imagePickerWaitingRef, so a picker
  // that never reports cannot lock Save, Cancel or Close.
  const imageUploadInFlightRef = useRef(false)
  const imagePickerWaitingRef = useRef(false)
  const lateImageFilesRef = useRef<File[][]>([])
  const saveInFlightRef = useRef(false)
  const isKhmer = /[\u1780-\u17FF]/.test(t('cancel') || '')

  const tr = (key: string, fallbackEn: string, fallbackKm = fallbackEn): string => {
    const value = t(key)
    if (value && value !== key) return value
    return isKhmer ? fallbackKm : fallbackEn
  }
  const priceReadOnlyTip = canEditPrices ? undefined : tr('product_price_read_only', 'You do not have permission to change product prices. Adjust the price per sale in the cart instead.', 'អ្នកគ្មានសិទ្ធិប្ដូរតម្លៃផលិតផលទេ។ សូមកែតម្លៃក្នុងការលក់នីមួយៗនៅក្នុងកន្ត្រកជំនួសវិញ។')
  const supplierLockTip = supplierLocked ? tr('product_supplier_read_only', 'You do not have permission to change the supplier.', 'អ្នកគ្មានសិទ្ធិប្ដូរអ្នកផ្គត់ផ្គង់ទេ។') : undefined
  // Units make a received date with a cost. Who may receive stock but not edit costs is told so before filling anything.
  const unitsByCostEditor = isCreateMode && canSetOpeningStock(user) && !canEditCosts
  const openingStockLocked = isCreateMode && (!canSetOpeningStock(user) || !canEditCosts)
  const openingStockLockTip = !openingStockLocked ? undefined : unitsByCostEditor ? tr('stock_units_by_cost_editor', 'Units are added by someone who can edit costs.', 'ចំនួនស្តុកត្រូវបន្ថែមដោយអ្នកដែលអាចកែប្រែថ្លៃដើម។')
    : tr('product_opening_stock_needs_adjust', 'Opening stock needs the Inventory permission Adjust / receive. Ask someone who has it.', 'ស្តុកដើមត្រូវការសិទ្ធិស្តុក កែតម្រូវ / ទទួល។ សូមសុំអ្នកដែលមានសិទ្ធិនេះ។')

  // Category/Unit arrive from GET /api/categories and /api/units, which now
  // return the lookup table UNION the values products actually carry (see
  // cloudflare/src/lib/lookupSuggestions.ts). Before that union, production's
  // empty `categories` table meant this list was empty on a catalog with 42
  // categories in use -- the owner's report.
  const categorySuggestionOptions = useMemo(() => categories.map((category) => String(category.name || '').trim()).filter(Boolean), [categories])
  const unitSuggestionOptions = useMemo(() => units.map((unit) => String(unit.name || '').trim()).filter(Boolean), [units])
  // Brand has no lookup table to union, so the union is the caller's:
  // buildProductBrandOptions merges the brands products carry with the
  // curated settings library, and Products.tsx / CreateProductsSessionModal
  // hand the result down. A host that hands nothing down is NOT a host whose
  // catalog has no brands -- FastStockInModal is owned by another lane and
  // simply never plumbed the prop -- so the field fetches the products-in-use
  // half itself rather than sitting empty. Lazy: the read only happens if the
  // list is actually opened.
  const brandOptionsProvided = Array.isArray(brandOptions)
  const [fallbackBrands, setFallbackBrands] = useState<string[] | null>(null)
  const [brandFallbackLoading, setBrandFallbackLoading] = useState(false)
  const brandFallbackRequestedRef = useRef(false)
  const ensureBrandSuggestions = () => {
    if (brandOptionsProvided || brandFallbackRequestedRef.current) return
    brandFallbackRequestedRef.current = true
    setBrandFallbackLoading(true)
    void getProductFilters({})
      .then((payload) => {
        if (!aliveRef.current) return
        const rows = (payload as { brands?: unknown[] } | null)?.brands
        setFallbackBrands(Array.isArray(rows) ? rows.map((brand) => String(brand || '').trim()).filter(Boolean) : [])
      })
      // A failed read leaves the source UNREPORTED (null), not "empty": the
      // field must not tell the operator their catalog has no brands because
      // one request 403'd or timed out. Free text keeps working either way,
      // and releasing the once-only guard lets the NEXT focus try again --
      // a dropped request must not silence this field for the whole form.
      .catch(() => { brandFallbackRequestedRef.current = false })
      .finally(() => { if (aliveRef.current) setBrandFallbackLoading(false) })
  }
  const brandSuggestionOptions = useMemo(
    () => (brandOptionsProvided ? brandOptions || [] : fallbackBrands || [])
      .map((brand) => String(brand || '').trim())
      .filter(Boolean),
    [brandOptionsProvided, brandOptions, fallbackBrands],
  )
  // Supplier rows are name-only, because the read behind them is: this form
  // asks /api/suppliers?fields=names, which cloudflare/src/routes/contacts.ts
  // answers with SELECT id, name -- deliberately, since that is the ONLY shape
  // of the endpoint reachable without the contacts_suppliers permission, and a
  // product form must work for a stock clerk who does not have it. A company
  // second line therefore has nothing to render from here; it was mapped once
  // and never appeared. The contact id still rides along on the row key, so a
  // pick can be told from typing. Free text stays legal: this form records a
  // supplier NAME on the product, it does not link a contact.
  const supplierSuggestionOptions = useMemo<SuggestionOption[]>(
    () => supplierList
      .map((supplier) => ({
        value: String(supplier.name || '').trim(),
        key: `supplier-${supplier.id}`,
      }))
      .filter((option) => option.value !== ''),
    [supplierList],
  )

  // Whether each field's option SOURCE has reported, which is what decides
  // whether an empty list has anything honest to say (see suggestionEmptyState).
  // A prop-fed list can only prove it by being non-empty: Products.tsx passes
  // [] until loadAuxOptions resolves, and "Nothing saved yet" over 42 real
  // categories is exactly the lie this lane exists to remove.
  const categorySuggestionsSourced = categorySuggestionOptions.length > 0
  const unitSuggestionsSourced = unitSuggestionOptions.length > 0
  const brandSuggestionsSourced = brandOptionsProvided ? brandSuggestionOptions.length > 0 : fallbackBrands !== null
  const supplierSuggestionsSourced = supplierListLoaded
  function emptyHintFor(sourced: boolean, optionCount: number): string | undefined {
    const state = suggestionEmptyState(sourced, optionCount)
    if (state === 'unknown') return undefined
    return state === 'none-yet'
      ? tr('suggestions_none_yet', 'Nothing saved yet — type a new one.', 'មិនទាន់មានទេ — សូមវាយបញ្ចូលថ្មី។')
      : tr('suggestions_no_match', 'No match — type to add a new one.', 'រកមិនឃើញ — សូមវាយបញ្ចូលថ្មី។')
  }

  // One branch to put initial stock in, and it is the one chosen (the form
  // preselects it): nothing to ask. A stale draft naming another branch keeps
  // the picker so it can be re-chosen.
  const initialBranchSettled = branchChoiceSettled(branches.map((branch) => branch.id), form.branch_id || defaultBranchId)
  const initialBranchOptions = useMemo<AppSelectOption[]>(() => {
    const currentBranchId = form.branch_id ? String(form.branch_id) : ''
    const options = branches.map((branch) => ({
      value: branch.id,
      label: branch.is_default ? `${branch.name} (${tr('default_label', 'default', 'លំនាំដើម')})` : branch.name,
    }))
    if (currentBranchId && !options.some((option) => String(option.value) === currentBranchId)) {
      return [{ value: currentBranchId, label: tr('current_branch', 'Current branch', 'សាខាបច្ចុប្បន្ន') }, ...options]
    }
    return options
  }, [branches, form.branch_id])

  useEffect(() => {
    if (imageHydrationKeyRef.current !== draftKey) {
      imageHydrationKeyRef.current = draftKey
      const nextImages = normalizeGallery(initialForm, ADMIN_MAX_PRODUCT_GALLERY_IMAGES)
      imageListRef.current = nextImages
      setImageList(nextImages)
      setImageRenderVersions({})
    }
    const resetKey = `${draftKey}:${initialTab || 'basic'}`
    if (lastTabResetKeyRef.current !== resetKey) {
      lastTabResetKeyRef.current = resetKey
      setActiveTab(initialTab || 'basic')
      setNameUnlocked(false)
      setNameUnlockConfirmOpen(false)
    }
  }, [draftKey, initialForm, initialTab])

  useEffect(() => () => {
    aliveRef.current = false
    invalidateTrackedRequest(supplierRequestRef)
  }, [])

  useEffect(() => () => {
    for (const image of pendingImagesRef.current) if (image.previewUrl) URL.revokeObjectURL(image.previewUrl)
    pendingImagesRef.current = []
  }, [])

  useEffect(() => {
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<{ channel?: string }>).detail
      if (String(detail?.channel || '') === 'suppliers') {
        setSupplierReferenceVersion((version) => version + 1)
      }
    }
    window.addEventListener('sync:update', onSync)
    return () => window.removeEventListener('sync:update', onSync)
  }, [])

  useEffect(() => {
    const requestId = beginTrackedRequest(supplierRequestRef)
    async function loadSuppliers() {
      try {
        // Routed through the shared picker cache (pickerOptionsCache.ts via
        // SupplierPickerField's loadSupplierNames) instead of its own
        // getSuppliers({fields:'names'}) fetch: every OTHER manual add-stock
        // surface already reads suppliers through that one cached entry, and
        // this form used to run an independent network round trip on every
        // open even when a picker on the same page had just loaded the same
        // list seconds earlier.
        const data = await withLoaderTimeout(
          async () => (await loadSupplierPickerModule()).loadSupplierNames(),
          'Product suppliers',
          PRODUCT_SUPPLIERS_TIMEOUT_MS,
        )
        if (!aliveRef.current || !isTrackedRequestCurrent(supplierRequestRef, requestId)) return
        setSupplierList(Array.isArray(data) ? data as SupplierOption[] : [])
        setSupplierListLoaded(true)
      } catch {
        if (!aliveRef.current || !isTrackedRequestCurrent(supplierRequestRef, requestId)) return
      }
    }
    loadSuppliers()
    return () => {
      invalidateTrackedRequest(supplierRequestRef)
    }
  }, [supplierReferenceVersion])

  useEffect(() => {
    if (!isEditMode && !form.branch_id && defaultBranchId) {
      setForm((current) => ({ ...current, branch_id: defaultBranchId }))
    }
  }, [isEditMode, form.branch_id, defaultBranchId, setForm])

  // N2: any field edit marks this open form dirty; the registration below
  // makes page navigation stop and ask instead of silently dropping it.
  const formDirtyRef = useRef(false)
  function setField(key: keyof ProductFormState, value: unknown): void {
    formDirtyRef.current = true
    setForm((current) => ({ ...current, [key]: value }))
  }

  function clearCurrentProductDraft(): void {
    formDirtyRef.current = false
    createRequestIdRef.current = ''
    clearWorkDraft(draftKey)
    // Do not erase an ambiguous deployed-version draft merely because a newer
    // standalone draft exists. It belongs to this form only after fallback
    // restoration actually selected it.
    if (restoredLegacyDraftKeyRef.current) {
      clearWorkDraft(restoredLegacyDraftKeyRef.current)
      restoredLegacyDraftKeyRef.current = null
    }
  }

  // Part 388 "Canva-level" persistence: the in-progress form autosaves to
  // localStorage (debounced) and comes back after a crash, reload, or
  // accidental close. The draft is cleared on a successful save and on an
  // explicit Discard & Leave; a draft older than the product's own
  // updated_at is dropped rather than resurrecting stale edits over newer
  // server data.
  // D6 rename gate: a promise the save flow awaits while the shared
  // before->after dialog asks what happens to attached rows.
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

  // Part 563: the final "confirm / double-check" gate the save flow awaits
  // before writing, using the shared ConfirmDialog. Same promise-based pattern
  // as askRenameChoice above -- saveForm opens it and blocks on the choice.
  // Sep 16 2026 owner ruling: saving a rename/re-barcode into an existing
  // twin now folds straight into that row server-side (200 + merged_into,
  // never a 409) instead of asking the operator to review it separately --
  // see saveForm's catch block below, and Products.tsx's toast+refresh on
  // the folded result.
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false)
  const saveConfirmResolveRef = useRef<((ok: boolean) => void) | null>(null)
  const askSaveConfirm = () => new Promise<boolean>((resolve) => {
    saveConfirmResolveRef.current = resolve
    setSaveConfirmOpen(true)
  })
  const resolveSaveConfirm = (ok: boolean) => {
    setSaveConfirmOpen(false)
    const resolve = saveConfirmResolveRef.current
    saveConfirmResolveRef.current = null
    resolve?.(ok)
  }
  // Compact review rows for the save confirm dialog.
  const saveReviewItems = (): ConfirmReviewItem[] => {
    const items: ConfirmReviewItem[] = [
      { label: tr('label_selling_price', 'Selling price'), value: `${usdSymbol}${normalizePriceValue(Number(form.selling_price_usd || 0)).toFixed(2)}` },
      ...(canViewCosts ? [{ label: tr('label_cost', 'Cost'), value: costInputPreview(form.cost_price_usd) === null ? tr('cost_unknown', 'Unknown cost') : `${usdSymbol}${Number(costInputPreview(form.cost_price_usd)).toFixed(2)}` }] : []),
    ]
    const barcode = String(form.barcode || '').trim()
    if (barcode) items.push({ label: tr('barcode', 'Barcode'), value: barcode })
    return items
  }

  // F1 (Part 408): CREATE mode live-searches the catalog while the name/
  // barcode is typed and speaks the identity rule BEFORE create -- the
  // structured verdict modal offers go-back / group-by-name / separate-name
  // choices where they actually differ. Same-name rows always wrap together
  // under the virtual group title; there is no stored parent/child link.
  const [createMatches, setCreateMatches] = useState<CreateMatchCandidate[]>([])
  const [createMatchLookupState, setCreateMatchLookupState] = useState<'idle' | 'loading' | 'resolved' | 'failed'>('idle')
  const [createVerdictOpen, setCreateVerdictOpen] = useState(false)
  const createVerdictResolveRef = useRef<((choice: 'back' | 'group' | 'new') => void) | null>(null)
  const createMatchSeqRef = useRef(0)
  const createMatchAckRef = useRef('')
  const createVerdict: CreateMatchVerdict = useMemo(
    () => classifyCreateMatches({
      name: form.name,
      barcode: form.barcode,
      // cost is deliberately NOT passed: it is not part of product identity
      selling_price_usd: parseNumericInput(form.selling_price_usd),
    }, createMatches),
    [form.name, form.barcode, form.selling_price_usd, createMatches],
  )
  const createSessionDuplicate = isCreateMode && Boolean(sessionDuplicateCheck?.({ name: form.name, barcode: form.barcode }))
  useEffect(() => {
    if (!isCreateMode) return
    const seq = ++createMatchSeqRef.current
    const name = String(form.name || '').trim()
    // The lookup asks for the barcode the server will store (Khmer digits folded), like the verdict that reads its answer.
    const barcode = foldNativeDigits(form.barcode).trim()
    // The min-length and debounce live in helpers/productNameSuggestions.ts
    // because the Name field's suggestion list is fed by THIS lookup: one
    // gate, so the dropdown and the identity hint can never disagree about
    // when the catalog has been asked.
    if (!shouldSearchProductMatches(name, barcode)) { setCreateMatches([]); setCreateMatchLookupState('idle'); return }
    setCreateMatches([])
    setCreateMatchLookupState('loading')
    const timer = window.setTimeout(async () => {
      try {
        const matches = await lookUpExistingProducts(name, barcode, { searchProducts: searchProductsForMatch, getProductsByIds })
        if (seq !== createMatchSeqRef.current) return
        setCreateMatches(matches)
        setCreateMatchLookupState('resolved')
      } catch {
        if (seq === createMatchSeqRef.current) setCreateMatchLookupState('failed')
      }
    }, PRODUCT_MATCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCreateMode, form.name, form.barcode])
  // S4-21: ONE key, used both to register this form's dirtiness and to tell
  // the modal chrome which registry entry its ✕ must consult. Two literals
  // would drift and the ✕ would silently stop guarding.
  const dirtyWorkKey = `product-form-${draftKey}`

  const askCreateVerdict = () => new Promise<'back' | 'group' | 'new'>((resolve) => {
    createVerdictResolveRef.current = resolve
    setCreateVerdictOpen(true)
  })
  const resolveCreateVerdict = (choice: 'back' | 'group' | 'new') => {
    setCreateVerdictOpen(false)
    const resolve = createVerdictResolveRef.current
    createVerdictResolveRef.current = null
    resolve?.(choice)
  }

  useEffect(() => {
    formDirtyRef.current = false
    restoredLegacyDraftKeyRef.current = null
    // F3 slice 1: same restore, through the ONE shared store (which also
    // reads Part 388's original { form } field for existing drafts).
    {
      // D1's UTC stamp has no offset: parseServerTimestampMs, never a bare Date.parse (read in the device zone).
      const serverEditedAt = (product as Record<string, unknown> | null)?.updated_at ? parseServerTimestampMs(String((product as Record<string, unknown>).updated_at)) : 0
      const draft = readWorkDraft<Partial<ProductFormState> | ProductFormDraftPayload>(draftKey, { notOlderThanMs: serverEditedAt || 0 })
      const legacyDraft = !draft && legacyDraftKey
        ? readWorkDraft<Partial<ProductFormState> | ProductFormDraftPayload>(legacyDraftKey, { notOlderThanMs: serverEditedAt || 0 })
        : null
      const restoredDraft = draft || legacyDraft
      createRequestIdRef.current = ''
      if (restoredDraft?.data) {
        const restored = normalizeProductFormDraft(restoredDraft.data)
        createRequestIdRef.current = restored.requestId || ''
        if (restored.opened) openedRef.current = restored.opened
        // A restored riel price that is not the plain conversion was typed by hand.
        const byHand = (usd: unknown, khr: unknown) => parseNumericInput(khr) > 0 && String(normalizePriceValue(parseNumericInput(usd) * exchangeRate)) !== String(parseNumericInput(khr))
        rielTyped.current = {
          selling: byHand(restored.form.selling_price_usd, restored.form.selling_price_khr),
          wholesale: byHand(restored.form.wholesale_price_usd, restored.form.wholesale_price_khr),
          cost: byHand(restored.form.cost_price_usd, restored.form.cost_price_khr),
        }
        setForm((current) => ({ ...current, ...restored.form, ...(!canViewCosts ? { cost_price_usd: '', cost_price_khr: '', purchase_price_usd: '', purchase_price_khr: '' } : {}) }))
        if (canManageImages && restored.imageList) {
          imageListRef.current = restored.imageList
          setImageList(restored.imageList)
        }
        formDirtyRef.current = true
        restoredLegacyDraftKeyRef.current = legacyDraft?.data ? legacyDraftKey : null
        // (no notify prop here -- the restored values themselves are the signal)
      }
    }
    const productLabel = String(product?.name || form.name || '').trim()
    return registerDirtyWork({
      key: dirtyWorkKey,
      pageId: 'products',
      label: `${t('product_form') || 'Product form'}${productLabel ? ` — ${productLabel}` : ''}`,
      isDirty: () => formDirtyRef.current || pendingImagesRef.current.length > 0,
      // No save hook on purpose: this form's save runs required-field and
      // identity validation -- auto-submitting from a navigation prompt
      // would surface those errors in a page the user is trying to leave.
      // The guard offers Discard & Leave / Stay for this entry.
      discard: clearCurrentProductDraft,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey])

  useEffect(() => () => {
    // Runs only when this form unmounts or switches entity/session key. It is
    // declared before the debounced writer so React flushes the pending value
    // before that writer's ordinary cleanup can cancel it.
    flushPendingWorkDraft(draftKey)
  }, [draftKey])

  useEffect(() => {
    if (!formDirtyRef.current) return
    return scheduleWorkDraftWrite<ProductFormDraftPayload>(draftKey, {
      form,
      imageList: normalizeGallery({ image_gallery: imageList }, ADMIN_MAX_PRODUCT_GALLERY_IMAGES),
      opened: openedRef.current,
      ...requestIdInDraft(),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, imageList, draftKey])

  function updateImageList(
    change: (current: string[]) => string[],
    options: { persistImmediately?: boolean } = {},
  ): string[] {
    const current = imageListRef.current
    const next = normalizeGallery({ image_gallery: change(current) }, ADMIN_MAX_PRODUCT_GALLERY_IMAGES)
    if (next.length === current.length && next.every((path, index) => path === current[index])) return current
    imageListRef.current = next
    formDirtyRef.current = true
    setImageList(next)
    if (options.persistImmediately) {
      scheduleWorkDraftWrite<ProductFormDraftPayload>(draftKey, { form: formRef.current, imageList: next, opened: openedRef.current, ...requestIdInDraft() })
      flushPendingWorkDraft(draftKey)
    }
    return next
  }

  function setNumericField(key: keyof ProductFormState, value: unknown, options?: NumericInputOptions): void {
    setField(key, sanitizeNumericInput(value, options))
  }

  async function addImages(): Promise<void> {
    if (!canManageImages || saving || imageUploading) return
    await uploadPickedImages({})
  }

  async function addPhoto(): Promise<void> {
    if (!canManageImages || saving || imageUploading) return
    await uploadPickedImages({ capture: 'environment' })
  }

  async function withImageLock(task: () => Promise<void>): Promise<void> {
    imageUploadInFlightRef.current = true
    setImageUploading(true)
    try {
      await task()
    } finally {
      imageUploadInFlightRef.current = false
      if (aliveRef.current) setImageUploading(false)
      const queued = lateImageFilesRef.current.shift()
      if (queued && aliveRef.current) void withImageLock(() => uploadImageFiles(queued))
    }
  }

  // Picked or late photos upload now or queue behind a running upload. After a save started (or the form closed) the
  // gallery is already taken, so the photo cannot be linked: say so rather than drop it.
  function receiveImageFiles(files: File[]): void {
    if (!aliveRef.current || saveInFlightRef.current) {
      if (files.length) notify(tr('image_arrived_too_late', 'A photo arrived too late to be added — open the product to add it', 'រូបភាពមួយមកដល់យឺតពេល មិនអាចបន្ថែមបានទេ — សូមបើកផលិតផលដើម្បីបន្ថែមវា'), 'warning')
      return
    }
    if (imageUploadInFlightRef.current) lateImageFilesRef.current.push(files)
    else void withImageLock(() => uploadImageFiles(files))
  }

  function commitPendingImages(next: PendingImage[]): void {
    pendingImagesRef.current = next
    if (aliveRef.current) setPendingImages(next)
  }

  function patchPendingImage(id: string, patch: Partial<PendingImage>): void {
    commitPendingImages(pendingImagesRef.current.map((image) => (image.id === id ? { ...image, ...patch } : image)))
  }

  function dropPendingImage(id: string): void {
    const image = pendingImagesRef.current.find((entry) => entry.id === id)
    if (image?.previewUrl) URL.revokeObjectURL(image.previewUrl)
    commitPendingImages(pendingImagesRef.current.filter((entry) => entry.id !== id))
  }

  // A failed photo is not part of the product, so Save and Minimize would drop it silently: refuse, go to Basic Info, focus Retry.
  function refuseWhileAPhotoFailed(): boolean {
    if (!pendingImagesRef.current.some((image) => image.status === 'failed')) return false
    setActiveTab('basic')
    setFailedPhotoRefusals((count) => count + 1)
    return true
  }

  async function uploadPickedImages(options: PickImageFilesOptions = {}): Promise<void> {
    if (!canManageImages || imageUploading || imageUploadInFlightRef.current || imagePickerWaitingRef.current) return
    const remaining = Math.max(0, imageLimit - imageListRef.current.length - pendingImagesRef.current.length)
    if (!remaining) return
    imagePickerWaitingRef.current = true
    let picked: File[] = []
    try {
      picked = await pickFiles({ ...options, maxCount: remaining, onLateChange: receiveImageFiles })
    } finally {
      imagePickerWaitingRef.current = false
    }
    if (picked.length) receiveImageFiles(picked)
  }

  async function retryPendingImage(id: string): Promise<void> {
    if (!canManageImages || saving || imageUploading || imageUploadInFlightRef.current) return
    await withImageLock(() => uploadPendingImage(id))
  }

  async function uploadImageFiles(picked: File[]): Promise<void> {
    const files = picked.slice(0, Math.max(0, imageLimit - imageListRef.current.length - pendingImagesRef.current.length))
    if (!files.length) return
    const productNameForNaming = String(formRef.current.name || '').trim()
    // Position/total are computed against the gallery's final size (existing
    // images already on the product + every file in this batch), not just
    // this batch alone -- see buildGalleryImageName above.
    const existingCount = imageListRef.current.length + pendingImagesRef.current.length
    const totalAfterBatch = Math.min(imageLimit, existingCount + files.length)
    const batch: PendingImage[] = files.map((file, index) => ({
      id: `pending-image-${++nextPendingImageIdRef.current}`,
      file,
      previewUrl: previewUrlFor(file),
      status: 'uploading',
      error: '',
      uploadName: productNameForNaming ? buildGalleryImageName(productNameForNaming, existingCount + index + 1, totalAfterBatch) : undefined,
    }))
    commitPendingImages([...pendingImagesRef.current, ...batch])
    for (const image of batch) await uploadPendingImage(image.id)
  }

  async function uploadPendingImage(id: string): Promise<void> {
    const pending = pendingImagesRef.current.find((entry) => entry.id === id)
    if (!pending) return
    const { file } = pending
    patchPendingImage(id, { status: 'uploading', error: '' })
    try {
      const uploaded = await withLoaderTimeout(
        async () => (await loadProductImageUploadTransportModule()).uploadProductImage({
          productId: currentProductId || undefined,
          file,
          fileName: file.name || 'product.jpg',
          productName: pending.uploadName,
        }) as Promise<ProductImageUploadResult | undefined>,
        'Upload product form image',
        PRODUCT_FORM_IMAGE_UPLOAD_TIMEOUT_MS,
      )
      const rawPath = uploaded?.public_path || uploaded?.path || uploaded?.asset?.public_path || uploaded?.data?.path || ''
      const publicPath = canonicalizePersistedMediaPath(rawPath)
      if (!publicPath) throw new Error(tr('image_upload_missing_path', 'Image upload completed without a stored file path.', 'ការបង្ហោះរូបភាពបានបញ្ចប់ ប៉ុន្តែមិនមានទីតាំងឯកសារដែលបានរក្សាទុកទេ។'))
      const renderVersion = String(uploaded?.cache_version || uploaded?.asset?.updated_at || uploaded?.asset?.created_at || '').trim()
      if (aliveRef.current && renderVersion) setImageRenderVersions((current) => ({ ...current, [publicPath]: renderVersion }))
      // Persist every successful file before starting the next one. A later
      // failure can report honestly without orphaning earlier uploads from
      // the restorable product draft.
      updateImageList(
        (current) => current.includes(publicPath) || current.length >= imageLimit ? current : [...current, publicPath],
        { persistImmediately: true },
      )
      dropPendingImage(id)
    } catch (error) {
      if (aliveRef.current) patchPendingImage(id, { status: 'failed', error: getErrorMessage(error, tr('image_upload_failed', 'Image upload failed', 'ការបង្ហោះរូបភាពបានបរាជ័យ')) })
    }
  }

  function removeImage(index: number): void {
    if (!canManageImages) return
    updateImageList((current) => current.filter((_, idx) => idx !== index))
  }

  // Drag-to-reorder for the gallery grid (Part 242), mirrored off the same
  // HTML5 drag pattern FieldOrderManager.tsx already uses for receipt
  // section ordering: dragImageIndex tracks the tile being dragged,
  // onDragOver live-reorders as the pointer crosses tile boundaries, and
  // moveImage below gives touch/keyboard users (HTML5 drag doesn't fire on
  // most mobile touchscreens) an equivalent left/right-arrow way to do the
  // same reorder without a mouse.
  function reorderImage(fromIndex: number, toIndex: number): void {
    if (!canManageImages) return
    updateImageList((current) => {
      if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= current.length || toIndex < 0 || toIndex >= current.length) return current
      const next = [...current]
      const [moved] = next.splice(fromIndex, 1)
      next.splice(toIndex, 0, moved)
      return next
    })
  }

  function moveImage(index: number, direction: -1 | 1): void {
    reorderImage(index, index + direction)
  }

  function setPrimaryImage(index: number): void {
    if (!canManageImages) return
    updateImageList((current) => {
      if (index < 0 || index >= current.length) return current
      const next = [...current]
      const [primary] = next.splice(index, 1)
      next.unshift(primary)
      return next
    })
  }

  async function saveForm(): Promise<void> {
    // imageUploading guard mirrors the Save button's own disabled state --
    // belt-and-suspenders in case saveForm is ever invoked another way
    // (e.g. a future keyboard-submit path) that doesn't go through the
    // disabled button. See the button's own comment for the bug this
    // closes: saving mid-upload used the stale pre-upload imageList.
    if (saving || saveInFlightRef.current || imageUploading || imageUploadInFlightRef.current) return
    // Fenced by the frozen draft authority (the write identity: server, origin, user id, organization), as the other
    // draft forms and the Stock Session are -- not the read scope, which also moves on same-user churn.
    const isSaveAuthorityCurrent = () => aliveRef.current && currentFormDraftKeyRef.current === draftKey && draftKey === scopedWorkDraftKey(productFormDraftBaseKey(product?.id, draftScope)) && isDraftAuthorityCurrent(draftAuthority.authority)
    const canContinueSave = () => {
      if (isSaveAuthorityCurrent()) return true
      if (aliveRef.current && currentFormDraftKeyRef.current === draftKey) {
        saveInFlightRef.current = false
        setSaveAuthorityWarning(draftKey)
      }
      return false
    }
    if (!canContinueSave()) return
    if (refuseWhileAPhotoFailed()) return
    if (!String(form.name || '').trim()) {
      notify(tr('name_required_alert', 'Name is required', 'ត្រូវការឈ្មោះ'), 'error')
      setSaveRefused(true)
      nameInputRef.current?.focus()
      return
    }
    // P7-b: a barcode reading as scientific notation is an Excel export
    // artifact, never a real code -- refuse it at this door with the same
    // rule the import planner applies (productImportPlanner
    // barcode_scientific_notation), so the catalog can't take one in
    // through manual create/edit either. The server enforces it too.
    if (/^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i.test(String(form.barcode || '').trim())) {
      notify(tr(
        'barcode_scientific_notation_alert',
        'This barcode looks like scientific notation (an Excel export artifact). Edit it or clear it — it cannot be saved as-is.',
        'បាកូដនេះមើលទៅដូចជាទម្រង់វិទ្យាសាស្ត្រ (កំហុសពីការនាំចេញ Excel)។ កែ ឬលុបវាចេញ — មិនអាចរក្សាទុកបែបនេះបានទេ។',
      ), 'error')
      return
    }
    if (createSessionDuplicate) {
      notify(tr('create_products_session_duplicate', 'Duplicate: You added this item already.', 'ស្ទួន៖ អ្នកបានបន្ថែមទំនិញនេះរួចហើយ។'), 'error')
      return
    }
    // F1: the page-by-page confirm -- a matching name/barcode stops the
    // create ONCE per exact typed identity and asks. 'group' adopts the
    // matched same-name group's canonical spelling; grouping then happens
    // automatically from the name only. No parent/group IDs are written.
    // 'new' keeps a different typed name where that is actually possible;
    // 'back' returns to editing.
    //
    // The draft's request id exists before this question, so nothing the answer changes can leave a second Save without it.
    if (isCreateMode && !createRequestIdRef.current) createRequestIdRef.current = createClientRequestId('product')
    //
    // Sep 16 2026 owner ruling: an EXACT twin (same name + identity barcode,
    // leading zeros folded) is never a dead-end prompt -- the server folds
    // the create straight into the existing row (POST /products now returns
    // 200 with `folded_into`, never 409). So this dialog no longer blocks
    // that case at all; it still asks for the cases that genuinely differ
    // (same name/different barcode, same barcode/different name).
    if (isCreateMode && createVerdict.kind && createVerdict.kind !== 'exact_twin') {
      const ackKey = `${String(form.name || '').trim().toLowerCase()}|${String(form.barcode || '').trim()}`
      if (createMatchAckRef.current !== ackKey) {
        // The verdict dialog is part of the save: a photo arriving while it is open cannot join the product (receiveImageFiles).
        saveInFlightRef.current = true
        const choice = await askCreateVerdict()
        saveInFlightRef.current = false
        if (!canContinueSave()) return
        if (choice === 'back') return
        if (choice === 'group' && createVerdict.canonicalName) {
          setField('name', createVerdict.canonicalName)
          form.name = createVerdict.canonicalName
        }
        createMatchAckRef.current = ackKey
      }
    }
    if (isCreateMode && branches.length > 0 && !form.branch_id) {
      notify(tr('branch_required_alert', 'Please choose a branch for this product.', 'សូមជ្រើសរើសសាខាសម្រាប់ផលិតផលនេះ។'), 'error')
      setSaveRefused(true)
      document.getElementById('product-initial-branch')?.focus()
      return
    }
    if (canEditCosts && [canViewCosts ? form.cost_price_usd : blindCostInputs.usd, canViewCosts ? form.cost_price_khr : blindCostInputs.khr].some(value => !isValidCostInput(value))) {
      notify(tr('cost_input_invalid', 'Enter a valid cost from 0 to 100,000,000,000, or leave it blank for unknown.'), 'error')
      return
    }
    saveInFlightRef.current = true
    // Manual create/edit never owns SKU or any stored parent/group flags.
    // Strip legacy fields that may still be present on an older product
    // object before building the payload. Same-name grouping is virtual and
    // automatic in the list layer; every saved row is an ordinary product.
    const {
      sku: _ignoredSku,
      parent_id: _ignoredParentId,
      is_group: _ignoredIsGroup,
      ...manualForm
    } = form as ProductFormState & { sku?: unknown; parent_id?: unknown; is_group?: unknown }
    void _ignoredSku
    void _ignoredParentId
    void _ignoredIsGroup
    const savableImageList = canManageImages
      ? imageListRef.current
      : normalizeGallery(initialForm, ADMIN_MAX_PRODUCT_GALLERY_IMAGES)
    // A box left empty over a price that was never set stays unset: 0 over nothing would read as a change.
    const wholesalePrice = (key: 'wholesale_price_usd' | 'wholesale_price_khr') => {
      const typed = normalizePriceValue(parseNumericInput(form[key]))
      const before = openedRef.current?.[key]
      return typed === 0 && openedRef.current?.id && (before === null || before === '') ? before as unknown as number : typed
    }
    // The server's rule (lib/productWrites.ts): a new riel price needs a dollar price; one already stored that way stays editable.
    const rielAlone = (['selling', 'wholesale'] as const).some((kind) => {
      const [usd, khr] = [`${kind}_price_usd`, `${kind}_price_khr`].map((key) => normalizePriceValue(parseNumericInput(form[key as 'selling_price_usd'])))
      const [usdBefore, khrBefore] = [`${kind}_price_usd`, `${kind}_price_khr`].map((key) => Number(openedRef.current?.[key as 'selling_price_usd']) || 0)
      return khr > 0 && usd <= 0 && (usd !== usdBefore || khr !== khrBefore)
    })
    if (rielAlone) {
      notify(tr('price_needs_usd', 'Enter a dollar price too. A riel price alone sells for $0.'), 'error')
      return
    }
    const payload: ProductSavePayload = omitUnauthorizedCatalogCosts<ProductSavePayload>({
      ...manualForm,
      selling_price_usd: normalizePriceValue(parseNumericInput(form.selling_price_usd)),
      selling_price_khr: normalizePriceValue(parseNumericInput(form.selling_price_khr)),
      // No `?? selling` fallback -- see the load above. Whatever is in the
      // wholesale field (0 if the user left it blank) is what gets saved, so
      // an untouched wholesale price is never clobbered with the selling one.
      wholesale_price_usd: wholesalePrice('wholesale_price_usd'),
      wholesale_price_khr: wholesalePrice('wholesale_price_khr'),
      discount_enabled: form.discount_enabled ? 1 : 0,
      discount_type: form.discount_type === 'fixed' ? 'fixed' : 'percent',
      discount_percent: parseNumericInput(form.discount_percent),
      discount_amount_usd: normalizeInternalMoney(parseNumericInput(form.discount_amount_usd)),
      discount_amount_khr: normalizeInternalMoney(parseNumericInput(form.discount_amount_khr)),
      discount_label: String(form.discount_label || '').trim(),
      discount_badge_color: /^#[0-9a-f]{6}$/i.test(String(form.discount_badge_color || '')) ? String(form.discount_badge_color) : '#e11d48',
      discount_starts_at: form.discount_starts_at || null,
      discount_ends_at: form.discount_ends_at || null,
      cost_price_usd: costInputToPayload(canViewCosts ? form.cost_price_usd : blindCostInputs.usd),
      cost_price_khr: costInputToPayload(canViewCosts ? form.cost_price_khr : blindCostInputs.khr),
      stock_quantity: openingStockLocked ? 0 : parseNumericInput(form.stock_quantity),
      ...(showReceivedDate ? { received_date: form.received_date || null } : {}),
      low_stock_threshold: parseNumericInput(form.low_stock_threshold, 10),
      out_of_stock_threshold: parseNumericInput(form.out_of_stock_threshold),
      expiry_date: form.expiry_date || null,
      expiry_alert_days: parseNumericInput(form.expiry_alert_days, 30),
      // Positions 4-5 may be an existing admin-created gallery. They are
      // preserved on ordinary edits; all add paths above still stop at the
      // caller's 3/5 action limit.
      image_gallery: savableImageList.map((path) => canonicalizePersistedMediaPath(path)).filter(Boolean).slice(0, ADMIN_MAX_PRODUCT_GALLERY_IMAGES),
      image_path: canonicalizePersistedMediaPath(savableImageList[0]),
    }, user)
    // An edit-only user can enter a new amount without reading the saved one.
    // Leaving either hidden existing amount blank must preserve it.
    if (!canViewCosts && product?.id) {
      if (!blindCostInputs.usd.trim()) delete payload.cost_price_usd
      if (!blindCostInputs.khr.trim()) delete payload.cost_price_khr
    }
    if (!canViewCosts) {
      delete (payload as unknown as Record<string, unknown>).purchase_price_usd
      delete (payload as unknown as Record<string, unknown>).purchase_price_khr
    }
    // D6: renaming an EXISTING product that shares its name with siblings
    // asks whether the whole group carries (9.1's regroup) or only this
    // row splits off; a brand change over a multi-product brand asks
    // whether the brand renames everywhere. Preview counts come from the
    // server; if the preview endpoint is unreachable the save behaves
    // exactly as before (only this row).
    if (product?.id) {
      // Against the row as opened: a name somebody else changed is not the person's rename.
      const oldName = String(openedRef.current?.name || '').trim()
      const newName = String(payload.name || '').trim()
      if (oldName && newName && oldName.toLowerCase() !== newName.toLowerCase()) {
        try {
          const impact = await getRenameImpact('product_name', oldName, newName)
          if (!canContinueSave()) return
          if (impact.group_rows > 1) {
            const choice = await askRenameChoice({ kind: 'product_name', from: oldName, to: newName, impact, choices: ['carry', 'only'] })
            if (!canContinueSave()) return
            if (choice === 'cancel') { saveInFlightRef.current = false; return }
            if (choice === 'carry') Object.assign(payload, { __rename_scope: 'group', __rename_from: oldName })
          }
        } catch { /* preview unavailable -- old only-this-row behavior */ }
      }
      const oldBrand = String((openedRef.current as Record<string, unknown> | null)?.brand || '').trim()
      const newBrand = String(payload.brand || '').trim()
      if (oldBrand && newBrand && oldBrand.toLowerCase() !== newBrand.toLowerCase()) {
        try {
          const impact = await getRenameImpact('brand', oldBrand, newBrand)
          if (!canContinueSave()) return
          if (impact.products_primary + impact.products_secondary > 1) {
            const choice = await askRenameChoice({ kind: 'brand', from: oldBrand, to: newBrand, impact, choices: ['carry', 'only'] })
            if (!canContinueSave()) return
            if (choice === 'cancel') { saveInFlightRef.current = false; return }
            if (choice === 'carry') Object.assign(payload, { __brand_scope: 'all', __brand_from: oldBrand })
          }
        } catch { /* preview unavailable -- brand changes on this row only */ }
      }
    }
    // Part 563: final review before committing -- the shared confirm dialog
    // summarizes the product being added/saved and gates the write. Mirrors
    // the promise-based askRenameChoice/askCreateVerdict pattern above; a
    // Cancel returns to the still-open form with nothing written.
    const confirmedSave = await askSaveConfirm()
    if (!canContinueSave()) return
    if (!confirmedSave) { saveInFlightRef.current = false; return }
    // The id is saved in the draft before the request leaves: another Save after a lost answer, even after the form was
    // closed or the app reloaded, repeats the same request.
    if (isCreateMode) {
      payload.client_request_id = createRequestIdRef.current
      writeWorkDraft<ProductFormDraftPayload>(draftKey, { form, imageList: normalizeGallery({ image_gallery: imageListRef.current }, ADMIN_MAX_PRODUCT_GALLERY_IMAGES), opened: openedRef.current, ...requestIdInDraft() })
    } else flushPendingWorkDraft(draftKey)
    const submittedDraft = readWorkDraft<unknown>(draftKey)
    const submittedLegacyKey = restoredLegacyDraftKeyRef.current
    const submittedLegacyDraft = submittedLegacyKey ? readWorkDraft<unknown>(submittedLegacyKey) : null
    setSaving(true)
    try {
      let savedAuthorityCurrent = false
      await clearAfterSuccessfulProductSave(
        () => onSave(payload, openedRef.current),
        () => {
          const cleared = clearUnchangedWorkDraft(draftKey, submittedDraft)
          if (cleared && submittedLegacyKey) clearUnchangedWorkDraft(submittedLegacyKey, submittedLegacyDraft)
          savedAuthorityCurrent = cleared && isSaveAuthorityCurrent()
          if (savedAuthorityCurrent) clearCurrentProductDraft()
        },
        () => { if (savedAuthorityCurrent) onClose() },
      )
    } catch (error) {
      if (isSaveAuthorityCurrent()) notify(getErrorMessage(error, tr('failed', 'Failed', 'បរាជ័យ')), 'error')
    } finally {
      if (aliveRef.current && currentFormDraftKeyRef.current === draftKey) {
        saveInFlightRef.current = false
        setSaving(false)
      }
    }
  }

  async function openScanner(field: ScannerField): Promise<void> {
    if (saving || scannerLaunchingField) return
    setScannerField(field)
  }

  function closeScanner(): void {
    setScannerField('')
  }

  function applyScannedValue(value: string): void {
    const nextValue = String(value || '').trim()
    if (!nextValue || !scannerField) return
    setField(scannerField, nextValue)
  }

  const scanningLabel = tr('scanner_state_starting', 'Opening camera...', 'កំពុងបើកកាមេរ៉ា...')
  const scanBarcodeLabel = tr('scan_barcode', 'Scan barcode', 'ស្កេនបាកូដ')

  const tabs: Array<{ id: ProductFormTab; label: string }> = [
    { id: 'basic', label: tr('basic_info', 'Basic Info', 'ព័ត៌មានមូលដ្ឋាន') },
    { id: 'pricing', label: tr('pricing', 'Pricing', 'តម្លៃ') },
    { id: 'stock', label: tr('stock', 'Stock', 'ស្តុក') },
    { id: 'expiry', label: tr('expiry', 'Expiry', 'ផុតកំណត់') },
  ]

  // The name suggestions are built from the SAME debounced existing-product
  // lookup that already feeds the identity hint under the field -- no second
  // read. The row currently being edited is excluded (offering a product its
  // own name back is noise), and picking a row fills the NAME ONLY: it never
  // loads or switches to that product, per the owner's no-auto-pick rule.
  const nameSuggestionOptions = useMemo(
    () => (isCreateMode && !nameLocked ? buildProductNameSuggestions(createMatches, { excludeId: product?.id }) : []),
    [isCreateMode, nameLocked, createMatches, product?.id],
  )
  const failedImageMessages = [...new Set(pendingImages.filter((image) => image.status === 'failed').map((image) => image.error))]
  const firstFailedImageId = pendingImages.find((image) => image.status === 'failed')?.id
  useEffect(() => {
    if (!firstFailedImageId) setFailedPhotoRefusals(0)
  }, [firstFailedImageId])
  useEffect(() => {
    if (!failedPhotoRefusals) return
    firstFailedRetryRef.current?.focus()
    firstFailedRetryRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [failedPhotoRefusals])
  const preserveAndMinimize = onMinimize ? () => {
    if (imageUploading || imageUploadInFlightRef.current) return
    if (refuseWhileAPhotoFailed()) return
    // The shared unsaved prompt may offer Minimize only through an explicit
    // preservation capability. Finish this form's pending debounce before the
    // parent parks/closes it; an already-fired debounce is already durable.
    flushPendingWorkDraft(draftKey)
    const typedName = String(form.name || product?.name || '').trim()
    const actionLabel = isEditMode
      ? tr('edit_product', 'Edit Product', 'កែប្រែផលិតផល')
      : tr('add_product', 'Create Products', 'បង្កើតផលិតផលថ្មី')
    onMinimize(`${actionLabel}${typedName ? ` — ${typedName}` : ''}`, {
      draftKey,
      productId: product?.id ?? null,
    })
  } : undefined
  const childSurfaceOpen = Boolean(
    filePickerOpen || scannerField || renameRequest || saveConfirmOpen || createVerdictOpen || nameUnlockConfirmOpen,
  )
  useEffect(() => {
    const dialog = productFormContentRef.current?.closest('[role="dialog"]')
    if (!dialog || !childSurfaceOpen) return
    dialog.setAttribute('inert', '')
    dialog.setAttribute('aria-hidden', 'true')
    return () => { dialog.removeAttribute('inert'); dialog.removeAttribute('aria-hidden') }
  }, [childSurfaceOpen])

  return (
    <ConfirmDialogLayerContext.Provider value={modalLayer}>
    <Modal
      title={isEditMode ? `${tr('edit_product', 'Edit Product', 'កែប្រែផលិតផល')}: ${product?.name || ''}` : tr('add_product', 'Create Products', 'បង្កើតផលិតផលថ្មី')}
      onClose={onClose}
      onMinimize={preserveAndMinimize}
      closeDisabled={saving || imageUploading}
      keyboard
      layer={modalLayer}
      wide
      headerExtra={(
        <>
          {/* S4-20: the header no longer carries a phone-sized Save. It used
              to, because "on compact PWA/iOS viewports the persistent footer
              can fall behind browser chrome" -- a real problem, but the fix
              belongs in the footer, not in a second Save button beside the
              ✕ where a mis-tap saves instead of closing. The footer is
              `sticky bottom-0` inside a panel bounded by .modal-panel-safe
              (100dvh minus the safe-area insets, styles/main.css), so it now
              sits at the end of the form and stays on screen at every
              breakpoint. Only the minimize control remains up here. */}
          {preserveAndMinimize ? (
            <MinimizeButton
              disabled={saving || imageUploading}
              tr={tr}
              onMinimize={preserveAndMinimize}
            />
          ) : null}
        </>
      )}
      unsavedChanges={{ workKey: dirtyWorkKey }}>
      {saveAuthorityWarning === draftKey && !draftAuthority.current ? <DraftAuthorityNotice t={t} className="mb-3" /> : null}
      {unscopedDraftAvailable ? <p role="status" className="mb-3 text-xs text-amber-700 dark:text-amber-300"><Sentences text={tr('product_draft_unknown_authority', 'An older draft is preserved on this device. Its server cannot be verified, so it has not been opened here.', 'សេចក្ដីព្រាងចាស់នៅតែរក្សាទុកលើឧបករណ៍នេះ។ មិនអាចផ្ទៀងផ្ទាត់ម៉ាស៊ីនមេរបស់វាបានទេ ដូច្នេះវាមិនត្រូវបានបើកនៅទីនេះទេ។')} /></p> : null}
      {unitsByCostEditor ? <p id="product-stock-quantity-lock" className="mb-2 text-sm text-amber-700 dark:text-amber-300">{openingStockLockTip}</p> : null}
      <div ref={productFormContentRef} className="mb-5 -mx-5 border-b border-gray-200 px-5 pb-2 dark:border-gray-700">
        <ChipRail label={tr('sections', 'Sections')} className="chip-rail-tall">
          {tabs.map((tab) => (
            <RailChip key={tab.id} selected={activeTab === tab.id} onClick={() => setActiveTab(tab.id)}>
              {tab.label}
            </RailChip>
          ))}
        </ChipRail>
      </div>

      {activeTab === 'basic' ? (
        <div className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-medium text-gray-700 dark:text-gray-300">{tr('upload_image', 'Upload Image', 'បង្ហោះរូបភាព')}</p>
              {imagesOwnedByGroupLead ? null : (
                <p className="text-xs text-gray-400">
                  {imageList.length > imageLimit ? `${imageList.length} stored · add limit ${imageLimit}` : `${imageList.length}/${imageLimit}`}
                </p>
              )}
            </div>
            {imagesOwnedByGroupLead ? (
              /* Same-name row whose virtual group title uses another peer
                 row as its image source: the group is one product to the
                 customer and carries one set of photos, managed from the
                 group title. Explaining that here beats hiding the section
                 outright -- otherwise the uploader simply vanishes with no
                 reason given, which reads as a bug. */
              <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                <Sentences text={tr(
                  'images_managed_on_group',
                  'Photos belong to the whole group, not to this row. Add or change them from the group title above the rows. Give this row its own name to make it a separate product with its own photos.',
                  'រូបភាពជាកម្មសិទ្ធិរបស់ក្រុមទាំងមូល មិនមែនជួរនេះទេ។ សូមបន្ថែម ឬប្តូរពីចំណងជើងក្រុមខាងលើ។ ដាក់ឈ្មោះផ្សេងឲ្យជួរនេះ ដើម្បីធ្វើឲ្យវាក្លាយជាផលិតផលដាច់ដោយឡែក ដែលមានរូបភាពផ្ទាល់ខ្លួន។',
                )} />
              </p>
            ) : canManageImages ? (
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-secondary min-h-11 text-sm" onClick={addImages} disabled={saving || imageUploading}>
                {imageUploading ? tr('uploading', 'Uploading...', 'កំពុងបង្ហោះ...') : tr('choose_file', 'Choose File', 'ជ្រើសរើសឯកសារ')}
              </button>
              <button type="button" className="btn-secondary min-h-11 text-sm" onClick={addPhoto} disabled={saving || imageUploading}>
                {tr('take_photo', 'Take Photo', 'ថតរូប')}
              </button>
              <button type="button" className="btn-secondary min-h-11 text-sm" onClick={() => setFilePickerOpen(true)} disabled={saving || imageUploading}>
                {tr('open_files', 'Open Files', 'បើកឯកសារ') || tr('files', 'Files', 'ឯកសារ')}
              </button>
            </div>
            ) : (
              <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
                {tr('no_permission', 'You do not have permission to manage product images.', 'អ្នកមិនមានសិទ្ធិគ្រប់គ្រងរូបភាពផលិតផលទេ។')}
              </p>
            )}
            {failedImageMessages.length ? (
              <p role="alert" className="ui-error">
                <Sentences text={failedImageMessages.join(' ')} />
              </p>
            ) : null}
            {(imageList.length > 0 || pendingImages.length > 0) && !imagesOwnedByGroupLead ? (
              <>
                {imageList.length > 1 ? (
                  <p className="text-[11px] text-gray-400">
                    {tr('drag_to_reorder_images', 'Drag to reorder, or use the arrows on each photo.', 'អូសដើម្បីរៀបលំដាប់ ឬប្រើព្រួញនៅលើរូបនីមួយៗ។')}
                  </p>
                ) : null}
                <div className="grid grid-cols-2 gap-2 min-[344px]:grid-cols-3 sm:grid-cols-5">
                  {imageList.map((image, index) => (
                    <div
                      key={`${image}-${index}`}
                      className={`group relative overflow-hidden rounded-xl border bg-slate-50 ${dragImageIndex === index ? 'border-blue-400 ring-2 ring-blue-200' : 'border-slate-200'}`}
                      draggable={canManageImages && imageList.length > 1}
                      onDragStart={(event: DragEvent<HTMLDivElement>) => {
                        setDragImageIndex(index)
                        event.dataTransfer.effectAllowed = 'move'
                      }}
                      onDragOver={(event: DragEvent<HTMLDivElement>) => {
                        event.preventDefault()
                        if (dragImageIndex == null || dragImageIndex === index) return
                        reorderImage(dragImageIndex, index)
                        setDragImageIndex(index)
                      }}
                      onDragEnd={() => setDragImageIndex(null)}
                    >
                      <img src={buildCacheBustedMediaPath(image, imageRenderVersions[image]) || image} alt={`product-${index + 1}`} className="h-20 w-full object-cover sm:h-24" />
                      {index === 0 ? (
                        <span className="absolute left-1 top-1 rounded bg-blue-600/90 px-1 py-0.5 text-[9px] font-medium text-white">
                          {tr('primary', 'Primary', 'រូបសំខាន់')}
                        </span>
                      ) : null}
                      {canManageImages && imageList.length > 1 ? (
                        <div className="absolute right-1 top-1 flex gap-0.5">
                          <button
                            type="button"
                            className="rounded bg-black/55 p-0.5 text-white hover:bg-black/70 disabled:opacity-30"
                            onClick={() => moveImage(index, -1)}
                            disabled={index === 0}
                            title={tr('move_left', 'Move left', 'ផ្លាស់ទីទៅឆ្វេង')}
                            aria-label={tr('move_left', 'Move left', 'ផ្លាស់ទីទៅឆ្វេង')}
                          >
                            <ChevronLeft className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            className="rounded bg-black/55 p-0.5 text-white hover:bg-black/70 disabled:opacity-30"
                            onClick={() => moveImage(index, 1)}
                            disabled={index === imageList.length - 1}
                            title={tr('move_right', 'Move right', 'ផ្លាស់ទីទៅស្តាំ')}
                            aria-label={tr('move_right', 'Move right', 'ផ្លាស់ទីទៅស្តាំ')}
                          >
                            <ChevronRight className="h-3 w-3" />
                          </button>
                        </div>
                      ) : null}
                      {canManageImages ? <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-black/55 px-1.5 py-1 text-[10px] text-white">
                        <button type="button" className="rounded px-1 py-0.5 hover:bg-white/20" onClick={() => setPrimaryImage(index)}>
                          {index === 0 ? tr('primary', 'Primary', 'រូបសំខាន់') : tr('set_primary', 'Set primary', 'កំណត់ជារូបសំខាន់')}
                        </button>
                        <button type="button" className="rounded px-1 py-0.5 hover:bg-white/20" onClick={() => removeImage(index)}>
                          {tr('remove', 'Remove', 'លុប')}
                        </button>
                      </div> : null}
                    </div>
                  ))}
                  {pendingImages.map((image, index) => (
                    <div
                      key={image.id}
                      data-image-tile={image.status}
                      className={`relative overflow-hidden rounded-xl border bg-slate-100 dark:bg-slate-800 ${image.status === 'failed' ? 'border-red-300 dark:border-red-700' : 'border-slate-200'}`}
                    >
                      {image.previewUrl ? (
                        <img
                          src={image.previewUrl}
                          alt={`product-${imageList.length + index + 1}`}
                          className="h-20 w-full object-cover sm:h-24"
                          onError={(event) => { event.currentTarget.style.visibility = 'hidden' }}
                        />
                      ) : <div className="h-20 w-full sm:h-24" />}
                      {image.status === 'uploading' ? (
                        <div
                          role="status"
                          aria-label={tr('uploading', 'Uploading...', 'កំពុងបង្ហោះ...')}
                          title={tr('uploading', 'Uploading...', 'កំពុងបង្ហោះ...')}
                          className="absolute inset-0 flex items-center justify-center bg-black/40"
                        >
                          <Loader2 className="h-5 w-5 animate-spin text-white" />
                        </div>
                      ) : (
                        // Two 44 px targets (88 px) need a 90 px tile: 3 columns from 344 px (342 is the least), 2 below (the test sums it).
                        <div className="absolute inset-x-0 bottom-0 flex items-center justify-around bg-black/60">
                          <button
                            ref={image.id === firstFailedImageId ? firstFailedRetryRef : undefined}
                            type="button"
                            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-white hover:bg-white/20 disabled:opacity-40"
                            onClick={() => void retryPendingImage(image.id)}
                            disabled={saving || imageUploading}
                            aria-label={tr('retry', 'Retry', 'ព្យាយាមម្ដងទៀត')}
                            title={tr('retry', 'Retry', 'ព្យាយាមម្ដងទៀត')}
                          >
                            <RotateCcw className="h-4 w-4" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-white hover:bg-white/20"
                            onClick={() => dropPendingImage(image.id)}
                            aria-label={tr('remove', 'Remove', 'លុប')}
                            title={tr('remove', 'Remove', 'លុប')}
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>

          <div data-testid="product-basic-fields" className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="min-w-0 sm:col-span-2 lg:col-span-4">
              <label htmlFor="product-name" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('name')}<RequiredMark /></label>
              <div className="relative">
                {nameLocked ? (
                  // A grouped product's name is a lock, not a text field: it
                  // asks for confirmation before it may be edited at all, so
                  // it gets no suggestion list (there is nothing to type).
                  <input
                    id="product-name"
                    name="product_name"
                    ref={nameInputRef}
                    className="input min-h-11 min-w-0 cursor-pointer bg-gray-50 pr-11 dark:bg-zinc-800/60"
                    value={form.name || ''}
                    onChange={(event) => setField('name', event.target.value)}
                    readOnly
                    onClick={() => setNameUnlockConfirmOpen(true)}
                    onFocus={(event) => { event.currentTarget.blur(); setNameUnlockConfirmOpen(true) }}
                  />
                ) : (
                  // Suggestions are the EXISTING products this name already
                  // matches (name + barcode + brand on the row, so the
                  // operator recognises a duplicate before creating one).
                  // filter="none": the server searched by name AND barcode,
                  // so re-filtering here would drop every barcode hit.
                  // Picking fills the name text only -- no auto-add, no
                  // switch to editing that product.
                  <SuggestionTextInput
                    id="product-name"
                    name="product_name"
                    inputRef={nameInputRef}
                    value={form.name || ''}
                    options={nameSuggestionOptions}
                    filter="none"
                    onChange={(value) => setField('name', value)}
                    ariaLabel={t('name') || 'Name'}
                    inputClassName={`input min-h-11 w-full min-w-0 ${saveRefused && !String(form.name || '').trim() ? INVALID_INPUT_CLASS : ''}`}
                  />
                )}
                {nameLocked ? (
                  <button
                    type="button"
                    className="absolute right-0 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
                    onClick={() => setNameUnlockConfirmOpen(true)}
                    aria-label={tr('unlock_name', 'Unlock name', 'ដោះសោឈ្មោះ')}
                    title={tr('unlock_name', 'Unlock name', 'ដោះសោឈ្មោះ')}
                  >
                    <LockIcon className="h-4 w-4" />
                  </button>
                ) : null}
              </div>
              {/* F1: while a NEW product is typed, say out loud what the
                  identity rule will do with this name/barcode -- before the
                  save button is anywhere near being pressed. */}
              {createSessionDuplicate ? (
                <p className="mt-1 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300">
                  {tr('create_products_session_duplicate', 'Duplicate: You added this item already.', 'ស្ទួន៖ អ្នកបានបន្ថែមទំនិញនេះរួចហើយ។')}
                </p>
              ) : isCreateMode && createVerdict.kind ? (
                <p className={`mt-1 rounded-lg border px-2.5 py-1.5 text-xs ${createVerdict.kind === 'exact_twin'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/30 dark:text-emerald-300'
                  : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-300'}`}>
                  {createVerdict.kind === 'exact_twin'
                    // Sep 16 2026 ruling: this is informative, not a block --
                    // saving folds straight into the existing row (leading
                    // zeros folded, never a new twin), no dead-end prompt.
                    ? tr('create_match_twin_hint', 'This product already exists (same name and barcode; leading zeros are ignored) — saving will add to that existing product instead of creating a new one.', 'ផលិតផលនេះមានរួចហើយ (ឈ្មោះ និងបាកូដដូចគ្នា; សូន្យនៅខាងដើមមិនរាប់បញ្ចូល) — ការរក្សាទុកនឹងបន្ថែមទៅផលិតផលដែលមានរួចហើយ ជំនួសឲ្យការបង្កើតថ្មី។')
                    : createVerdict.kind === 'name_match'
                      ? tr('create_match_name_hint', 'This name already exists ({n} rows) — saving adds this as a new row of that group.', 'ឈ្មោះនេះមានរួចហើយ ({n} ជួរ) — ការរក្សាទុកនឹងបន្ថែមជាជួរថ្មីនៃក្រុមនោះ។').replace('{n}', String(createVerdict.groupRows.length))
                      : tr('create_match_barcode_hint', 'This barcode is already on "{name}".', 'បាកូដនេះមាននៅលើ "{name}" រួចហើយ។').replace('{name}', createVerdict.canonicalName)}
                  {createVerdict.priceMatches ? ` · ${tr('create_match_price_hint', 'same price too', 'តម្លៃដូចគ្នាដែរ')}` : ''}
                </p>
              ) : isCreateMode && createMatchLookupState === 'resolved' ? (
                <p className="mt-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/30 dark:text-emerald-300">
                  {tr('available', 'Available', 'អាចប្រើបាន')}
                </p>
              ) : null}
              {/* Group membership is automatic and name-based. There is no
                  editable group-parent field: rows with the same normalized
                  name are wrapped under the same group title. */}
              {isGroupedProduct && groupMembers.length > 1 ? (
                <p className="mt-1 rounded-lg bg-slate-50 px-2.5 py-1.5 text-xs text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
                  {tr('part_of_group', 'Part of the group', 'ជាផ្នែកនៃក្រុម')}
                  {' '}
                  <span className="font-semibold">{String(initialForm.name || '')}</span>
                  {' — '}
                  {tr('group_row_position', 'row {n} of {total}', 'ជួរទី {n} ក្នុងចំណោម {total}')
                    .replace('{n}', String(groupPosition))
                    .replace('{total}', String(groupMembers.length))}
                  {imagesOwnedByGroupLead
                    ? ` · ${tr('group_photos_on_first_row', 'photos live on the first row', 'រូបភាពស្ថិតនៅជួរទីមួយ')}`
                    : ` · ${tr('group_photos_on_this_row', 'this row holds the group photos', 'ជួរនេះកាន់រូបភាពរបស់ក្រុម')}`}
                </p>
              ) : null}
              {nameLocked ? (
                <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                  <Sentences text={tr(
                    'name_locked_grouped_hint',
                    'Locked because this product is grouped with others by name. Click the field to unlock and rename it (this removes it from the group).',
                    'ជាប់សោ ព្រោះផលិតផលនេះស្ថិតនៅក្នុងក្រុមតាមឈ្មោះ។ ចុចលើប្រអប់ដើម្បីដោះសោ ហើយប្តូរឈ្មោះ (វានឹងដកផលិតផលនេះចេញពីក្រុម)។',
                  )} />
                </p>
              ) : (isGroupedProduct ? (
                <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                  {tr(
                    'name_unlocked_hint',
                    'Unlocked -- saving a different name will remove this product from its current group.',
                    'បានដោះសោ -- ការរក្សាទុកឈ្មោះផ្សេង នឹងដកផលិតផលនេះចេញពីក្រុមបច្ចុប្បន្ន។',
                  )}
                </p>
              ) : null)}
            </div>
            <div className="max-w-[13rem] min-w-0">
              {/* Compact optional memory-aid: intentionally smaller than the
                  catalog identity/detail fields below. */}
              <label htmlFor="product-tag-label" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400">{t('tag_label') || 'Tag'}</label>
              <input
                id="product-tag-label"
                name="product_tag_label"
                className="input min-h-11 w-full min-w-0 text-sm"
                value={(form.tag_label as string) || ''}
                onChange={(event) => setField('tag_label', event.target.value)}
                placeholder={t('tag_label_placeholder') || 'Your own short label'}
                maxLength={40}
                autoComplete="off"
              />
            </div>
            <div className="min-w-0 lg:col-span-3">
              <label htmlFor="product-barcode" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('barcode')}</label>
              <div className="flex gap-2">
                <input
                  id="product-barcode"
                  name="product_barcode"
                  className="input min-h-11 min-w-0 flex-1"
                  value={form.barcode || ''}
                  onChange={(event) => setField('barcode', event.target.value)}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="inline-flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-600 transition-colors hover:border-blue-400 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:border-blue-500 dark:hover:bg-blue-900/30 dark:hover:text-blue-300"
                  onClick={() => openScanner('barcode')}
                  onPointerDown={() => { preloadBarcodeScannerModal(); warmScanner() }}
                  onTouchStart={preloadBarcodeScannerModal}
                  onMouseEnter={preloadBarcodeScannerModal}
                  onFocus={preloadBarcodeScannerModal}
                  title={scannerLaunchingField === 'barcode' ? scanningLabel : scanBarcodeLabel}
                  aria-label={scanBarcodeLabel}
                  disabled={saving || !!scannerLaunchingField}
                >
                  <ScanLine className={`h-4 w-4 ${scannerLaunchingField === 'barcode' ? 'animate-pulse' : ''}`} />
                </button>
              </div>
            </div>
            <div className="min-w-0">
              <label htmlFor="product-category" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr('category', 'Category', 'ប្រភេទ')}</label>
              <SuggestionTextInput
                id="product-category"
                name="product_category"
                value={form.category || ''}
                options={categorySuggestionOptions}
                onChange={(value) => setField('category', value)}
                placeholder={tr('type_or_select_category', 'Type or select category...', 'វាយ ឬជ្រើសរើសប្រភេទ...')}
                ariaLabel={tr('category', 'Category', 'ប្រភេទ')}
                emptyHint={emptyHintFor(categorySuggestionsSourced, categorySuggestionOptions.length)}
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="product-brand" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr('brand', 'Brand', 'ម៉ាក')}</label>
              {/* onRequestOptions is the whole point of the fallback: a host
                  that supplies brandOptions never fires a request, and one
                  that supplies none (FastStockInModal) fetches the brands
                  products carry the first time this list is opened. */}
              <SuggestionTextInput
                id="product-brand"
                name="product_brand"
                value={form.brand || ''}
                options={brandSuggestionOptions}
                loading={brandFallbackLoading}
                loadingLabel={tr('loading', 'Loading...', 'កំពុងផ្ទុក...')}
                onRequestOptions={ensureBrandSuggestions}
                onChange={(value) => setField('brand', value)}
                placeholder={tr('type_or_select_brand', 'Type or select brand...', 'វាយ ឬជ្រើសរើសម៉ាក...')}
                ariaLabel={tr('brand', 'Brand', 'ម៉ាក')}
                emptyHint={emptyHintFor(brandSuggestionsSourced, brandSuggestionOptions.length)}
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="product-unit" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('unit')}</label>
              <SuggestionTextInput
                id="product-unit"
                name="product_unit"
                value={form.unit || ''}
                options={unitSuggestionOptions}
                onChange={(value) => setField('unit', value)}
                placeholder={tr('type_or_select_unit', 'Type or select unit...', 'វាយ ឬជ្រើសរើសឯកតា...')}
                ariaLabel={t('unit') || 'Unit'}
                emptyHint={emptyHintFor(unitSuggestionsSourced, unitSuggestionOptions.length)}
              />
            </div>
            {supplierHidden ? null : <div className="min-w-0" title={supplierLockTip}>
              <label htmlFor="product-supplier" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr('supplier', 'Supplier', 'អ្នកផ្គត់ផ្គង់')}</label>
              {/* Was a private copy of this control whose match list was
                  `form.supplier ? filter(...) : []` -- so focusing the empty
                  field produced no dropdown at all and the operator had to
                  guess a first letter before the app would admit it knew any
                  suppliers. The shared component treats an empty query as
                  "show everything", exactly like Category/Brand/Unit. */}
              <SuggestionTextInput
                id="product-supplier"
                name="product_supplier"
                disabled={supplierLocked}
                value={form.supplier || ''}
                options={supplierSuggestionOptions}
                onChange={(value) => setField('supplier', value)}
                placeholder={tr('type_or_select_supplier', 'Type or select supplier...', 'វាយឈ្មោះ ឬជ្រើសរើសអ្នកផ្គត់ផ្គង់...')}
                ariaLabel={tr('supplier', 'Supplier', 'អ្នកផ្គត់ផ្គង់')}
                emptyHint={emptyHintFor(supplierSuggestionsSourced, supplierSuggestionOptions.length)}
              />
            </div>}
            <div className="min-w-0 sm:col-span-2 lg:col-span-4">
              <label htmlFor="product-description" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('description')}</label>
              <textarea id="product-description" name="product_description" className="input resize-none" rows={2} value={form.description || ''} onChange={(event) => setField('description', event.target.value)} />
            </div>
          </div>
        </div>
      ) : null}

      {activeTab === 'pricing' ? (
        <div className="space-y-3">
          {activeTab === 'pricing' ? <>
          <div data-testid="product-pricing-grid" className="grid min-w-0 grid-cols-1 gap-3 xl:grid-cols-2">
          <fieldset disabled={!canEditPrices} title={priceReadOnlyTip} className="min-w-0 rounded-xl border border-green-100 bg-green-50 p-3 dark:border-green-800 dark:bg-green-900/10">
            <div className="mb-2">
              <p className="text-sm font-bold text-green-700 dark:text-green-400">{tr('selling_price_to_customer', 'Selling price', 'តម្លៃលក់')}</p>
              <p className="text-xs text-green-600 dark:text-green-500">{tr('what_customers_pay_pos', 'What customers pay at point of sale', 'តម្លៃដែលអតិថិជនបង់នៅកន្លែងលក់')}</p>
            </div>
            <DualPriceInput
                labelUsd={tr('selling_price_usd_full', 'Selling price (USD)', 'តម្លៃលក់ (USD)')}
                labelKhr={tr('selling_price_khr_full', 'Selling price (KHR)', 'តម្លៃលក់ (KHR)')}
              valueUsd={form.selling_price_usd}
              valueKhr={form.selling_price_khr}
                onUsdChange={(value) => {
                  setField('selling_price_usd', value)
                  if (!rielTyped.current.selling) setField('selling_price_khr', rielFor(value))
                }}
              onKhrChange={(value) => { rielTyped.current.selling = value.trim() !== ''; setField('selling_price_khr', value) }}
              usdSymbol={usdSymbol}
              khrSymbol={khrSymbol}
              exchangeRate={exchangeRate}
              t={t}
            />
            {rielApart(form.selling_price_usd, form.selling_price_khr)}
          </fieldset>

          {/* The "Special Price"/VIP block that stood here is deleted. The
              2026-09-04 ruling established that this tier was never a VIP
              price -- it was the wholesale price under the wrong name -- so
              migration 0111 moved the numbers into wholesale_price_* and the
              form now offers the one tier that exists. Keeping both boxes
              would have re-created the ambiguity the ruling settled. */}
          <fieldset disabled={!canEditPrices} title={priceReadOnlyTip} className="min-w-0 rounded-xl border border-indigo-100 bg-indigo-50 p-3 dark:border-indigo-800 dark:bg-indigo-900/10">
            <div className="mb-2">
              <p className="text-sm font-bold text-indigo-700 dark:text-indigo-400">{tr('wholesale_price', 'Wholesale price', 'តម្លៃបោះដុំ')}</p>
              <p className="text-xs text-indigo-600 dark:text-indigo-500"><Sentences text={tr('wholesale_price_hint', "The shop's bulk price. Selectable at the POS, and applied on its own above a quantity when that setting is on.", 'តម្លៃបោះដុំរបស់ហាង។ អាចជ្រើសនៅ POS និងប្រើដោយខ្លួនឯងពេលបរិមាណលើសកម្រិត ប្រសិនបើបានបើកការកំណត់នោះ។')} /></p>
            </div>
            <DualPriceInput
              labelUsd={tr('wholesale_price_usd_full', 'Wholesale (USD)', 'បោះដុំ (USD)')}
              labelKhr={tr('wholesale_price_khr_full', 'Wholesale (KHR)', 'បោះដុំ (KHR)')}
              valueUsd={form.wholesale_price_usd}
              valueKhr={form.wholesale_price_khr}
                onUsdChange={(value) => {
                  setField('wholesale_price_usd', value)
                  if (!rielTyped.current.wholesale) setField('wholesale_price_khr', rielFor(value))
                }}
              onKhrChange={(value) => { rielTyped.current.wholesale = value.trim() !== ''; setField('wholesale_price_khr', value) }}
              usdSymbol={usdSymbol}
              khrSymbol={khrSymbol}
              exchangeRate={exchangeRate}
              t={t}
            />
            {rielApart(form.wholesale_price_usd, form.wholesale_price_khr)}
          </fieldset>
          {canViewCosts || canEditCosts ? <fieldset disabled={!canEditCosts} className="min-w-0 rounded-xl border border-red-100 bg-red-50 p-3 dark:border-red-800 dark:bg-red-900/10">
            <div className="mb-2">
              <p className="text-sm font-bold text-red-700 dark:text-red-400">{t('cost')}</p>
              <p className="text-xs text-red-500 dark:text-red-500">{t('what_you_pay_supplier')}</p>
            </div>
            <DualPriceInput
              labelUsd={t('cost_in_usd_label')}
              labelKhr={t('cost_in_khr_label')}
              valueUsd={canViewCosts ? form.cost_price_usd : blindCostInputs.usd}
              valueKhr={canViewCosts ? form.cost_price_khr : blindCostInputs.khr}
              placeholderUsd={tr('cost_input_unknown_placeholder', 'Unknown — enter cost', 'មិនស្គាល់ — បញ្ចូលថ្លៃដើម')}
                onUsdChange={(value) => {
                  if (!canViewCosts) { formDirtyRef.current = true; setBlindCostInputs(current => ({ ...current, usd: value, khr: rielTyped.current.cost ? current.khr : rielFor(value) })); return }
                  setField('cost_price_usd', value)
                  if (!rielTyped.current.cost) setField('cost_price_khr', rielFor(value))
                }}
              onKhrChange={(value) => {
                rielTyped.current.cost = value.trim() !== ''
                if (!canViewCosts) { formDirtyRef.current = true; setBlindCostInputs(current => ({ ...current, khr: value })); return }
                setField('cost_price_khr', value)
              }}
              usdSymbol={usdSymbol}
              khrSymbol={khrSymbol}
              exchangeRate={exchangeRate}
              t={t}
            />
            {canViewCosts ? rielApart(form.cost_price_usd, form.cost_price_khr) : rielApart(blindCostInputs.usd, blindCostInputs.khr)}
          </fieldset> : null}
          </div>
          </> : null}

      {/* G1 (Part 391): the per-product discount editor MOVED to the
              Promotions page (user: "per-product discounts manage in
              Promotions, labels stay visible in Products"). The product
              still CARRIES its discount fields -- saving here never
              touches them -- management just lives with the other
              promotions now. */}
          <div className="rounded-xl border border-rose-100 bg-rose-50 px-4 py-3 text-xs text-rose-700 dark:border-rose-800 dark:bg-rose-950/20 dark:text-rose-200">
            {tr('discounts_moved_note', 'Discounts are managed on the Promotions page now (Promotions › Per-product discounts).', 'ការបញ្ចុះតម្លៃត្រូវបានគ្រប់គ្រងនៅទំព័រប្រូម៉ូសិនឥឡូវនេះ (ប្រូម៉ូសិន › បញ្ចុះតម្លៃតាមផលិតផល)។')}
          </div>
          {canViewCosts && activeTab === 'pricing' && Number(form.selling_price_usd || 0) > 0 ? (
            <MarginCard
              costUsd={costInputPreview(form.cost_price_usd)}
              sellingUsd={Number(form.selling_price_usd || 0)}
              usdSymbol={usdSymbol}
              labels={{
                title: tr('margin_analysis_title', 'Margin analysis', 'វិភាគអត្រាចំណេញ'),
                cost: tr('cost', 'Cost', 'ថ្លៃដើម'),
                margin: tr('margin', 'Margin', 'អត្រាចំណេញ'),
                selling: tr('selling', 'Selling', 'តម្លៃលក់'),
                belowCost: tr('margin_selling_below_cost', 'Selling price is below cost price', 'តម្លៃលក់ទាបជាងថ្លៃដើម'),
                unknown: tr('cost_unknown', 'Unknown cost', 'មិនស្គាល់ថ្លៃដើម'),
              }}
            />
          ) : null}
        </div>
      ) : null}

      {activeTab === 'stock' || activeTab === 'expiry' ? (
        <div className="space-y-4">
          <div data-testid="product-stock-fields" className={`grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 ${activeTab === 'stock' ? 'lg:grid-cols-3' : 'lg:grid-cols-4'}`}>
            {activeTab === 'stock' ? <>
            <div>
              <label htmlFor="product-stock-quantity" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('stock')} ({t('quantity')})</label>
              {/* Safeguard: for an EXISTING product this field used to be a
                  plain free-editable number that saved straight through
                  Save with no reason, no per-branch breakdown, and no
                  inventory_movements trail -- silently overwriting
                  products.stock_quantity out from under the real source of
                  truth (SUM(branch_stock.quantity)). Locked to read-only
                  here so an existing product is changed only through the
                  separate tracked Adjust stock flow; still editable for a
                  brand-new product before inventory history exists. */}
              <input
                id="product-stock-quantity"
                name="product_stock_quantity"
                className={`input min-h-11 min-w-0${isEditMode || openingStockLocked ? ' cursor-not-allowed bg-gray-100 text-gray-500 dark:bg-gray-900 dark:text-gray-400' : ''}`}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                readOnly={isEditMode || openingStockLocked}
                aria-readonly={isEditMode || openingStockLocked}
                aria-describedby={openingStockLocked ? 'product-stock-quantity-lock' : undefined}
                title={openingStockLockTip}
                value={form.stock_quantity ?? ''}
                onChange={(event) => { if (isCreateMode && !openingStockLocked) setNumericField('stock_quantity', event.target.value) }}
              />
              {openingStockLocked && !unitsByCostEditor ? (
                <p id="product-stock-quantity-lock" className="mt-1 text-xs text-gray-500 dark:text-gray-400">{openingStockLockTip}</p>
              ) : null}
              {isEditMode ? (
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  <Sentences text={tr(
                    'product_stock_quantity_locked_hint',
                    'Total across all branches. Use the separate Adjust stock action to change it.',
                    'ចំនួនសរុបគ្រប់សាខា។ ប្រើសកម្មភាព លៃតម្រូវស្តុក ដាច់ដោយឡែកដើម្បីផ្លាស់ប្តូរ។',
                  )} />
                </p>
              ) : null}
            </div>
            {isCreateMode && initialBranchSettled ? (
              <div data-product-initial-sole-branch role="group" aria-label={`${tr('branch', 'Branch', 'សាខា')}: ${branches[0].name}`} className="input flex min-h-11 min-w-0 items-center gap-2 lg:col-span-2">
                <Store className="h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" />
                <span className="detail-scroll-text min-w-0 leading-relaxed">{branches[0].name}</span>
              </div>
            ) : isCreateMode && branches.length > 0 && !initialBranchSettled ? (
              <div className="min-w-0 lg:col-span-2">
                <label htmlFor="product-initial-branch" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr('assign_initial_branch', 'Assign Initial Stock to Branch', 'កំណត់ស្តុកដំបូងទៅសាខា')}<RequiredMark /></label>
                <AppSelect
                  id="product-initial-branch"
                  name="product_initial_branch"
                  value={form.branch_id || ''}
                  options={initialBranchOptions}
                  onChange={(value) => setField('branch_id', value)}
                  ariaLabel={tr('assign_initial_branch', 'Assign Initial Stock to Branch', 'កំណត់ស្តុកដំបូងទៅសាខា')}
                  className="w-full min-w-0"
                  buttonClassName={`input min-h-11 w-full min-w-0 ${saveRefused && !form.branch_id ? INVALID_INPUT_CLASS : ''}`}
                />
              </div>
            ) : null}
            {isCreateMode && showReceivedDate ? (
              <div className="min-w-0">
                <label htmlFor="product-received-date" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
                  {tr('received_date', 'Received date', 'ថ្ងៃចូល')}
                </label>
                <DateEntryInput
                  id="product-received-date"
                  when="past"
                  name="product_received_date"
                  className="min-h-11 min-w-0"
                  t={t}
                  ariaLabel={tr('received_date', 'Received date', 'ថ្ងៃចូល')}
                  value={form.received_date || ''}
                  onChange={(iso) => setField('received_date', iso)}
                />
              </div>
            ) : null}
            </> : null}
            {activeTab === 'expiry' ? <>
            <div>
              <label htmlFor="product-low-stock-threshold" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('low_stock_threshold')}</label>
              <input
                id="product-low-stock-threshold"
                name="product_low_stock_threshold"
                className="input min-h-11 min-w-0"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={form.low_stock_threshold ?? ''}
                onChange={(event) => setNumericField('low_stock_threshold', event.target.value)}
              />
            </div>
            <div>
              <label htmlFor="product-out-of-stock-threshold" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('out_of_stock_threshold')}</label>
              <input
                id="product-out-of-stock-threshold"
                name="product_out_of_stock_threshold"
                className="input min-h-11 min-w-0"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={form.out_of_stock_threshold ?? ''}
                onChange={(event) => setNumericField('out_of_stock_threshold', event.target.value)}
              />
            </div>
            <div>
              <label htmlFor="product-expiry-date" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
                {tr('product_expiry_date', 'Expiry date', 'កាលបរិច្ឆេទផុតកំណត់')}
              </label>
              {/* Typed, not a native picker (Sep 3) -- same keypad rule as
                  the batch and stock-adjust dates. */}
              <DateEntryInput
                id="product-expiry-date"
                when="future"
                name="product_expiry_date"
                className="min-h-11 min-w-0"
                t={t}
                ariaLabel={tr('product_expiry_date', 'Expiry date', 'កាលបរិច្ឆេទផុតកំណត់')}
                value={form.expiry_date || ''}
                onChange={(iso) => setField('expiry_date', iso)}
              />
            </div>
            <div>
              <label htmlFor="product-expiry-alert-days" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
                {tr('product_expiry_alert_days', 'Expiry alert days', 'ថ្ងៃជូនដំណឹងផុតកំណត់')}
              </label>
              <input
                id="product-expiry-alert-days"
                name="product_expiry_alert_days"
                className="input min-h-11 min-w-0"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={form.expiry_alert_days ?? ''}
                onChange={(event) => setNumericField('expiry_alert_days', event.target.value)}
              />
            </div>
            </> : null}
          </div>

          {activeTab === 'stock' && isEditMode && branches.length > 0 ? (
            <div>
              <p className="mb-2 text-sm font-medium text-gray-700 dark:text-gray-300">{tr('branch', 'Branch', 'សាខា')}</p>
              <div className="space-y-2">
                {branches.map((branch) => {
                  const row = (Array.isArray(form.branch_stock) ? form.branch_stock : []).find((entry) => String(entry?.branch_id ?? '') === String(branch.id))
                  const quantity = Number(row?.quantity || 0)
                  return (
                    <div key={String(branch.id)} className="flex items-center justify-between rounded-lg border border-gray-200 px-3 py-2 text-sm dark:border-gray-700">
                      <span className="min-w-0 detail-scroll-text text-gray-700 dark:text-gray-300">{branch.name}</span>
                      <span className="ml-3 tabular-nums font-semibold text-gray-900 dark:text-gray-100">{quantity}</span>
                    </div>
                  )
                })}
              </div>
              <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                {tr('adjust_stock_separate_hint', 'To change quantity, use the separate Adjust stock action.', 'ដើម្បីផ្លាស់ប្តូរចំនួន សូមប្រើសកម្មភាព លៃតម្រូវស្តុក ដាច់ដោយឡែក។')}
              </p>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Sticky footer: pinned to the bottom of Modal.tsx's scrollable area
          (.modal-scroll) so Save/Cancel stay reachable without scrolling
          past Basic Info/Pricing/Stock on small screens. -mx-5 -mb-5
          cancels the modal's own p-5 padding so the bar spans full width
          and sits flush against the bottom edge; px-5 pb-5 pt-4 puts it
          back inside the bar. */}
      <div className="sticky bottom-0 -mx-5 -mb-5 mt-6 flex flex-col gap-3 border-t border-gray-200 bg-white px-5 pb-5 pt-4 dark:border-gray-700 dark:bg-gray-800">
        {/* Why Save or Minimize was refused (refuseWhileAPhotoFailed); here because this bar shows on every tab. */}
        {failedPhotoRefusals > 0 && firstFailedImageId ? (
          <p role="alert" className="ui-error">
            {tr('image_failed_before_save', 'A photo didn\'t upload — Retry or remove it first', 'រូបភាពមួយមិនបានផ្ទុកឡើងទេ — សូមព្យាយាមម្ដងទៀត ឬលុបវាសិន')}
          </p>
        ) : null}
        <div className="flex gap-3">
          {/* Disabled while a photo uploads as well as while saving: Save would otherwise take the pre-upload gallery. */}
          <button type="button" className="btn-primary min-h-11 flex-1" onClick={saveForm} disabled={saving || imageUploading}>
            {saving ? (t('saving') || 'Saving...') : imageUploading ? (tr('uploading', 'Uploading...', 'កំពុងបង្ហោះ...')) : t('save')}
          </button>
          {/* Delete is icon-only and not flex-1, so it stays off to the side; onDelete opens Products.tsx's own DeleteConfirmModal. */}
          {isEditMode && onDelete ? (
            <button
              type="button"
              className="btn-danger min-h-11 shrink-0 px-2.5"
              onClick={onDelete}
              disabled={saving || imageUploading}
              aria-label={t('delete') || 'Delete'}
              title={t('delete') || 'Delete'}
            >
              <Trash2Icon className="h-4 w-4" />
            </button>
          ) : null}
        </div>
      </div>
      {((filePickerOpen && canManageImages) || scannerField) ? (
        <Suspense fallback={null}>
          {filePickerOpen && canManageImages ? (
            <FilePickerModal
              open={filePickerOpen}
              mediaType="image"
              title={tr('choose_product_image', 'Choose product image', 'ជ្រើសរើសរូបភាពផលិតផល')}
              layer={modalLayer}
              onClose={() => setFilePickerOpen(false)}
              onSelect={(publicPath, asset) => {
                const canonicalPath = canonicalizePersistedMediaPath(publicPath)
                if (!canonicalPath) return
                const renderVersion = String(asset?.updated_at || '').trim()
                if (renderVersion) setImageRenderVersions((current) => ({ ...current, [canonicalPath]: renderVersion }))
                updateImageList(
                  (current) => current.includes(canonicalPath) || current.length >= imageLimit ? current : [...current, canonicalPath],
                  { persistImmediately: true },
                )
              }}
            />
          ) : null}
          {scannerField ? (
            <BarcodeScannerModal
              open={!!scannerField}
              title={scanBarcodeLabel}
              onClose={closeScanner}
              onDetected={applyScannedValue}
              t={t}
            />
          ) : null}
        </Suspense>
      ) : null}
      {/* The save flow AWAITS these two dialogs (askRenameChoice /
          askSaveConfirm). They used to sit inside the Pricing tab's
          conditional block, so on Basic Info / Stock / Expiry the promise
          never got a dialog to resolve it: Save appeared to do nothing and
          every later click was swallowed by saveInFlightRef. They mount at
          the form root, independent of activeTab, next to the other
          root-level dialog (create verdict). Locked by
          tests/productFormContract.test.ts. */}
      <RenameCascadeModal request={renameRequest} busy={saving} layer={modalLayer} t={(key, fallback) => t(key) || fallback || key} onChoose={handleRenameChoice} />
      {saveConfirmOpen ? (
        <ConfirmDialog
          t={t}
          title={isCreateMode ? tr('add_product', 'Create Products') : tr('save_changes', 'Save Changes')}
          message={String(form.name || '').trim() || (isCreateMode ? tr('add_product', 'Create Products') : tr('save_changes', 'Save Changes'))}
          items={saveReviewItems()}
          confirmLabel={isCreateMode ? tr('add_product', 'Create Products') : tr('save', 'Save')}
          working={saving}
          layer={modalLayer}
          workingLabel={tr('saving', 'Saving...')}
          onConfirm={() => resolveSaveConfirm(true)}
          onClose={() => resolveSaveConfirm(false)}
        />
      ) : null}
      {createVerdictOpen ? (
        // Sep 16 2026: this dialog only ever opens for name_match/barcode_match
        // now -- an exact_twin never reaches askCreateVerdict (see saveForm),
        // so the old red "Product already exists / Go back" dead-end branch
        // is gone rather than kept as unreachable code.
        <Modal
          title={createVerdict.kind === 'name_match'
            ? tr('create_match_name_title', 'Name already exists', 'ឈ្មោះមានរួចហើយ')
            : tr('create_match_barcode_title', 'Barcode already in use', 'បាកូដកំពុងប្រើរួចហើយ')}
          onClose={() => resolveCreateVerdict('back')}
          size="sm"
          keyboard
          question
          layer={modalLayer}
          unsavedChanges="read-only">
          <div className="space-y-4 text-sm text-gray-700 dark:text-gray-300">
            <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-900/40 dark:bg-amber-950/30">
              <AlertTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="space-y-1 text-amber-800 dark:text-amber-300">
                <p>
                  <Sentences text={createVerdict.kind === 'name_match'
                    ? tr('create_match_name_body', 'A product with this exact name already exists. Saving adds another ordinary row under the same automatic group title.', 'ផលិតផលដែលមានឈ្មោះដូចគ្នាបេះបិទមានរួចហើយ។ ការរក្សាទុកនឹងបន្ថែមជួរផលិតផលធម្មតាមួយទៀតក្រោមចំណងជើងក្រុមស្វ័យប្រវត្តិដូចគ្នា។')
                    : tr('create_match_barcode_body', 'This barcode already belongs to "{name}". Use that same name to wrap this row under the same automatic group title, or keep your different name as a separate product.', 'បាកូដនេះជារបស់ "{name}" រួចហើយ។ ប្រើឈ្មោះដូចគ្នា ដើម្បីឲ្យជួរនេះត្រូវបានរុំក្រោមចំណងជើងក្រុមស្វ័យប្រវត្តិដូចគ្នា ឬរក្សាឈ្មោះផ្សេងរបស់អ្នកជាផលិតផលដាច់ដោយឡែក។').replace('{name}', createVerdict.canonicalName)} />
                </p>
                {createVerdict.priceMatches ? (
                  <p className="text-xs">
                    {tr('create_match_price_advisory', 'The selling price also matches an existing row — worth a second look before creating.', 'តម្លៃលក់ក៏ត្រូវគ្នានឹងជួរដែលមានស្រាប់ដែរ — គួរពិនិត្យម្តងទៀតមុនបង្កើត។')}
                  </p>
                ) : null}
              </div>
            </div>
            {createVerdict.beforeAfter.group || (createVerdict.allowProceedAsNew && createVerdict.beforeAfter.asNew) ? (
              <div className="space-y-1 rounded-lg bg-slate-50 p-3 text-xs text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
                {createVerdict.beforeAfter.group ? (
                  <p><span className="font-semibold">{tr('create_match_group_label', 'Grouped by name:', 'ដាក់ជាក្រុមតាមឈ្មោះ៖')}</span> {createVerdict.beforeAfter.group}</p>
                ) : null}
                {createVerdict.allowProceedAsNew && createVerdict.beforeAfter.asNew ? (
                  <p><span className="font-semibold">{tr('create_match_new_label', 'As new:', 'ជាថ្មី៖')}</span> {createVerdict.beforeAfter.asNew}</p>
                ) : null}
              </div>
            ) : null}
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                className="rounded-lg border border-gray-300 px-4 py-2 text-sm text-gray-600 dark:border-gray-600 dark:text-gray-300"
                onClick={() => resolveCreateVerdict('back')}
              >
                {tr('create_match_back', 'Go back', 'ត្រឡប់ក្រោយ')}
              </button>
              <button
                type="button"
                className="rounded-lg bg-amber-600 px-4 py-2 text-sm text-white hover:bg-amber-700"
                onClick={() => resolveCreateVerdict('group')}
              >
                {tr('create_match_group_button', 'Use name "{name}" and group automatically', 'ប្រើឈ្មោះ "{name}" ហើយដាក់ជាក្រុមដោយស្វ័យប្រវត្តិ').replace('{name}', createVerdict.canonicalName)}
              </button>
              {createVerdict.allowProceedAsNew ? (
                <button
                  type="button"
                  className="rounded-lg border border-gray-300 px-4 py-2 text-sm text-gray-600 dark:border-gray-600 dark:text-gray-300"
                  onClick={() => resolveCreateVerdict('new')}
                >
                  {tr('create_match_new_button', 'Create as a separate product', 'បង្កើតជាផលិតផលដាច់ដោយឡែក')}
                </button>
              ) : null}
            </div>
          </div>
        </Modal>
      ) : null}
      {nameUnlockConfirmOpen ? (
        <Modal title={tr('unlock_name_confirm_title', 'Unlock product name?', 'ដោះសោឈ្មោះផលិតផល?')} onClose={() => setNameUnlockConfirmOpen(false)} size="sm" keyboard question layer={modalLayer} unsavedChanges="read-only">
          <div className="space-y-4 text-sm text-gray-700 dark:text-gray-300">
            <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-900/40 dark:bg-amber-950/30">
              <AlertTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <p className="text-amber-800 dark:text-amber-300">
                <Sentences text={tr(
                  'unlock_name_confirm_body',
                  'This product\'s name is locked because it\'s grouped with other products by name. Unlocking and saving a different name will remove it from that group. Continue?',
                  'ឈ្មោះផលិតផលនេះជាប់សោ ព្រោះវាស្ថិតនៅក្នុងក្រុមជាមួយផលិតផលផ្សេងទៀតតាមឈ្មោះ។ ការដោះសោ ហើយរក្សាទុកឈ្មោះផ្សេង នឹងដកវាចេញពីក្រុមនោះ។ បន្ត?',
                )} />
              </p>
            </div>
            <div className="flex gap-3">
              <button
                type="button"
                className="rounded-lg bg-amber-600 px-4 py-2 text-sm text-white hover:bg-amber-700"
                onClick={() => {
                  setNameUnlocked(true)
                  setNameUnlockConfirmOpen(false)
                  // Focus the now-editable field right away so unlocking
                  // reads as one continuous action, not two separate clicks.
                  setTimeout(() => nameInputRef.current?.focus(), 0)
                }}
              >
                {tr('unlock_name_confirm_button', 'Unlock', 'ដោះសោ')}
              </button>
              <button
                type="button"
                autoFocus
                className="rounded-lg border border-gray-300 px-4 py-2 text-sm text-gray-600 dark:border-gray-600 dark:text-gray-300"
                onClick={() => setNameUnlockConfirmOpen(false)}
              >
                {tr('cancel', 'Cancel', 'បោះបង់')}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </Modal>
    </ConfirmDialogLayerContext.Provider>
  )
}
