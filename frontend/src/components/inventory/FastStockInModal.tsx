// The Stock Session float (UI-STOCK spec 3-5): one session of Add, Remove or
// Set lines -- Items, then Payment (Add only), then Review, then Complete
// Session. Every stock entry point opens this one component. Lines write
// through the same kernels as before: POST /api/inventory/fast-stock-in/commit
// (per-line 0192 ids, deferred rounds), with the per-line fallback for an old
// Worker.
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { captureActorReadScope, isActorReadScopeCurrent, captureActorWriteIdentity, isActorWriteIdentityCurrent, subscribeActorSessionQuarantine } from '../../api/actorReadScope.ts'
import { SIGNOUT_INTENT_EVENT } from '../../api/unresolvedSignout.ts'
import { ACTOR_GUARD_KEYS } from '../../api/branchRefusalLanguage.ts'
import { createPortal } from 'react-dom'
import { useApp } from '../../AppContext'
import { canEditAcquisitionCosts, canViewAcquisitionCosts, omitUnauthorizedCatalogCosts } from '../../utils/acquisitionCostAccess.ts'
import { canViewSupplier } from '../../utils/supplierAccess.ts'
import { effectivePermissions } from '../../utils/permissions.ts'
import { useProtectedCostEntry } from '../../utils/useProtectedCostEntry.ts'
import type { SupplierChoice } from '../shared/SupplierPickerField.tsx'
import { receiveBatchStock, getProductBatches, getReceivingCostPreview, receivingCostPreviewBatches, type ReceivingCostPreviewLine, type ProductBatch } from '../../api/batchesTransport.ts'
import { adjustStock, commitFastStockIn, isDeferredStockInResult, type FastStockInCommitLineResult, type FastStockInCommitSettled } from '../../api/inventoryWriteTransport.ts'
import { getProductFilters, searchProducts } from '../../api/methods.ts'
import { productSearchSendParams, useProductSearchIndex } from '../../api/productSearchIndex.ts'
import { productSearchDelay } from '../../utils/productSearchDelay.ts'
import { readWorkDraft, scheduleWorkDraftWrite, clearWorkDraft, flushPendingWorkDraft, writeWorkDraft, scopedWorkDraftKey } from '../../utils/workDrafts.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import { stockFailureText, stockLineNeedsRemoval } from '../../utils/stockAdjustOutcome.ts'
import { activeReceivingDestination, captureReceivingRequest, productCreationRefusal, receivingDestinationRefusal, receivingDetailsLocked, releaseReceivingRequest, restoreReceivingSubmissions, retainReceivingSubmissions, type ReceivingSubmissions } from '../../utils/receivingDestination.ts'
import { assertReceivingProductAttemptDispatch, finishReceivingProductAttempt, overlayReceivingProductAttempts, registerReceivingProductAttempt, reserveReceivingProductAttempt } from '../../utils/receivingProductAttempt.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { refreshPendingReviewAfterWrite } from '../../utils/pendingReviewTargets.ts'
import { batchDisplayLabel, formatBatchReceivedDate, lotCodeAsDate } from '../../utils/batchLabel.ts'
import { todayStr } from '../../utils/dateHelpers.ts'
import { buildProductGroups, type ProductGroup, type ProductRecord } from '../../utils/productGrouping.ts'
import { extractHistoryResultId } from '../../utils/historyHelpers.ts'
import ProductOptionSheet from '../shared/ProductOptionSheet.tsx'
import { adjustBranchQuantity, STOCK_RECEIPT_GATE_FALLBACKS, STOCK_RECEIPT_GATE_KEYS } from '../../utils/stockReceiptFields.ts'
import { useSavedStockReasonCatalog } from '../../utils/useSavedStockReasons.ts'
import { stockLineReason } from '../../utils/stockLineReason.ts'
import { stockKindNoteAsks, stockKindNoteRefusal, stockRuleAsk, withServerAsk } from '../../utils/stockKindNote.ts'
import { findSessionProductDuplicate } from '../../utils/createProductsSession.ts'
import { disposeTaggedLot, restoreTaggedLot } from '../../api/damagedLotsTransport.ts'
import { stockConditionLabel } from '../../utils/stockCondition.ts'
import { heldEditsOfLine, useHeldStock } from './useHeldStock.ts'
import { createFormSeed } from '../../utils/stockSessionCreateSeed.ts'
import UnsavedChangesPrompt from '../shared/UnsavedChangesPrompt.tsx'
import { useDialogKeyboard } from '../shared/useDialogKeyboard.ts'
import { useCloseGuard } from '../../utils/useCloseGuard.ts'
import { useVisualViewportInset } from '../../utils/useVisualViewportInset.ts'
import { hasFinePointer } from '../../utils/pointerFocus.ts'
import { stableSnapshot } from '../../utils/formDirty.ts'
import {
  applyPaidToLines,
  askedLine,
  buildHeldStepRequests,
  buildStockLineRequest,
  catalogCostOf,
  commitSessionBlock,
  defaultLotChoice,
  emptyStockSessionDraft,
  kindNoteLinesRefusal,
  lineEntryHasTypedValues,
  lineEntryRefusal,
  lineNeedsCreate,
  linesToLookAt,
  markStockChanged,
  withStockNow,
  modeSwitchBlocked,
  normalizeStockSessionDraft,
  openingDraft,
  paymentDifference,
  paymentStepRefusal,
  resetLineCosts,
  resolveOpeningMode,
  reviewStockLine,
  scopedSetPreviewForLot,
  sessionItemsTotal,
  sessionLinesRefusal,
  sessionLotChoices,
  sessionSteps,
  setLineFreeQuantity,
  stockSessionDoneText,
  STOCK_SESSION_FAILURE_KEYS,
  type LineEntryRefusal,
  type LotChoice,
  type SessionLinesRefusal,
  type StockMode,
  type StockSessionDraft,
  type StockSessionLine,
  type StockSessionProduct,
  type StockSessionStep,
  type ReceivingCostEstimate,
} from '../../utils/stockSessionDraft.ts'
import { convertLegacyStockDraft, type LegacyStockDraft } from '../../utils/legacyStockDrafts.ts'
import { discardStockAdjustDraft, stockAdjustDraftKey } from '../../utils/stockAdjustDraft.ts'
import StockSessionHeader, { StockModeTabs, StockSessionSteps, STOCK_MODE_KEYS } from '../stock-session/StockSessionHeader.tsx'
import StockSessionSharedDetails from '../stock-session/StockSessionSharedDetails.tsx'
import { labelInactiveChoices } from '../../utils/branchScope.ts'
import StockSessionLineEntry from '../stock-session/StockSessionLineEntry.tsx'
import StockSessionItems from '../stock-session/StockSessionItems.tsx'
import StockSessionPaymentStep from '../stock-session/StockSessionPaymentStep.tsx'
import StockSessionReviewStep from '../stock-session/StockSessionReviewStep.tsx'
import StockSessionFooter from '../stock-session/StockSessionFooter.tsx'

// New products are made in the standard ProductForm, nested over the session.
const ProductForm = lazyRetry(() => import('../products/forms/ProductForm'), 'fast-stock-in-create-product-form')
const StockReasonsManagerModal = lazyRetry(() => import('../shared/StockReasonsManagerModal.tsx'), 'stock-session-reasons-manager')

type TranslationWithFallback = (key: string, fallbackEn?: string, fallbackKm?: string) => string

export type { StockMode }
export type ProductCandidate = StockSessionProduct

export type StockSessionInitialLine = {
  product: ProductCandidate
  quantity: number
  mode?: StockMode
  batchId?: number | null
  /** The saved Reason the person already chose in the host (a count that found less). Without one the line asks for it before it can go on. */
  savedReason?: string
  /** Remove and Set: the person's Note. Add: the reason. */
  reason?: string
  /** The line's stock request id, when its host needs the server to recognise it (Fix stock names the count it fixes). */
  requestId?: string
}

// One line's committed outcome folded into the queue, as a NEW array, so the
// same value can be written to the draft synchronously and handed to React.
function applyLineOutcome(
  lines: StockSessionLine[],
  key: string,
  outcome: { status: StockSessionLine['status']; detail?: string; needsRemoval?: boolean },
): StockSessionLine[] {
  return lines.map((line) => (line.key === key ? { ...line, ...outcome } : line))
}

interface FastStockInModalProps {
  branchOptions: Array<{ value: string; label: string }>
  receivingBranchOptions?: Array<{ value: string; label: string }>
  defaultBranchId?: string | number | null
  tr: TranslationWithFallback
  notify: (message: string, kind?: string) => void
  onClose: () => void
  onDone: () => void
  // Park the session as a chip; the draft already holds everything.
  onMinimize?: (label: string) => void
  initialHeader?: Partial<Pick<StockSessionDraft, 'branchId' | 'receivedDate' | 'supplier' | 'paymentStatus' | 'creditDueDate'>>
  initialMode?: StockMode
  /**
   * The host offers one mode only (Fix stock: Set). The session opens in it, never shows or switches to another,
   * and a stored draft in another mode is not resumed. It exists so Add -- and its cost field -- is unreachable
   * from a screen whose rule is that Inventory never shows cost.
   */
  lockMode?: StockMode
  exchangeRate?: number
  /** Product detail / Branches row: the product already in the entry row. */
  initialProduct?: ProductCandidate | null
  /** One product asked for by itself: only its window stands, and the session's page comes after it. Closing it closes all. */
  oneProduct?: boolean
  /** Products select mode: the selected products queued as Items. */
  initialLines?: StockSessionInitialLine[]
  /** Products page: uploads the new product's images and returns the payload to hold. */
  onPrepareProduct?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>
  brandOptions?: string[]
  canCreateProducts?: boolean
  /** A chip parked by a retired stock surface (utils/legacyStockDrafts.ts). */
  legacyDraft?: LegacyStockDraft | null
}

type FastStockInCloseState = Partial<StockSessionDraft> & Record<string, unknown>

export function fastStockInHasUnsavedWork(current: FastStockInCloseState, pristine: FastStockInCloseState): boolean {
  return stableSnapshot(current) !== stableSnapshot(pristine)
}

type LookupOption = { id: number | string; name: string }
type CreateProductResult = { success?: boolean; pending?: boolean; error?: string; id?: number | string; item?: ProductCandidate }

function normalizeLookupOptions(value: unknown): LookupOption[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((row) => {
    if (!row || typeof row !== 'object') return []
    const option = row as { id?: unknown; name?: unknown }
    if ((typeof option.id !== 'number' && typeof option.id !== 'string') || !String(option.name || '').trim()) return []
    return [{ id: option.id, name: String(option.name).trim() }]
  })
}

const brandKey = (value: unknown): string => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

// The picker's page: 30 rows (was 8, which hid "Hourglass Blush Palette Evil
// Eye" at rank 9 of 13 for "Blush Palette", G37 defect 1), with the total
// and a "more" control for the rest.
const CANDIDATE_PAGE_SIZE = 30

function productMatchesBrand(product: ProductCandidate, brand: string): boolean {
  const wanted = brandKey(brand)
  if (!wanted) return true
  const listed = Array.isArray(product.brands) ? product.brands : []
  return [product.brand, ...listed].flatMap((value) => String(value ?? '').split(',')).some((value) => brandKey(value) === wanted)
}

// Draft storage must not carry inline images; without a host uploader they are dropped.
function withoutInlineImages(payload: Record<string, unknown>): Record<string, unknown> {
  const isInline = (value: unknown) => typeof value === 'string' && value.startsWith('data:')
  const gallery = Array.isArray(payload.image_gallery) ? payload.image_gallery.filter((entry) => !isInline(entry)) : payload.image_gallery
  return { ...payload, image_gallery: gallery, image_path: isInline(payload.image_path) ? (Array.isArray(gallery) ? gallery[0] || null : null) : payload.image_path }
}

const priceText = (value: unknown): string => (value == null || String(value).trim() === '' ? '' : String(Number(value)))
/** 0 is how a product without a wholesale price is stored. */
const wholesaleText = (value: unknown): string => (Number(value) > 0 ? priceText(value) : '')
const freeText = (line: Pick<StockSessionLine, 'freeQuantity'>): string => (line.freeQuantity > 0 ? String(line.freeQuantity) : '')
const wholeUnits = (value: string): number => { const units = Math.floor(Number(value)); return Number.isSafeInteger(units) && units > 0 ? units : 0 }

export default function FastStockInModal({
  branchOptions, receivingBranchOptions = branchOptions, defaultBranchId, tr, notify, onClose, onDone, onMinimize, initialHeader, initialMode, lockMode,
  exchangeRate: exchangeRateOverride, initialProduct, oneProduct = false, initialLines, onPrepareProduct, brandOptions, canCreateProducts, legacyDraft,
}: FastStockInModalProps) {
  useVisualViewportInset()
  const app = useApp() as { user: any; exchangeRate: number; usdSymbol: string; khrSymbol: string }
  const { user, usdSymbol, khrSymbol } = app
  // The owner this session writes for, fixed when it opens. Same-user churn (a
  // session reset, a permission or profile rewrite, a reconnect) keeps it.
  const [receivingIdentity] = useState(captureActorWriteIdentity)
  const exchangeRate = exchangeRateOverride ?? app.exchangeRate
  const canViewCosts = canViewAcquisitionCosts(user)
  const canEditCosts = canEditAcquisitionCosts(user)
  const permissions = effectivePermissions(user)
  const canEditPrice = permissions.getPermissionTier('products') === 'full' && permissions.can('products', 'edit') && permissions.can('products', 'price')
  const canReceive = permissions.can('inventory', 'adjust')
  const canFree = canReceive && canEditCosts
  // Such a person adds units to a received date that exists; a new delivery, with its cost, is entered by someone else.
  const addsWithoutCost = canReceive && !canEditCosts
  const canCreate = (canCreateProducts ?? true) && permissions.can('products', 'add')
  const canEditReasons = permissions.can('inventory', 'edit_reasons')
  const packLookup = (key: string): string | undefined => tr(key, '') || undefined
  const fastStockInDraftKey = useRef(scopedWorkDraftKey('fast_stockin')).current
  const fallbackBranchId = String(initialHeader?.branchId || (defaultBranchId != null && defaultBranchId !== '' ? defaultBranchId : (branchOptions[0]?.value || '')))

  const entryFor = (product: ProductCandidate, mode: StockMode): Partial<StockSessionDraft> => {
    const cost = catalogCostOf(product)
    return {
      query: String(product.name || ''), picked: product, quantity: mode === 'set' ? '' : '1',
      unitCost: canViewCosts && cost != null ? String(cost) : '', sellingPrice: priceText(product.selling_price_usd), wholesalePrice: wholesaleText(product.wholesale_price_usd), freeUnits: '',
      expiryDate: '', batchChoice: mode === 'add' ? 'new' : 'none', createPayload: null, createRequestId: '', scannedBarcode: '',
    }
  }

  const emptyEntry = (mode: StockMode): Partial<StockSessionDraft> => ({
    query: '', picked: null, quantity: mode === 'set' ? '' : '1', unitCost: '', sellingPrice: '', wholesalePrice: '', freeUnits: '',
    expiryDate: '', batchChoice: mode === 'add' ? 'new' : 'none', createPayload: null, createRequestId: '', scannedBarcode: '',
  })

  // Resolved once per mount (S1): the draft, the mode it opens in, and the
  // pristine snapshot, all from the same resolution.
  const initRef = useRef<{ draft: StockSessionDraft; pristine: StockSessionDraft; legacyBlocked: string; submissions: ReceivingSubmissions } | null>(null)
  if (initRef.current === null) {
    const mintLineId = () => createClientRequestId('stockline')
    const seed = (mode: StockMode, sessionId: number) => emptyStockSessionDraft({
      sessionId, mode, branchId: fallbackBranchId, receivedDate: initialHeader?.receivedDate || todayStr(),
      supplier: initialHeader?.supplier, paymentStatus: initialHeader?.paymentStatus, creditDueDate: initialHeader?.creditDueDate,
    })
    let stored: StockSessionDraft | null = null
    let rewrite = false
    let legacyBlocked = ''
    let legacyConverted = false
    let storedRaw: unknown = null
    if (legacyDraft) {
      const converted = convertLegacyStockDraft(legacyDraft, mintLineId)
      if (converted.draft) { stored = converted.draft; rewrite = true; legacyConverted = true } else legacyBlocked = converted.blocked
    }
    if (!stored) {
      const raw = readWorkDraft<unknown>(fastStockInDraftKey)?.data
      storedRaw = raw
      const rawLines = raw && typeof raw === 'object' ? (raw as { lines?: unknown }).lines : null
      stored = normalizeStockSessionDraft(raw, mintLineId)
      // Items in another mode are another session's work and never open here. A draft with no Items is only shared details
      // (supplier, payment, due date, brand) and an entry row: openingDraft below converts it and keeps the details.
      if (lockMode && stored && stored.lines.some((line) => line.mode !== lockMode)) stored = null
      // Ids minted for an older draft are written back now, not by the debounced autosave.
      rewrite = Array.isArray(rawLines) && rawLines.some((line) => !line || typeof line !== 'object' || !(line as { requestId?: unknown }).requestId)
    }
    const openingMode = lockMode ?? initialMode
    let opened = stored ? openingDraft(stored, openingMode) : seed(resolveOpeningMode(null, openingMode), Date.now())
    if (!opened.branchId) opened = { ...opened, branchId: fallbackBranchId }
    let pristine = seed(opened.mode, opened.sessionId)
    if (initialLines?.length && !opened.lines.length) {
      const lines: StockSessionLine[] = initialLines.map((entry, index) => {
        const mode = lockMode ?? (entry.mode || opened.mode)
        const cost = catalogCostOf(entry.product)
        return {
          key: `${entry.product.id}-${Date.now()}-${index}`, requestId: entry.requestId && /^[A-Za-z0-9_-]{8,120}$/.test(entry.requestId) ? entry.requestId : mintLineId(), product: entry.product,
          productName: String(entry.product.name || `#${entry.product.id}`), mode, quantity: Math.max(0, Math.floor(Number(entry.quantity) || 0)),
          freeQuantity: 0, unitCost: mode === 'add' && canViewCosts && cost != null ? String(cost) : '',
          sellingPrice: mode === 'add' ? priceText(entry.product.selling_price_usd) : '', wholesalePrice: mode === 'add' ? wholesaleText(entry.product.wholesale_price_usd) : '', freeGoods: false, expiryDate: '',
          batchChoice: entry.batchId != null && Number(entry.batchId) > 0 ? Number(entry.batchId) : (mode === 'add' ? 'new' : 'none'),
          batchLabel: '', ...(mode === 'set' && entry.batchId != null ? { setScope: 'lot' as const } : {}),
          ...(mode === 'add' && addsWithoutCost ? { quantityOnly: true as const, unitCost: '', sellingPrice: '', wholesalePrice: '' } : {}),
          savedReason: mode === 'add' ? '' : String(entry.savedReason || ''), reason: String(entry.reason || ''), conditionTag: '', createdProduct: false, status: 'queued', detail: '',
        }
      })
      opened = { ...opened, lines }
      pristine = { ...pristine, lines }
      rewrite = true
    }
    if (initialProduct) {
      opened = { ...opened, ...entryFor(initialProduct, opened.mode), editingKey: '' }
      if (!stored) pristine = { ...pristine, ...entryFor(initialProduct, opened.mode) }
    }
    const submissions = restoreReceivingSubmissions(storedRaw, opened.lines)
    overlayReceivingProductAttempts(user?.id, submissions, opened.lines)
    if (rewrite) writeWorkDraft(fastStockInDraftKey, { ...opened, receivingSubmissions: submissions })
    // The work now lives in the session draft, so the retired surface's copy goes.
    // A blocked conversion keeps it: it is the evidence of an unknown outcome.
    if (legacyDraft && legacyConverted) {
      if (legacyDraft.kind === 'stock_adjust') {
        const productId = (legacyDraft.data as { product?: { id?: unknown } } | null)?.product?.id
        discardStockAdjustDraft(stockAdjustDraftKey(productId), user?.id ?? user?.username ?? null)
      } else {
        clearWorkDraft(scopedWorkDraftKey('create_products_session'))
      }
    }
    initRef.current = { draft: opened, pristine, legacyBlocked, submissions }
  }
  const init = initRef.current
  const submissionsRef = useRef(init.submissions)
  const destinationRef = useRef({ branchId: init.draft.branchId, options: receivingBranchOptions })

  // A session that already holds items is shown as it is.
  const [alone, setAlone] = useState(() => oneProduct && Boolean(initialProduct) && !init.draft.lines.length)

  // ---- shared (applies to every line) ----
  const [mode, setModeState] = useState<StockMode>(init.draft.mode)
  const [step, setStep] = useState<StockSessionStep>(init.draft.step)
  const [brand, setBrand] = useState(init.draft.brand)
  const [branchId, setBranchId] = useState(init.draft.branchId)
  destinationRef.current = { branchId, options: receivingBranchOptions }
  const [receivedDate, setReceivedDate] = useState(init.draft.receivedDate)
  const [supplier, setSupplier] = useState<SupplierChoice>(init.draft.supplier)
  const [paymentStatus, setPaymentStatus] = useState(init.draft.paymentStatus)
  const [creditDueDate, setCreditDueDate] = useState(init.draft.creditDueDate)
  const [paidAmount, setPaidAmount] = useState(init.draft.paidAmount)
  const [createdProductIds, setCreatedProductIds] = useState<string[]>(init.draft.createdProductIds)

  // ---- entry row ----
  const [query, setQuery] = useState(init.draft.query)
  const [picked, setPicked] = useState<ProductCandidate | null>(init.draft.picked)
  const [quantity, setQuantity] = useState(init.draft.quantity)
  const [protectedUnitCost, setProtectedUnitCost] = useState(init.draft.unitCost)
  const costEntry = useProtectedCostEntry(user?.id, picked?.id, canViewCosts, canEditCosts)
  const unitCost = String(costEntry.value('unitCost', protectedUnitCost, ''))
  const setUnitCost = (next: string) => { costEntry.write('unitCost', next); setProtectedUnitCost(next) }
  const [sellingPrice, setSellingPrice] = useState(init.draft.sellingPrice)
  const [wholesalePrice, setWholesalePrice] = useState(init.draft.wholesalePrice)
  const [freeUnits, setFreeUnits] = useState(init.draft.freeUnits)
  const [expiryDate, setExpiryDate] = useState(init.draft.expiryDate)
  // Add: sticky across lines, typed once. Remove and Set: this line's own Reason and Note, empty again for the next one (one tap takes the line above).
  const [reason, setReason] = useState(init.draft.reason)
  const [savedReason, setSavedReason] = useState(init.draft.savedReason)
  const [kindRefusals, setKindRefusals] = useState(0)
  const [conditionTag, setConditionTag] = useState(init.draft.conditionTag)
  const [batchChoice, setBatchChoice] = useState<LotChoice>(init.draft.batchChoice)
  const [createPayload, setCreatePayload] = useState<Record<string, unknown> | null>(init.draft.createPayload)
  const [createRequestId, setCreateRequestId] = useState(init.draft.createRequestId)
  // Only set by a camera/scan-button result.
  const [scannedBarcode, setScannedBarcode] = useState(init.draft.scannedBarcode)
  const [addAttempted, setAddAttempted] = useState(false)
  const { reasons: savedReasons, reload: reloadReasons } = useSavedStockReasonCatalog('adjust')

  // ---- the session's lines ----
  const [received, setReceived] = useState<StockSessionLine[]>(init.draft.lines)
  const [editingKey, setEditingKey] = useState(init.draft.editingKey || '')
  const [freeEditKey, setFreeEditKey] = useState('')
  const [linesInvalidKey, setLinesInvalidKey] = useState('')
  const [supplierRefused, setSupplierRefused] = useState(false)
  const [saving, setSaving] = useState(false)
  const [signInChanged, setSignInChanged] = useState(false)

  // ---- transient ----
  const [candidates, setCandidates] = useState<ProductCandidate[]>([])
  const [candidateTotal, setCandidateTotal] = useState(0)
  const [candidatePage, setCandidatePage] = useState(1)
  const [candidateMoreBusy, setCandidateMoreBusy] = useState(false)
  const [searchCompleteFor, setSearchCompleteFor] = useState('')
  const [selectedGroup, setSelectedGroup] = useState<ProductGroup | null>(null)
  const [batchOptions, setBatchOptions] = useState<ProductBatch[]>([])
  const [lotsLoadedFor, setLotsLoadedFor] = useState('')
  // Bumped to read the received dates of the same product again.
  const [lotsRound, setLotsRound] = useState(0)
  const [lotsFailed, setLotsFailed] = useState(false)
  const [createForm, setCreateForm] = useState<{ name: string; barcode: string } | null>(null)
  const [createCategories, setCreateCategories] = useState<LookupOption[]>([])
  const [createUnits, setCreateUnits] = useState<LookupOption[]>([])
  const [reasonsOpen, setReasonsOpen] = useState(false)
  const [fallbackBrands, setFallbackBrands] = useState<string[] | null>(null)
  const brandsRequestedRef = useRef(false)
  const sheetBatchRef = useRef<number | null>(null)
  // Set by editLine and restore: re-applied once that product's lots have loaded.
  const pendingBatchRestoreRef = useRef<LotChoice | null>(init.draft.picked ? init.draft.batchChoice : null)
  const searchSeqRef = useRef(0)
  const sessionIdRef = useRef(init.draft.sessionId)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const focusSearch = () => { if (hasFinePointer()) searchInputRef.current?.focus() }
  // Clearing the entry row (a scan, the X, an added line) brings the search box back, and it takes focus in the very
  // commit that mounts it: this request is a counter, answered by the layout effect below. A zero-delay timer did the
  // same job a task later, so the box could be on screen, holding the scanned code, with focus still on the Qty field
  // it came from; how long that lasted depended on the page's task queue, not on anything the person did.
  const [searchFocusRequest, setSearchFocusRequest] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { if (searchFocusRequest > 0) focusSearch() }, [searchFocusRequest])
  const parentPanelRef = useRef<HTMLDivElement | null>(null)

  const productIdNumber = Number(picked?.id) > 0 ? Number(picked?.id) : 0
  const lotsKey = productIdNumber && Number(branchId) > 0 ? `${productIdNumber}:${Number(branchId)}` : ''
  const lotsReady = !lotsKey || lotsLoadedFor === lotsKey
  const quantityOnly = mode === 'add' && addsWithoutCost
  // Which received date a line starts on: such an Add names one that exists, chosen as a Set chooses it.
  const lotModeFor = (next: StockMode): StockMode => (next === 'add' && addsWithoutCost ? 'set' : next)
  // Before the first item there is nothing to pay for either.
  const steps = sessionSteps(quantityOnly && !received.length ? 'set' : mode, received)
  const pendingLines = received.filter((line) => line.status !== 'saved')
  overlayReceivingProductAttempts(user?.id, submissionsRef.current, received)
  const detailsLocked = receivingDetailsLocked(submissionsRef.current, received)
  const editedLine = editingKey ? received.find((line) => line.key === editingKey) : undefined
  // Beside sent lines only one that the server let go again (stockRuleAsk) can be open in the row, and that one may be changed.
  const entryLocked = detailsLocked && !(editedLine && !receivingDetailsLocked(submissionsRef.current, [editedLine]))
  const submissionLockCode = pendingLines.map(line => productCreationRefusal(submissionsRef.current, line)).find(Boolean) || 'receiving_submission_locked'
  // Nothing is said about the branch before the branches are read: an empty list is not an inactive branch.
  const branchesRead = branchOptions.length > 0 || receivingBranchOptions.length > 0
  const destinationInvalid = branchesRead && ((mode === 'add' && !activeReceivingDestination(branchId, receivingBranchOptions))
    || receivingDestinationRefusal(branchId, receivingBranchOptions, pendingLines, submissionsRef.current) === 'receiving_branch_inactive')
  const destinationError = (lines: readonly StockSessionLine[]) => {
    overlayReceivingProductAttempts(user?.id, submissionsRef.current, lines)
    return receivingDestinationRefusal(destinationRef.current.branchId, destinationRef.current.options, lines, submissionsRef.current)
  }
  const refuseDestination = (lines: readonly StockSessionLine[]): boolean => {
    const code = destinationError(lines)
    if (!code) return false
    notify(stockFailureText({ code }, tr, tr('failed', 'Failed')), 'error')
    setStep('items')
    return true
  }
  const changeBranch = (next: string) => {
    if (detailsLocked || saving) return
    if (mode === 'add' && !activeReceivingDestination(next, receivingBranchOptions)) return
    setBranchId(next)
  }
  // Opened before the branches were read: it takes the one it would have opened with.
  useEffect(() => {
    if (branchId || !receivingBranchOptions.length) return
    const first = receivingBranchOptions.find((option) => String(option.value) === String(defaultBranchId ?? '')) || receivingBranchOptions[0]
    init.pristine = { ...init.pristine, branchId: String(first.value) }
    setBranchId(String(first.value))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId, receivingBranchOptions])
  const currentStep: StockSessionStep = steps.includes(step) && (step === 'items' || pendingLines.length > 0) ? step : 'items'

  const currentDraft = (lines: StockSessionLine[] = received): StockSessionDraft & { receivingSubmissions?: ReceivingSubmissions } => {
    overlayReceivingProductAttempts(user?.id, submissionsRef.current, lines)
    return {
      version: 2, sessionId: sessionIdRef.current, mode, step: currentStep, brand, branchId, receivedDate, supplier,
      paymentStatus, creditDueDate, paidAmount, query, picked, quantity, unitCost: protectedUnitCost,
      sellingPrice, wholesalePrice, freeUnits, expiryDate, savedReason, reason, conditionTag, batchChoice, createPayload, createRequestId, scannedBarcode,
      createdProductIds, lines, ...(editingKey && picked ? { editingKey } : {}),
      ...(receivingDetailsLocked(submissionsRef.current, lines) || Object.keys(submissionsRef.current.products).length ? { receivingSubmissions: retainReceivingSubmissions(submissionsRef.current, lines) } : {}),
    }
  }

  // Keystrokes ride the debounced autosave. No dirtyWork registration: with the
  // draft persisting, leaving is safe -- everything is here on reopen. The key is
  // the opening owner's: while the owner differs nothing new is scheduled, but a
  // write already pending (made while it was current) is kept -- only unmount
  // cancels it. The app's user changing (the bootstrap after a refresh) re-checks.
  const autosaveCancelRef = useRef<() => void>(() => {})
  useEffect(() => {
    const current = isActorWriteIdentityCurrent(receivingIdentity)
    setSignInChanged(!current)
    if (current) autosaveCancelRef.current = scheduleWorkDraftWrite<StockSessionDraft>(fastStockInDraftKey, currentDraft())
  },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, currentStep, brand, branchId, receivedDate, supplier, paymentStatus, creditDueDate, paidAmount, query, picked, quantity, protectedUnitCost, sellingPrice, wholesalePrice, freeUnits, expiryDate, savedReason, reason, conditionTag, batchChoice, createPayload, createRequestId, scannedBarcode, createdProductIds, received, user])
  useEffect(() => () => autosaveCancelRef.current(), [])

  // A locked session (another tab signed in or out) shows the message; the same
  // owner confirmed again clears it. The notice can fire inside another
  // component's render, so the state update waits for a microtask.
  useEffect(() => subscribeActorSessionQuarantine(() => {
    queueMicrotask(() => setSignInChanged(!isActorWriteIdentityCurrent(receivingIdentity)))
  }), [receivingIdentity])

  // Facts (a queued line's id, a committed line's status, a created product id)
  // are written synchronously, before React renders them.
  const persistSessionDraft = (lines: StockSessionLine[] = received) => {
    writeWorkDraft<StockSessionDraft>(fastStockInDraftKey, currentDraft(lines))
  }
  const persistSubmissionDraft = (lines: StockSessionLine[] = received) => {
    const draft = currentDraft(lines)
    writeWorkDraft(fastStockInDraftKey, draft)
    if (JSON.stringify(readWorkDraft(fastStockInDraftKey)?.data) !== JSON.stringify(draft)) {
      const code = 'receiving_submission_not_saved'
      throw Object.assign(new Error(stockFailureText({ code }, tr, '')), { code })
    }
  }

  useEffect(() => {
    if (init.legacyBlocked === 'submission_unknown') notify(tr('stock_request_partially_applied', 'Stock was recorded but the request did not finish. Check the Stock Change ledger, then remove this line.'), 'error')
    else if (init.legacyBlocked) notify(tr('failed', 'Failed'), 'error')
    if (!init.draft.picked) window.setTimeout(focusSearch, 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ---- product search ----
  // G37: the text is matched on this device by the shared search core and
  // the ranked ids are hydrated here (prices, stock, families stay
  // server-side); until the index is ready the server text search answers.
  const searchIndexGeneration = useProductSearchIndex()
  const candidateRequest = (text: string, page: number) => ({
    ...productSearchSendParams(text),
    page,
    pageSize: CANDIDATE_PAGE_SIZE,
    ...(brand.trim() ? { brand: brand.trim() } : {}),
  })
  useEffect(() => {
    const text = query.trim()
    setSearchCompleteFor('')
    if (picked || selectedGroup || text.length < 2) { setCandidates([]); setCandidateTotal(0); return }
    const seq = ++searchSeqRef.current
    const timer = window.setTimeout(async () => {
      try {
        const payload = await searchProducts({ ...candidateRequest(text, 1), surface: 'inventory' }) as { items?: ProductCandidate[]; total?: unknown }
        if (seq !== searchSeqRef.current) return
        const items = Array.isArray(payload?.items) ? payload.items : []
        setCandidates(items)
        setCandidatePage(1)
        setCandidateTotal(Number(payload?.total ?? items.length) || items.length)
        setSearchCompleteFor(text)
      } catch { /* suggestions only -- typing again retries */ }
    }, productSearchDelay(text, 200))
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, picked, selectedGroup, brand, searchIndexGeneration])

  const loadMoreCandidates = async () => {
    const text = query.trim()
    if (candidateMoreBusy || !text) return
    const seq = searchSeqRef.current
    setCandidateMoreBusy(true)
    try {
      const payload = await searchProducts({ ...candidateRequest(text, candidatePage + 1), surface: 'inventory' }) as { items?: ProductCandidate[]; total?: unknown }
      if (seq !== searchSeqRef.current) return
      const items = Array.isArray(payload?.items) ? payload.items : []
      setCandidates((current) => {
        const seen = new Set(current.map((row) => row.id))
        return [...current, ...items.filter((row) => !seen.has(row.id))]
      })
      setCandidatePage((page) => page + 1)
      if (payload?.total != null) setCandidateTotal(Number(payload.total) || 0)
    } catch { /* the control stays; pressing it again retries */ } finally {
      setCandidateMoreBusy(false)
    }
  }

  const visibleCandidates = useMemo(() => candidates.filter((candidate) => productMatchesBrand(candidate, brand)), [candidates, brand])
  const productsById = useMemo(() => new Map<unknown, ProductRecord>(visibleCandidates.map((product) => [product.id, product as ProductRecord])), [visibleCandidates])
  const candidateGroups = useMemo(() => buildProductGroups(visibleCandidates, productsById, { preserveInputOrder: true }), [visibleCandidates, productsById])
  const selectedGroupChoices = useMemo(
    () => (selectedGroup ? (selectedGroup.sellableItems.length ? selectedGroup.sellableItems : selectedGroup.items) : []),
    [selectedGroup],
  )

  useEffect(() => {
    const panel = parentPanelRef.current
    if (!panel || (!selectedGroup && !reasonsOpen)) return
    panel.setAttribute('inert', '')
    panel.setAttribute('aria-hidden', 'true')
    return () => { panel.removeAttribute('inert'); panel.removeAttribute('aria-hidden') }
  }, [selectedGroup, reasonsOpen])

  useEffect(() => {
    if (!selectedGroup) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      closeCandidateOptions()
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  })

  // A new received date carries a cost: on a higher Set it is offered only to a person who may add stock with cost (the server's rule too).
  const newDateOffered = (mode === 'add' && !addsWithoutCost) || (mode === 'set' && canReceive && canEditCosts)

  // ---- received dates (lots) of the picked product at the session branch ----
  useEffect(() => {
    if (!lotsKey) { setBatchOptions([]); setLotsFailed(false); setLotsLoadedFor(''); return }
    let cancelled = false
    getProductBatches(productIdNumber, Number(branchId), false)
      .then((res) => {
        if (cancelled) return
        const lots = res?.batches || []
        setBatchOptions(lots)
        setLotsFailed(false)
        setLotsLoadedFor(lotsKey)
        const restore = pendingBatchRestoreRef.current
        pendingBatchRestoreRef.current = null
        const choices = sessionLotChoices(mode, lots, supplier)
        if (typeof restore === 'number' && choices.some((lot) => Number(lot.id) === restore)) setBatchChoice(restore)
        else if (restore === 'new' && newDateOffered) setBatchChoice('new')
        else setBatchChoice(defaultLotChoice({ mode: lotModeFor(mode), choices, sheetBatchId: sheetBatchRef.current, sharedDate: receivedDate }))
        sheetBatchRef.current = null
      })
      .catch((error: unknown) => {
        // A failed read must never read as "this product has no lots".
        if (cancelled) return
        console.error('[FastStockInModal] batch options load failed:', error)
        setBatchOptions([])
        setLotsFailed(true)
        setLotsLoadedFor(lotsKey)
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lotsKey, lotsRound])

  const lotChoices = useMemo(() => sessionLotChoices(mode, batchOptions, supplier), [mode, batchOptions, supplier])
  // The shared Supplier narrows Remove/Set lots; a lot it filters out is not kept.
  useEffect(() => {
    if (!lotsReady || !lotsKey || mode === 'add') return
    const valid = typeof batchChoice === 'number' ? lotChoices.some((lot) => Number(lot.id) === batchChoice)
      : batchChoice === 'new' ? newDateOffered : !lotChoices.length
    if (!valid) setBatchChoice(defaultLotChoice({ mode, choices: lotChoices, sharedDate: receivedDate }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lotChoices, lotsReady])

  useEffect(() => {
    if (!createForm) return
    let cancelled = false
    void import('../../api/lookupTransport.ts').then(({ getCategories, getUnits }) => Promise.all([getCategories(), getUnits()]))
      .then(([categories, units]) => {
        if (cancelled) return
        setCreateCategories(normalizeLookupOptions(categories))
        setCreateUnits(normalizeLookupOptions(units))
      })
      .catch(() => { /* ProductForm keeps its own unit fallback */ })
    return () => { cancelled = true }
  }, [createForm])

  const ensureBrands = () => {
    if (brandOptions || brandsRequestedRef.current) return
    brandsRequestedRef.current = true
    void getProductFilters({})
      .then((payload) => {
        const rows = (payload as { brands?: unknown[] } | null)?.brands
        setFallbackBrands(Array.isArray(rows) ? rows.map((value) => String(value || '').trim()).filter(Boolean) : [])
      })
      .catch(() => { brandsRequestedRef.current = false })
  }

  // ---- entry row ----
  const branchQuantity = picked ? adjustBranchQuantity(picked.branch_stock, branchId, picked.stock_quantity) : 0
  const chosenLot = typeof batchChoice === 'number' ? batchOptions.find((lot) => Number(lot.id) === batchChoice) || null : null
  // A Set also sees and sets the damaged pieces; a change of that figure is a step before the Set (utils/heldStock.ts), and the preview reads the stock after it.
  const held = useHeldStock({ active: mode === 'set', productId: productIdNumber, branchId, lotId: chosenLot ? Number(chosenLot.id) : null, lotQuantity: Number(chosenLot?.quantity) || 0 })
  const heldPlan = held.plan && !held.plan.problem && held.plan.steps.length ? held.plan : null
  const afterHeld = (lot: { id?: unknown; quantity?: unknown }) => (Number(lot.quantity) || 0) + (heldPlan?.lotShifts.get(Number(lot.id)) || 0)
  const setPreview = mode === 'set' && chosenLot ? scopedSetPreviewForLot(quantity, { ...chosenLot, quantity: afterHeld(chosenLot) }, branchQuantity + (heldPlan?.branchShift || 0),
    heldPlan ? batchOptions.map((lot) => ({ ...lot, quantity: afterHeld(lot) })) : batchOptions) : null
  // Loss rule (24 Sep): only a Set that LOWERS the received date may be tagged.
  const setLowers = Boolean(setPreview?.valid && setPreview.delta < 0)
  // With the damaged figure changed, that figure says what is kept apart: the Set itself carries no condition.
  const entryTag = mode === 'set' && (!setLowers || heldPlan) ? '' : conditionTag
  // Reason and Note for this line. A Set without a figure, or before its received dates are here, shows the Note, which every changed figure needs.
  const entryAsks = !picked ? null : withServerAsk(mode === 'set' && (quantity.trim() === '' || !lotsReady) ? 'note'
    : stockKindNoteAsks({ mode, ...(setPreview?.asks ?? { from: branchQuantity, to: Number(quantity) }), conditionTag: entryTag }), heldPlan ? ['note', ...(editedLine?.asked || [])] : editedLine?.asked)
  const kindRefusal = stockKindNoteRefusal({ reason: savedReason, note: reason }, entryAsks)
  const lineAbove = received.find((line) => line.key !== editingKey)
  const duplicateRows = useMemo(() => received.map((line) => ({ ...line, name: line.productName, barcode: line.product.barcode })), [received])

  // A new product by such a person is the product alone: nothing about units, a date or a cost is asked.
  const productOnly = quantityOnly && Boolean(createPayload)
  let refusal: LineEntryRefusal | null = lineEntryRefusal({
    mode, hasProduct: Boolean(picked), branchId, quantity, unitCost, supplierName: supplier.supplierName,
    lotChoice: batchChoice, lot: chosenLot, canReceive, canEditCosts, branchQuantity,
  })
  if (productOnly && Number(branchId) > 0) refusal = null
  // No date to put units on: say who can enter one.
  const noDateForUnits = quantityOnly && !productOnly && Boolean(picked) && !lotsFailed && lotsReady && !lotChoices.length
  if (noDateForUnits) refusal = { key: 'stock_add_no_date', fallback: 'No received date here, so a person who can edit costs must enter it.', field: 'lot' }
  if (quantityOnly && picked && lotsKey && !lotsReady) refusal = null
  if (!refusal && picked && lotsKey && !lotsReady) refusal = { key: 'loading', fallback: 'Loading...', field: 'lot' }
  if (!refusal && picked && lotsKey && lotsFailed) refusal = { key: 'batches_load_failed', fallback: 'Could not load received dates.', field: 'lot' }
  if (!refusal && picked && mode === 'set' && batchChoice === 'none' && Number(quantity) > branchQuantity) {
    // Without a dated lot a Set can only lower the branch; a higher figure needs a date for its units.
    refusal = newDateOffered ? { key: 'stock_date_required', fallback: 'Choose the received date.', field: 'lot' }
      : { key: 'no_batches_for_branch', fallback: 'No received dates for this branch', field: 'lot' }
  }
  if (!refusal && editedLine?.asked?.includes('date') && batchChoice === 'none') refusal = { key: 'stock_date_required', fallback: 'Choose the received date.', field: 'lot' }
  if (!refusal && picked && mode === 'set') {
    const problem = held.plan?.problem
    if (held.waiting) refusal = { key: 'loading', fallback: 'Loading...', field: 'held' }
    else if (held.failed && held.typed) refusal = { key: 'stock_held_failed', fallback: 'Could not load the damaged pieces.', field: 'held' }
    else if (problem) {
      const [key, fallback] = problem.code === 'number' ? ['stock_held_number', '{tag}: enter a whole number.']
        : problem.code === 'choose' ? ['stock_held_choose', '{tag}: choose Thrown away or Back to stock.']
          : ['stock_held_too_many', '{tag}: this date has only {n} to add.']
      refusal = { key, fallback, field: 'held', params: { tag: stockConditionLabel(problem.tag), n: problem.max ?? 0 } }
    }
  }
  const refusalMessage = refusal
    ? (refusal.gate
      ? tr(STOCK_RECEIPT_GATE_KEYS[refusal.gate], STOCK_RECEIPT_GATE_FALLBACKS[refusal.gate])
      : Object.entries(refusal.params || {}).reduce((text, [name, value]) => text.replace(`{${name}}`, String(value)), tr(refusal.key, refusal.fallback)))
    : ''
  // Nothing is red before Add or Next was refused.
  const invalidField = refusal && addAttempted ? refusal.field : null

  // An Add onto an existing date asks the Note, which the rule above asks of no Add.
  const addAsks = quantityOnly && picked && !productOnly ? 'note' as const : null
  const noteRefusal = kindRefusal ?? stockKindNoteRefusal({ reason: savedReason, note: reason }, addAsks)

  // What clearing the row would throw away: typed values, as opposed to what picking the product (or loading the line
  // being edited) filled in. A scan asks this before it clears a picked item.
  const entryHasTypedValues = held.typed || Boolean(picked) && lineEntryHasTypedValues(
    { quantity, unitCost, sellingPrice, wholesalePrice, freeUnits, expiryDate, ...(mode === 'add' && !quantityOnly ? {} : { savedReason, note: reason }), holdsNewProduct: !editedLine && Boolean(createPayload) },
    editedLine
      ? { quantity: String(editedLine.quantity), unitCost: canViewCosts ? editedLine.unitCost : '', sellingPrice: editedLine.sellingPrice, wholesalePrice: editedLine.wholesalePrice, freeUnits: freeText(editedLine), expiryDate: editedLine.expiryDate, ...(mode === 'add' && !quantityOnly ? {} : { savedReason: editedLine.savedReason, note: editedLine.reason }) }
      : picked ? entryFor(picked, mode) : {},
  )

  const clearKindNote = () => { setSavedReason(''); setReason(''); setKindRefusals(0) }
  const resetLine = () => {
    setPicked(null)
    setQuery('')
    setQuantity(mode === 'set' ? '' : '1')
    setUnitCost('')
    setSellingPrice('')
    setWholesalePrice('')
    setFreeUnits('')
    setExpiryDate('')
    setScannedBarcode('')
    setCreatePayload(null)
    setCreateRequestId('')
    setAddAttempted(false)
    if (mode !== 'add' || quantityOnly) clearKindNote()
    held.reset()
    pendingBatchRestoreRef.current = null
    setBatchChoice(mode === 'add' ? 'new' : 'none')
    setSearchFocusRequest((count) => count + 1)
  }

  const applyEntry = (entry: Partial<StockSessionDraft>) => {
    if (entry.picked !== undefined) { setPicked(entry.picked); held.reset() }
    if (entry.query !== undefined) setQuery(entry.query)
    if (entry.quantity !== undefined) setQuantity(entry.quantity)
    if (entry.unitCost !== undefined) setUnitCost(entry.unitCost)
    if (entry.sellingPrice !== undefined) setSellingPrice(entry.sellingPrice)
    if (entry.wholesalePrice !== undefined) setWholesalePrice(entry.wholesalePrice)
    if (entry.freeUnits !== undefined) setFreeUnits(entry.freeUnits)
    if (entry.expiryDate !== undefined) setExpiryDate(entry.expiryDate)
    if (entry.createPayload !== undefined) setCreatePayload(entry.createPayload)
    if (entry.createRequestId !== undefined) setCreateRequestId(entry.createRequestId)
    if (entry.scannedBarcode !== undefined) setScannedBarcode(entry.scannedBarcode)
    setAddAttempted(false)
  }

  function editLine(line: StockSessionLine) {
    if (saving || line.status === 'saved' || line.needsRemoval) return
    if (receivingDetailsLocked(submissionsRef.current, [line])) { notify(stockFailureText({ code: productCreationRefusal(submissionsRef.current, line) || 'receiving_submission_locked' }, tr, ''), 'error'); return }
    setEditingKey(line.key)
    if (line.mode !== mode) setModeState(line.mode)
    applyEntry({
      picked: line.product, query: line.productName, quantity: String(line.quantity),
      unitCost: canViewCosts ? line.unitCost : '',
      sellingPrice: line.sellingPrice, wholesalePrice: line.wholesalePrice ?? '', freeUnits: freeText(line), expiryDate: line.expiryDate, createPayload: line.createPayload || null,
      createRequestId: line.createRequestId || '', scannedBarcode: '',
    })
    setReason(line.reason)
    setSavedReason(line.savedReason)
    // A line stopped at Next opens with what is missing marked.
    setKindRefusals(line.key === linesInvalidKey ? 1 : 0)
    setAddAttempted(line.key === linesInvalidKey)
    setConditionTag(line.conditionTag || '')
    // A damaged step is planned on what the server holds now: a save already tried may have moved it.
    if (line.held) { held.reset(heldEditsOfLine(line.held.steps)); held.refresh(); setLotsLoadedFor(''); setLotsRound((round) => round + 1) }
    // Parked: the lots effect is about to re-key on this product.
    pendingBatchRestoreRef.current = line.batchChoice
    setBatchChoice(line.batchChoice)
    setStep('items')
  }

  const pick = (candidate: ProductCandidate) => {
    const duplicate = findSessionProductDuplicate(duplicateRows, candidate, editingKey)
    if (duplicate) {
      notify(tr('create_products_session_duplicate', 'Duplicate: You added this item already.'), 'error')
      if (duplicate.row.status !== 'saved') editLine(duplicate.row as unknown as StockSessionLine)
      return
    }
    setCandidates([])
    applyEntry(entryFor(candidate, mode))
    // Same product re-picked: the lots are already here, so apply the sheet's date now.
    if (lotsKey && Number(candidate.id) === productIdNumber && lotsReady) {
      setBatchChoice(defaultLotChoice({ mode: lotModeFor(mode), choices: lotChoices, sheetBatchId: sheetBatchRef.current, sharedDate: receivedDate }))
      sheetBatchRef.current = null
    } else {
      setBatchChoice(mode === 'add' ? 'new' : 'none')
    }
  }

  function closeCandidateOptions() {
    setSelectedGroup(null)
    window.setTimeout(focusSearch, 0)
  }

  // S3: the option sheet's branch fills the shared Branch, its received date the line's.
  const pickFromGroup = (candidate: ProductCandidate, selection?: { branchId?: string | null; batch?: { batchId?: number } }) => {
    sheetBatchRef.current = selection?.batch?.batchId != null ? Number(selection.batch.batchId) : null
    if (selection?.branchId != null && String(selection.branchId) !== String(branchId)) changeBranch(String(selection.branchId))
    pick(candidate)
    closeCandidateOptions()
  }

  // One product under the name: its window opens at once. Several: they are chosen from first.
  const openGroup = (key: string) => {
    const group = candidateGroups.find((entry) => entry.key === key)
    if (!group) return
    const choices = group.sellableItems.length ? group.sellableItems : group.items
    if (choices.length === 1) pick(choices[0] as unknown as ProductCandidate)
    else setSelectedGroup(group)
  }

  const changeSupplier = (next: SupplierChoice) => {
    setSupplier(next)
    if (supplierRefused && next.supplierName.trim()) { setSupplierRefused(false); setLinesInvalidKey('') }
  }

  const changeMode = (next: StockMode) => {
    if (lockMode || saving || ownerDiffers || modeSwitchBlocked(received) || next === mode) return
    // The reason of a receipt is not the note of a removal, nor the other way round.
    if (mode === 'add' || next === 'add') clearKindNote()
    setModeState(next)
    setStep('items')
    setQuantity(next === 'set' ? '' : '1')
    setConditionTag('')
    held.reset()
    setAddAttempted(false)
    setEditingKey('')
    if (next !== 'add' && createPayload) resetLine()
    const choices = next === 'add' ? batchOptions : sessionLotChoices(next, batchOptions, supplier)
    setBatchChoice(lotsReady && lotsKey ? defaultLotChoice({ mode: lotModeFor(next), choices, sharedDate: receivedDate }) : (next === 'add' ? 'new' : 'none'))
  }

  const lotLabelFor = (choice: LotChoice): string => {
    if (choice === 'new') return formatBatchReceivedDate(receivedDate) || tr('new_batch', '+ New received date')
    if (choice === 'none') return tr('stock_set_branch_total', 'Branch total')
    const lot = batchOptions.find((entry) => Number(entry.id) === choice)
    return lot ? batchDisplayLabel(lot, tr('batch', 'Received date')) : ''
  }

  const addLine = () => {
    if (saving) return
    if (entryLocked) { notify(stockFailureText({ code: submissionLockCode }, tr, ''), 'error'); return }
    if (refusal || !picked) {
      setAddAttempted(true)
      notify(refusalMessage || tr('fast_stockin_pick_product', 'Pick a product first'), 'error')
      return
    }
    const duplicate = findSessionProductDuplicate(duplicateRows, picked, editingKey)
    if (duplicate) {
      notify(tr('create_products_session_duplicate', 'Duplicate: You added this item already.'), 'error')
      if (duplicate.row.status !== 'saved') editLine(duplicate.row as unknown as StockSessionLine)
      return
    }
    // The fields turn red, say what is missing and take the focus themselves.
    if (noteRefusal) { setKindRefusals((count) => count + 1); return }
    const qty = productOnly ? 0 : Math.floor(Number(quantity.trim() || 0)) || 0
    const editingLine = editingKey ? received.find((line) => line.key === editingKey) : undefined
    const free = mode !== 'add' || quantityOnly ? 0 : canFree ? wholeUnits(freeUnits) : editingLine?.freeQuantity || 0
    // Kept on a Qty 0 item too: its free row shows it; the wire sends 0 (lineWireUnitCost).
    const receives = mode === 'add' && !quantityOnly
    const lineCost = receives || (mode === 'set' && batchChoice === 'new') ? unitCost.trim() : ''
    const linePrice = receives ? sellingPrice.trim() : '', lineWholesale = receives ? wholesalePrice.trim() : ''
    // A product made in this session is created with the price and cost the line shows.
    // The product alone keeps the form's own prices: this row shows none.
    const heldPayload = productOnly ? createPayload : createPayload ? {
      ...createPayload,
      ...(linePrice !== '' ? { selling_price_usd: Number(linePrice) } : {}),
      ...(lineWholesale !== '' || createPayload.wholesale_price_usd ? { wholesale_price_usd: Number(lineWholesale) } : {}),
      ...(canEditCosts && lineCost !== '' && qty > 0 ? { cost_price_usd: Number(lineCost) } : {}),
    } : null
    const product: ProductCandidate = !heldPayload ? picked : { ...picked,
      ...(linePrice !== '' ? { selling_price_usd: Number(linePrice) } : {}), ...(lineWholesale !== '' ? { wholesale_price_usd: Number(lineWholesale) } : {}) }
    const next: StockSessionLine = {
      key: editingKey || `${picked.id || 'new'}-${Date.now()}`,
      requestId: (editingKey ? received.find((line) => line.key === editingKey)?.requestId : '') || createClientRequestId('stockline'),
      product,
      productName: String(picked.name || `#${picked.id}`),
      mode,
      quantity: qty,
      freeQuantity: free,
      unitCost: lineCost,
      sellingPrice: linePrice,
      wholesalePrice: lineWholesale,
      freeGoods: false,
      expiryDate: receives ? expiryDate : '',
      ...(quantityOnly ? { quantityOnly: true as const } : {}),
      batchChoice,
      batchLabel: lotLabelFor(batchChoice),
      ...(productOnly ? { batchChoice: 'none' as const, batchLabel: '' } : {}),
      ...(mode === 'add' && String(chosenLot?.supplier_name || '').trim() ? { lotSupplierName: String(chosenLot?.supplier_name).trim() } : {}),
      ...(mode === 'add' && chosenLot?.source_known === false ? { lotSourceKnown: false } : {}),
      ...(mode === 'set' && chosenLot ? { setScope: 'lot' as const } : {}),
      ...(mode !== 'add' && chosenLot ? { expectedLotQuantity: afterHeld(chosenLot), datesQuantity: setPreview?.datesQuantity } : {}),
      ...(heldPlan && chosenLot ? { held: { steps: heldPlan.steps, lotBefore: Number(chosenLot.quantity) || 0, branchShift: heldPlan.branchShift } } : {}),
      savedReason: entryAsks === 'reason-note' ? savedReason : '',
      reason: reason.trim(),
      conditionTag: entryTag,
      createdProduct: Boolean(heldPayload) || createdProductIds.includes(String(picked.id)),
      ...(heldPayload ? { createPayload: heldPayload, createRequestId } : {}),
      ...(editingLine?.asked ? { asked: editingLine.asked } : {}),
      status: 'queued',
      detail: '',
    }
    const nextLines = editingKey ? received.map((line) => (line.key === editingKey ? next : line)) : [next, ...received]
    persistSessionDraft(nextLines)
    setReceived(nextLines)
    setEditingKey('')
    setLinesInvalidKey('')
    if (alone) goOnRef.current = true
    // A Qty 0 item is all free: its free row opens for the quantity.
    if (mode === 'add' && canReceive && qty === 0 && free === 0 && !heldPayload) setFreeEditKey(next.key)
    resetLine()
  }

  const setLineFree = (key: string, value: string) => {
    if (detailsLocked) return
    const nextLines = setLineFreeQuantity(received, key, value)
    persistSessionDraft(nextLines)
    setReceived(nextLines)
    if (linesInvalidKey === key) setLinesInvalidKey('')
  }

  const removeLine = (key: string) => {
    if (saving) return
    const nextLines = received.filter((line) => line.key !== key)
    submissionsRef.current = retainReceivingSubmissions(submissionsRef.current, nextLines)
    persistSessionDraft(nextLines)
    setReceived(nextLines)
    if (editingKey === key) { setEditingKey(''); resetLine() }
  }

  // ---- quantity-only lines: the branch figure is read again ----
  const receivedRef = useRef(received)
  receivedRef.current = received
  const persistRef = useRef(persistSessionDraft)
  persistRef.current = persistSessionDraft
  const lookRef = useRef(0)
  const openedRef = useRef(false)
  const shownRef = useRef(true)
  useEffect(() => { shownRef.current = true; return () => { shownRef.current = false } }, [])
  /** The lines as they stand now, each changed one marked, and the lines without an answer; null when nothing could be read. No such line, no read. */
  const lookAtStock = async (): Promise<ReturnType<typeof markStockChanged> | null> => {
    const targets = linesToLookAt(receivedRef.current)
    if (!targets.length) return { lines: receivedRef.current, unread: [] }
    const look = ++lookRef.current
    try {
      const { getProductsByIds } = await import('../../api/productReadTransport.ts')
      // The stamp keeps an answer read earlier from standing in for this one.
      const answer = await getProductsByIds(targets.map((line) => line.product.id), { surface: 'inventory', include: 'branch_stock', stock_check: Date.now() }) as { items?: ProductCandidate[] } | null
      if (look !== lookRef.current || !shownRef.current || !isActorWriteIdentityCurrent(receivingIdentity)) return null
      const looked = markStockChanged(receivedRef.current, destinationRef.current.branchId, answer?.items || [])
      if (looked.lines !== receivedRef.current) {
        receivedRef.current = looked.lines
        persistRef.current(looked.lines)
        setReceived(looked.lines)
      }
      return looked
    } catch (error) {
      console.error('[FastStockInModal] stock figures not read:', error)
      return null
    }
  }
  const stockChangedText = (line: StockSessionLine): string => tr('stock_changed_since_entry', 'Stock changed from {from} to {to} after you entered this: confirm the line or remove it.')
    .replace('{from}', String(adjustBranchQuantity(line.product.branch_stock, branchId, line.product.stock_quantity))).replace('{to}', String(line.stockNow))
  const confirmStock = (key: string) => {
    if (saving) return
    const nextLines = received.map((line) => (line.key === key ? withStockNow(line, branchId) : line))
    persistSessionDraft(nextLines)
    setReceived(nextLines)
  }
  // When the session opens with such a line, and each time Review opens.
  useEffect(() => {
    const opening = !openedRef.current
    openedRef.current = true
    if (opening || currentStep === 'review') void lookAtStock()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentStep])

  // ---- + Create "text" -> ProductForm -> the payload is held on the line ----
  const createText = mode === 'add' && canCreate && !picked && query.trim().length >= 2 && searchCompleteFor === query.trim() ? query.trim() : null
  const openCreate = () => {
    if (!branchesRead) { notify(tr('loading', 'Loading...'), 'info'); return }
    if (!activeReceivingDestination(branchId, receivingBranchOptions) || detailsLocked) { notify(stockFailureText({ code: detailsLocked ? submissionLockCode : 'receiving_branch_inactive' }, tr, ''), 'error'); return }
    const text = query.trim()
    if (!text) return
    persistSessionDraft()
    setCreateForm(createFormSeed(text, scannedBarcode))
  }

  // Another account signed in (or the session is locked): nothing more is sent
  // or applied for this session, and it says so instead of failing silently.
  const ownerChangedText = () => tr('stock_session_sign_in_changed', 'The signed-in account changed, so nothing more was sent. This session is kept for the account that started it: close it, then open it again while signed in as that account.')
  const assertReceivingOwner = () => {
    if (isActorWriteIdentityCurrent(receivingIdentity)) return
    setSignInChanged(true)
    throw Object.assign(new Error(ownerChangedText()), { code: 'actor_owner_changed' })
  }
  // A sign-in guard's English sentence is its pack key word for word: say it in the UI language.
  const actorGuardText = (error: unknown): string | null => {
    const code = String((error as { code?: unknown } | null)?.code || '')
    return Object.prototype.hasOwnProperty.call(ACTOR_GUARD_KEYS, code)
      ? tr(ACTOR_GUARD_KEYS[code], String((error as { message?: unknown }).message || '')) : null
  }

  const holdNewProduct = async (payload: Record<string, unknown> = {}) => {
    assertReceivingOwner()
    const cleaned = omitUnauthorizedCatalogCosts(payload, user)
    const prepared = onPrepareProduct
      ? await onPrepareProduct(cleaned).catch((error: unknown) => {
        const text = actorGuardText(error)
        throw text && error instanceof Error ? Object.assign(error, { message: text }) : error
      })
      : withoutInlineImages(cleaned)
    assertReceivingOwner()
    const held: Record<string, unknown> = { ...prepared, stock_quantity: 0 }
    const name = String(held.name || '').trim()
    const openingQuantity = Math.max(0, Math.floor(Number(payload.stock_quantity) || 0))
    const product: ProductCandidate = {
      id: '', name, barcode: String(held.barcode || '') || null, brand: String(held.brand || brand || '') || null,
      selling_price_usd: held.selling_price_usd as number | undefined, wholesale_price_usd: held.wholesale_price_usd as number | undefined, cost_price_usd: held.cost_price_usd as number | undefined,
      stock_quantity: 0, branch_stock: [],
    }
    const requestId = createClientRequestId('product')
    try { await registerReceivingProductAttempt(user?.id, requestId) } catch (error) {
      throw Object.assign(new Error(failureText(error, tr('failed', 'Failed'))), { code: (error as { code?: string })?.code })
    }
    assertReceivingOwner()
    applyEntry({
      picked: product, query: name, quantity: canReceive && !addsWithoutCost ? String(openingQuantity || 1) : '0',
      unitCost: canViewCosts && held.cost_price_usd != null ? String(held.cost_price_usd) : '', sellingPrice: priceText(held.selling_price_usd), wholesalePrice: wholesaleText(held.wholesale_price_usd), freeUnits: '',
      expiryDate: String(held.expiry_date || ''), createPayload: held, createRequestId: requestId, scannedBarcode: '',
    })
    setBatchChoice(addsWithoutCost ? 'none' : 'new')
    if (held.supplier && !supplier.supplierName.trim()) setSupplier({ supplierId: null, supplierName: String(held.supplier) })
  }

  const createHeldProduct = async (line: StockSessionLine, lines: StockSessionLine[]): Promise<number> => {
    overlayReceivingProductAttempts(user?.id, submissionsRef.current, [line])
    const creationCode = productCreationRefusal(submissionsRef.current, line)
    if (creationCode) throw Object.assign(new Error(stockFailureText({ code: creationCode }, tr, '')), { code: creationCode })
    const payload = {
      ...(line.createPayload || {}),
      client_request_id: line.createRequestId,
      branch_id: branchId,
      stock_quantity: 0,
      userId: user?.id,
      userName: user?.name,
    }
    submissionsRef.current.products[line.key] = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    submissionsRef.current.productOutcomes[line.key] = 'not_sent'
    const { createProduct } = await import('../../api/productWriteTransport.ts')
    const validateDestination = () => {
      const code = Number(destinationRef.current.branchId) !== Number(payload.branch_id) ? 'receiving_submission_locked' : destinationError([line])
      if (code) throw Object.assign(new Error(stockFailureText({ code }, tr, '')), { code })
    }
    validateDestination()
    persistSubmissionDraft(lines)
    const attempt = await reserveReceivingProductAttempt(user?.id, line.createRequestId, payload, validateDestination)
    overlayReceivingProductAttempts(user?.id, submissionsRef.current, [line])
    const unknownCode = 'product_create_outcome_unknown'
    const unknownError = () => Object.assign(new Error(stockFailureText({ code: unknownCode }, tr, '')), { code: unknownCode })
    const assertDispatch = () => {
      assertReceivingProductAttemptDispatch(attempt)
      if (Number(destinationRef.current.branchId) !== Number(payload.branch_id)
        || !activeReceivingDestination(destinationRef.current.branchId, destinationRef.current.options)) throw unknownError()
    }
    let result: CreateProductResult
    try { result = await createProduct(JSON.parse(attempt.bodyJson!), assertDispatch, receivingIdentity) as CreateProductResult } catch (error) {
      const failure = error as { code?: string; outcome?: string; confirmedResult?: unknown } | null
      if (failure?.code === 'write_requires_live_server' && failure.outcome !== 'unknown') {
        await finishReceivingProductAttempt(attempt, 'not_dispatched')
        overlayReceivingProductAttempts(user?.id, submissionsRef.current, [line])
        throw error
      }
      // The sign-in fence refused before sending: known not sent, so it stays sendable for its owner.
      if ((failure?.code === 'actor_owner_changed' || failure?.code === 'actor_session_quarantined') && failure.outcome === 'not_dispatched') {
        await finishReceivingProductAttempt(attempt, 'not_dispatched').catch(() => {})
        throw error
      }
      // The server answered for this session's owner after the sign-in changed or locked: that answer is theirs.
      if (failure?.confirmedResult && typeof failure.confirmedResult === 'object') result = failure.confirmedResult as CreateProductResult
      else {
        try { await finishReceivingProductAttempt(attempt, 'unknown') } catch { }
        throw unknownError()
      }
    }
    if (result?.pending) {
      try { await finishReceivingProductAttempt(attempt, 'pending') } catch { throw unknownError() }
      submissionsRef.current.productOutcomes[line.key] = 'pending'
      throw Object.assign(new Error(tr('product_creation_pending_review', 'Product creation is pending review and cannot be added to this stock-in session yet.')), { code: 'product_pending_review' })
    }
    if (result?.success === false) throw unknownError()
    const id = extractHistoryResultId(result as never)
    if (!id) throw unknownError()
    try { await finishReceivingProductAttempt(attempt, 'confirmed', id) } catch { throw unknownError() }
    submissionsRef.current.unknown = submissionsRef.current.unknown.filter((key) => key !== line.key)
    return id
  }

  // ---- commit ----
  const describeLineResult = (line: StockSessionLine, result?: { lotCode?: string | null } | null): string => (
    line.mode === 'remove'
      ? tr('stock_line_removed', 'Removed')
      : line.mode === 'set'
        ? tr('stock_line_set', 'Set')
        : result?.lotCode
          ? `${tr('received_date', 'Received date')} ${lotCodeAsDate(result.lotCode) || result.lotCode}`
          : tr('received', 'Received')
  )

  const buildLineRequest = (line: StockSessionLine) => submissionsRef.current.requests[line.key] || buildStockLineRequest(line, {
    branchId, receivedDate, supplier, paymentStatus, creditDueDate, sessionId: sessionIdRef.current, canEditPrice,
    reasonFor: (entry) => stockLineReason(entry, tr),
  })

  const failureText = (error: unknown, fallback: string): string => {
    const code = String((error as { code?: unknown } | null)?.code || '')
    const key = STOCK_SESSION_FAILURE_KEYS[code]
    return key ? tr(key, fallback) : actorGuardText(error) || stockFailureText(error, tr, fallback)
  }

  // Refused by the stock rule, the line may be changed and sent again; after any other failure its request stays word for word, because it may have moved stock.
  const refusedLine = (lines: StockSessionLine[], key: string, failure: unknown): StockSessionLine[] => {
    const detail = failureText(failure, tr('error', 'Error')), ask = stockRuleAsk(failure)
    const counted = (failure as { code?: unknown } | null)?.code === 'inventory_check_count_pending' && lines.some((line) => line.key === key && line.quantityOnly)
    if (!ask) return applyLineOutcome(lines, key, { status: 'error', detail, needsRemoval: counted || stockLineNeedsRemoval(failure) })
    releaseReceivingRequest(submissionsRef.current, key)
    return lines.map((line) => (line.key === key ? askedLine(line, ask, detail) : line))
  }

  // Fallback: one POST per line, reached only when the batched route 404s (old Worker).
  const performCommitSequential = async (pending: StockSessionLine[], start: StockSessionLine[]): Promise<{ failed: number; lines: StockSessionLine[] }> => {
    let failed = 0
    let lines = start
    for (const line of pending) {
      if (!isActorWriteIdentityCurrent(receivingIdentity)) return { failed, lines }
      lines = applyLineOutcome(lines, line.key, { status: 'saving' })
      setReceived(lines)
      const request = buildLineRequest(line)
      try {
        for (const step of buildHeldStepRequests(line, { branchId, sessionId: sessionIdRef.current })) {
          if (step.wire === 'adjust') await adjustStock(step.body)
          else if (step.wire === 'tagged') await (step.body.action === 'dispose' ? disposeTaggedLot : restoreTaggedLot)(step.body as never)
        }
        const result = request.wire === 'receive'
          ? await receiveBatchStock(request.body)
          : await adjustStock(request.body) as { lotCode?: string | null } | null
        lines = applyLineOutcome(lines, line.key, { status: 'saved', detail: describeLineResult(line, result) })
        if (!isActorWriteIdentityCurrent(receivingIdentity)) { persistSessionDraft(lines); return { failed, lines } }
      } catch (error) {
        if (!isActorWriteIdentityCurrent(receivingIdentity)) return { failed, lines }
        failed += 1
        lines = refusedLine(lines, line.key, error)
      }
      persistSessionDraft(lines)
      setReceived(lines)
    }
    return { failed, lines }
  }

  // The owner changed under a running commit: saving clears so close and minimize
  // work, the pinned draft is kept for the original owner, and the screen shows
  // what the server already confirmed, so a later Complete does not resend it.
  const stopForSignInChange = (lines?: StockSessionLine[]) => {
    if (lines) setReceived(lines.map((line) => (line.status === 'saving' ? { ...line, status: 'queued' as const } : line)))
    setSaving(false)
    setSignInChanged(true)
  }

  const finishSession = () => {
    if (!isActorWriteIdentityCurrent(receivingIdentity)) { stopForSignInChange(); return }
    onDone()
    clearWorkDraft(fastStockInDraftKey)
    onClose()
  }

  const performCommit = async () => {
    if (saving) return
    if (!isActorWriteIdentityCurrent(receivingIdentity)) { stopForSignInChange(); return }
    let lines = received
    const pending = lines.filter((line) => line.status !== 'saved')
    if (!pending.length) { finishSession(); return }
    if (refuseDestination(pending)) return
    if (!(Number(branchId) > 0)) { notify(tr('fast_stockin_pick_branch', 'Pick a branch'), 'error'); return }
    if (!canEditCosts && pending.some((line) => line.mode === 'add' && !line.quantityOnly && line.quantity + line.freeQuantity > 0)) {
      notify(tr('product_cost_edit_required', 'Entering costs on received stock needs Edit product costs.'), 'error')
      return
    }
    setSaving(true)
    let failed = 0

    // A changed figure waits for the person; a quantity-only line whose figure cannot be read is held back.
    let unread = new Set<string>()
    if (linesToLookAt(lines).length) {
      const looked = await lookAtStock()
      if (!isActorWriteIdentityCurrent(receivingIdentity)) { stopForSignInChange(); return }
      if (looked) lines = looked.lines
      const waiting = looked && linesToLookAt(lines).find((line) => line.stockNow !== undefined)
      if (waiting) { setSaving(false); notify(stockChangedText(waiting), 'error'); return }
      unread = new Set(looked ? looked.unread : linesToLookAt(lines).map((line) => line.key))
      if (unread.size) {
        const detail = tr('inventory_products_load_failed', 'Products could not be loaded.')
        lines = lines.map((line) => (unread.has(line.key) ? { ...line, status: 'error' as const, detail } : line))
        persistSessionDraft(lines)
        setReceived(lines)
        notify(detail, 'error')
      }
    }

    // 1. New products first, each id durable before the next request.
    for (const line of pending.filter(lineNeedsCreate)) {
      lines = applyLineOutcome(lines, line.key, { status: 'saving' })
      setReceived(lines)
      try {
        const id = await createHeldProduct(line, lines)
        lines = lines.map((entry) => (entry.key === line.key ? { ...entry, product: { ...entry.product, id }, status: 'queued', detail: '' } : entry))
        if (!isActorWriteIdentityCurrent(receivingIdentity)) { persistSessionDraft(lines); stopForSignInChange(lines); return }
        setCreatedProductIds((prev) => [...prev, String(id)])
      } catch (error) {
        if (!isActorWriteIdentityCurrent(receivingIdentity)) { stopForSignInChange(lines); return }
        failed += 1
        const reviewPending = (error as { code?: string } | null)?.code === 'product_pending_review'
        if (reviewPending) refreshPendingReviewAfterWrite()
        lines = applyLineOutcome(lines, line.key, { status: 'error', detail: failureText(error, tr('error', 'Error')), ...(reviewPending ? { needsRemoval: true } : {}) })
      }
      persistSessionDraft(lines)
      setReceived(lines)
    }
    // A product created with nothing to receive is finished.
    lines = lines.map((line) => (line.status === 'queued' && line.createPayload && Number(line.product.id) > 0 && line.quantity === 0 && line.freeQuantity === 0
      ? { ...line, status: 'saved', detail: tr('product_created', 'Product created') }
      : line))
    // The paid amount covers every line; with a line missing, nothing is received this time.
    if (failed) {
      persistSessionDraft(lines)
      setReceived(lines)
      setSaving(false)
      setStep('items')
      notify(tr('stock_session_partial', '{n} line(s) could not be saved. Fix them and complete again.').replace('{n}', String(failed)), 'error')
      return
    }

    // 2. The stock lines, one request per round; answered rounds durable before the next.
    // A quantity-only line that can only be removed is never sent again: the count it waited for may hold the same units.
    const toCommit = lines.filter((line) => line.status !== 'saved' && !(line.quantityOnly && (line.needsRemoval || unread.has(line.key))))
    failed += lines.filter((line) => line.status !== 'saved' && line.quantityOnly && (line.needsRemoval || unread.has(line.key))).length
    let requestFailure = ''
    if (toCommit.length) {
      if (refuseDestination(toCommit)) { persistSessionDraft(lines); setReceived(lines); setSaving(false); return }
      const session = commitSessionBlock({ lines, paidAmount, paymentStatus, creditDueDate, canViewCosts })
      for (const line of toCommit) captureReceivingRequest(submissionsRef.current, line, buildLineRequest(line))
      try { persistSubmissionDraft(lines) } catch (error) {
        setSaving(false)
        notify(failureText(error, tr('failed', 'Failed')), 'error')
        return
      }
      let batched: FastStockInCommitLineResult[] | null = null
      const unsettled = new Set(toCommit.map((line) => line.key))
      lines = lines.map((line) => (unsettled.has(line.key) ? { ...line, status: 'saving' as const } : line))
      setReceived(lines)
      // A Set with a changed damaged figure sends that step first; the item is saved only when both are.
      const sent = toCommit.flatMap((line) => [
        ...buildHeldStepRequests(line, { branchId, sessionId: sessionIdRef.current }).map((request) => ({ line, request, step: true })),
        { line, request: buildLineRequest(line), step: false },
      ])
      const stepFailures = new Map<string, FastStockInCommitLineResult | undefined>()
      const foldRound = (settled: FastStockInCommitSettled) => {
        assertReceivingOwner()
        for (const { index, result: answer } of settled) {
          const { line, step } = sent[index]
          if (step) {
            if (!answer?.ok) stepFailures.set(line.key, answer)
            continue
          }
          const result = stepFailures.has(line.key) ? stepFailures.get(line.key) : answer
          unsettled.delete(line.key)
          if (result?.ok) {
            lines = applyLineOutcome(lines, line.key, { status: 'saved', detail: describeLineResult(line, result as { lotCode?: string | null }) })
          } else if (isDeferredStockInResult(result)) {
            failed += 1
            lines = applyLineOutcome(lines, line.key, { status: 'queued', detail: '' })
          } else {
            failed += 1
            lines = refusedLine(lines, line.key, result)
          }
        }
        persistSessionDraft(lines)
        setReceived(lines.map((item) => (unsettled.has(item.key) ? { ...item, status: 'saving' as const } : item)))
      }
      const keepAnsweredForOwner = (answered: Array<{ key: string; result: FastStockInCommitLineResult | undefined }>) => {
        for (const { key, result } of answered) {
          const line = toCommit.find((entry) => entry.key === key)
          if (line && result?.ok && !stepFailures.has(key)) lines = applyLineOutcome(lines, key, { status: 'saved', detail: describeLineResult(line, result as { lotCode?: string | null }) })
        }
        persistSessionDraft(lines)
      }
      try {
        batched = await commitFastStockIn(sent.map((entry) => entry.request), foldRound, { session, writeIdentity: receivingIdentity, onAnsweredAfterOwnerChange: keepAnsweredForOwner })
        if (!isActorWriteIdentityCurrent(receivingIdentity)) { stopForSignInChange(lines); return }
      } catch (error) {
        if (!isActorWriteIdentityCurrent(receivingIdentity)) { stopForSignInChange(lines); return }
        requestFailure = String((error as { code?: unknown } | null)?.code || 'request')
        const message = failureText(error, error instanceof Error ? error.message : tr('error', 'Error'))
        // Only lines no round has answered: a line already saved must stay saved.
        failed += unsettled.size
        lines = lines.map((item) => (unsettled.has(item.key) ? { ...item, status: 'error' as const, detail: message } : item))
        persistSessionDraft(lines)
        setReceived(lines)
        batched = []
      }
      if (batched === null) {
        const sequential = await performCommitSequential(toCommit, lines)
        if (!isActorWriteIdentityCurrent(receivingIdentity)) { stopForSignInChange(sequential.lines); return }
        failed += sequential.failed
        lines = sequential.lines
      }
    }
    setSaving(false)
    const saved = pending.length - failed
    if (saved > 0) notify(stockSessionDoneText(lines.filter((line) => line.status === 'saved' && pending.some((sent) => sent.key === line.key)), tr))
    if (failed) {
      onDone()
      // The first line the server asked something of opens with that field marked.
      const asked = lines.find((line) => line.status === 'queued' && line.detail && line.asked?.length)
      if (asked) {
        refuseLines({ key: asked.key, messageKey: '', fallback: asked.detail, field: asked.asked?.at(-1) === 'date' ? 'date' : 'words' }, lines)
        return
      }
      setStep(requestFailure === 'supplier_total_mismatch' ? 'payment' : 'items')
      notify(tr('stock_session_partial', '{n} line(s) could not be saved. Fix them and complete again.').replace('{n}', String(failed)), 'error')
      return
    }
    finishSession()
  }

  // ---- payment ----
  const itemsTotal = sessionItemsTotal(received)
  const difference = paymentDifference(itemsTotal, paidAmount)
  const paymentRefusal = paymentStepRefusal({ itemsTotal, paidAmount, paymentStatus, creditDueDate, canViewCosts })
  const paymentLines = received.filter((line) => line.mode === 'add' && !line.quantityOnly && line.status !== 'saved')

  const matchPaid = (force: boolean) => {
    if (detailsLocked) return
    if (paidAmount.trim() === '' || (!force && Math.abs(difference) <= 0.005)) return
    const result = applyPaidToLines(received, paidAmount)
    if (!result.ok) {
      notify(result.code === 'items_total_zero'
        ? tr('items_total_zero', 'Items total is 0')
        : tr(STOCK_RECEIPT_GATE_KEYS.free_goods_required, STOCK_RECEIPT_GATE_FALLBACKS.free_goods_required), 'error')
      return
    }
    persistSessionDraft(result.lines)
    setReceived(result.lines)
  }
  const resetCosts = () => {
    if (detailsLocked) return
    const next = resetLineCosts(received)
    persistSessionDraft(next)
    setReceived(next)
    setPaidAmount('')
  }
  const setLineCost = (key: string, value: string) => {
    if (detailsLocked) return
    setReceived((prev) => prev.map((line) => (line.key === key ? { ...line, typedUnitCost: line.typedUnitCost ?? line.unitCost, unitCost: value } : line)))
  }

  // ---- steps ----
  const stepIndex = steps.indexOf(currentStep)
  const goBack = stepIndex > 0 ? () => setStep(steps[stepIndex - 1]) : undefined
  // The item to fix goes back to Items, marked; an empty item opens its free row.
  const refuseLines = (linesRefusal: SessionLinesRefusal, lines: readonly StockSessionLine[] = received) => {
    setLinesInvalidKey(linesRefusal.key)
    if (linesRefusal.field === 'qty') setFreeEditKey(linesRefusal.key)
    setSupplierRefused(linesRefusal.field === 'supplier')
    // The item opens with what it lacks marked, unless that would drop something typed in the row.
    const lacking = (linesRefusal.field === 'words' || linesRefusal.field === 'date') && !entryHasTypedValues ? lines.find((line) => line.key === linesRefusal.key) : undefined
    if (lacking) { editLine(lacking); setKindRefusals(1); setAddAttempted(linesRefusal.field === 'date') }
    setStep('items')
    notify(linesRefusal.messageKey ? tr(linesRefusal.messageKey, linesRefusal.fallback) : linesRefusal.fallback, 'error')
  }
  const linesGate = () => kindNoteLinesRefusal(received, branchId, (key) => Boolean(submissionsRef.current.requests[key]))
    ?? sessionLinesRefusal(received, { supplierName: supplier.supplierName, supplierHidden: !canViewSupplier(user) })
  const goNext = () => {
    if (saving) return
    if (refuseDestination(pendingLines)) return
    if (currentStep === 'items') {
      if (!pendingLines.length) { if (received.length) finishSession(); return }
      if (!(Number(branchId) > 0)) { notify(tr('fast_stockin_pick_branch', 'Pick a branch'), 'error'); return }
      const linesRefusal = linesGate()
      if (linesRefusal) { refuseLines(linesRefusal); return }
      setStep(steps[1])
      return
    }
    if (currentStep === 'payment') {
      const linesRefusal = linesGate()
      if (linesRefusal) { refuseLines(linesRefusal); return }
      if (paymentRefusal) {
        notify(paymentRefusal === 'fast_stockin_credit_due'
          ? tr('fast_stockin_credit_due', 'Not Yet Paid stock needs a due date')
          : tr('supplier_total_mismatch', 'Paid to supplier does not match the items total'), 'error')
        return
      }
      setStep('review')
      return
    }
    // A draft can open on this step with items from before Reason and Note were asked.
    const linesRefusal = linesGate()
    if (linesRefusal) { refuseLines(linesRefusal); return }
    void performCommit()
  }

  // The product window that stood alone goes on to the step after the items, once its line is in the list.
  const goOnRef = useRef(false)
  useEffect(() => {
    if (!goOnRef.current) return
    goOnRef.current = false
    goNext()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [received])

  // ---- close / minimize ----
  const modeLabel = tr(STOCK_MODE_KEYS[mode].key, STOCK_MODE_KEYS[mode].fallback)
  const sessionLabel = `${modeLabel} ${tr('stock_session', 'Session')}`
  const closeDirty = fastStockInHasUnsavedWork({ ...currentDraft(), sessionId: 0 }, { ...init.pristine, sessionId: 0 })
  const preserveAndMinimize = () => {
    if (saving || !onMinimize) return
    // A chip would reopen the new owner's session, and "nothing was lost" would
    // be untrue: the draft stays with the original owner, so say that instead.
    if (!isActorWriteIdentityCurrent(receivingIdentity)) {
      flushPendingWorkDraft(fastStockInDraftKey)
      notify(tr('stock_session_kept_for_owner', 'Closed. This session is kept for the account that started it and opens again when that account signs in. Changes made after the account changed were not saved.'), 'info')
      onClose()
      return
    }
    // The chip reopens exactly this screen, so "nothing was lost" holds.
    writeWorkDraft<StockSessionDraft>(fastStockInDraftKey, currentDraft())
    onMinimize(sessionLabel)
    onClose()
  }
  const discardAndClose = () => {
    // After the account changed, the draft is the original owner's: never this account's to discard.
    // The page behind asks the draft which products were saved, so it is told before the draft goes.
    if (received.some((line) => line.status === 'saved')) onDone()
    if (isActorWriteIdentityCurrent(receivingIdentity)) clearWorkDraft(fastStockInDraftKey)
    else notify(tr('stock_session_kept_for_owner', 'Closed. This session is kept for the account that started it and opens again when that account signs in. Changes made after the account changed were not saved.'), 'info')
    onClose()
  }
  const closeGuard = useCloseGuard({ dirty: closeDirty }, discardAndClose, onMinimize ? preserveAndMinimize : undefined)
  const requestCloseIfIdle = () => { if (!saving) closeGuard.requestClose() }
  const closeBackdropIfIdle = () => { if (!selectedGroup && !reasonsOpen) requestCloseIfIdle() }
  // Once the product is let go (its line added, or a scan taking another) the session stays in sight.
  useEffect(() => { if (!picked) setAlone(false) }, [picked])
  // Only while the product's window is really drawn: otherwise the session is what says why, and holds its buttons.
  const showsAlone = alone && currentStep === 'items' && Boolean(picked) && !entryLocked && !signInChanged
  // The product's window gives the focus back to the page behind, because the session was hidden when it opened: the session takes it.
  const stoodAlone = useRef(showsAlone)
  useEffect(() => {
    if (stoodAlone.current && !showsAlone) parentPanelRef.current?.querySelector<HTMLElement>('[role="region"]')?.focus()
    stoodAlone.current = showsAlone
  }, [showsAlone])
  const typedAlone = entryHasTypedValues || Boolean(conditionTag) || supplier.supplierName !== init.pristine.supplier.supplierName || receivedDate !== init.pristine.receivedDate
  useDialogKeyboard(parentPanelRef, {
    enabled: true,
    promptOpen: closeGuard.promptOpen,
    onEscape: () => { if (!selectedGroup && !reasonsOpen) requestCloseIfIdle() },
    onPromptEscape: () => { if (!saving) closeGuard.dismissPrompt() },
  })

  // ---- lot options ----
  const lotOptions = (() => {
    const newLabel = tr('received_date_new', 'New · {date}').replace('{date}', formatBatchReceivedDate(receivedDate) || receivedDate)
    if (!picked) return [{ value: mode === 'add' ? 'new' : 'none', label: mode === 'add' ? newLabel : tr('received_date', 'Received date'), disabled: true }]
    if (lotsKey && !lotsReady) return [{ value: String(batchChoice), label: tr('loading', 'Loading...'), disabled: true }]
    const lotRow = (lot: ProductBatch) => ({
      value: String(lot.id),
      label: `${batchDisplayLabel(lot, tr('batch', 'Received date'))} · ${lot.quantity}${mode === 'add' && lot.supplier_name ? ` · ${lot.supplier_name}` : ''}`,
    })
    if (mode === 'add' && !quantityOnly) return [{ value: 'new', label: newLabel }, ...lotChoices.map(lotRow)]
    // Dates that exist first: a new delivery goes in with Add, not with a count.
    const newDate = newDateOffered ? [{ value: 'new', label: newLabel }] : []
    if (!lotChoices.length) return [{ value: 'none', label: quantityOnly ? tr('received_date', 'Received date') : `${tr('stock_set_branch_total', 'Branch total')} · ${branchQuantity}`, disabled: true }, ...newDate]
    return [...lotChoices.map(lotRow), ...newDate]
  })()

  const onLot = (value: string) => {
    if (value === 'new' || value === 'none') setBatchChoice(value)
    else if (Number(value) > 0) setBatchChoice(Number(value))
  }

  // ---- review ----
  const branchName = branchOptions.find((option) => String(option.value) === String(branchId))?.label || ''
  const reviewSummary = (() => {
    const receivesGoods = received.some((line) => line.mode === 'add' && !line.quantityOnly)
    const first = [branchName, (mode === 'add' && !quantityOnly) || canViewSupplier(user) ? supplier.supplierName.trim() : ''].filter(Boolean).join(' · ')
    if (!receivesGoods) return [first].filter(Boolean)
    const typedPaid = paidAmount.trim() === '' ? itemsTotal : Number(paidAmount)
    const amount = canViewCosts ? ` ${usdSymbol}${(Number.isFinite(typedPaid) ? typedPaid : itemsTotal).toFixed(2)}` : ''
    const payment = paymentStatus === 'credit'
      ? `${tr('on_credit', 'Not Yet Paid')}${amount}${creditDueDate ? ` · ${tr('due', 'Due')} ${formatBatchReceivedDate(creditDueDate) || creditDueDate}` : ''}`
      : `${tr('paid', 'Paid')}${amount}`
    return [first, `${formatBatchReceivedDate(receivedDate) || receivedDate} · ${payment}`].filter(Boolean)
  })()
  const [previewActorEpoch, setPreviewActorEpoch] = useState(0)
  const previewAbortRef = useRef<AbortController | null>(null)
  const [costEstimates, setCostEstimates] = useState<{ signature: string; values: Record<string, ReceivingCostEstimate> }>({ signature: '', values: {} })
  const previewScope = captureActorReadScope('receiving-cost-preview')
  const canPreview = currentStep === 'review' && canViewCosts && !saving && !signInChanged && !destinationInvalid
    && isActorWriteIdentityCurrent(receivingIdentity) && isActorReadScopeCurrent(previewScope)
  const productCounts = new Map<number, number>()
  for (const line of pendingLines) productCounts.set(Number(line.product.id), (productCounts.get(Number(line.product.id)) || 0) + 1)
  const previewRequests: ReceivingCostPreviewLine[] = canPreview ? pendingLines.flatMap(line => {
    if (line.mode !== 'add' || line.quantityOnly || submissionsRef.current.requests[line.key] || !(Number(line.product.id) > 0) || line.createdProduct || line.createPayload || lineNeedsCreate(line) || line.needsRemoval || productCounts.get(Number(line.product.id)) !== 1) return []
    // Add lines only, so never the 'tagged' wire of a Set's damaged step.
    try { const request = buildLineRequest(line); return request.wire === 'tagged' ? [] : [request] } catch { return [] }
  }) : []
  const previewBatches = receivingCostPreviewBatches(previewRequests)
  const previewKeys = new Set(previewBatches.flat().map(line => line.key))
  const previewSignature = canPreview ? JSON.stringify([previewScope, [user?.id, user?.organization_id, user?.role_code, user?.permissions, user?.role_permissions], previewActorEpoch, branchId, receivedDate, supplier, paymentStatus, creditDueDate, paidAmount, pendingLines, previewBatches]) : ''
  const previewSignatureRef = useRef(previewSignature)
  previewSignatureRef.current = previewSignature
  useEffect(() => {
    const invalidate = () => { previewAbortRef.current?.abort(); setPreviewActorEpoch(epoch => epoch + 1) }
    const unsubscribe = subscribeActorSessionQuarantine(invalidate)
    window.addEventListener(SIGNOUT_INTENT_EVENT, invalidate)
    window.addEventListener('storage', invalidate)
    return () => { unsubscribe(); window.removeEventListener(SIGNOUT_INTENT_EVENT, invalidate); window.removeEventListener('storage', invalidate) }
  }, [])
  useEffect(() => {
    if (!previewSignature) { setCostEstimates({ signature: '', values: {} }); return }
    const controller = new AbortController()
    previewAbortRef.current = controller
    const values: Record<string, ReceivingCostEstimate> = Object.fromEntries(pendingLines.filter(line => line.mode === 'add').map(line => [line.key, { status: previewKeys.has(line.key) ? 'calculating' : 'unavailable' }]))
    setCostEstimates({ signature: previewSignature, values: { ...values } })
    const current = () => !controller.signal.aborted && previewSignatureRef.current === previewSignature && isActorReadScopeCurrent(previewScope)
    void (async () => {
      for (const batch of previewBatches) {
        try {
          const response = await getReceivingCostPreview(batch, controller.signal)
          if (!current()) return
          if (response?.advisory !== true || !Array.isArray(response.results)) throw new Error('Invalid receiving cost preview')
          for (const request of batch) {
            values[request.key] = { status: 'unavailable' }
            const result = response.results.find(row => row.key === request.key && Number(row.productId) === Number((request.body as Record<string, unknown>).productId))
            const money = (value: unknown) => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
            if (result?.status === 'ready' && money(result.beforeUsd) && money(result.afterUsd)) values[request.key] = { status: 'ready', beforeUsd: result.beforeUsd, afterUsd: result.afterUsd }
          }
          setCostEstimates({ signature: previewSignature, values: { ...values } })
        } catch {
          if (!current()) return
          for (const request of previewBatches.flat()) if (values[request.key]?.status !== 'ready') values[request.key] = { status: 'unavailable' }
          setCostEstimates({ signature: previewSignature, values: { ...values } })
          return
        }
      }
    })()
    return () => { controller.abort(); if (previewAbortRef.current === controller) previewAbortRef.current = null }
  }, [previewSignature])
  const changedSentences = Object.fromEntries(linesToLookAt(received).filter((line) => line.stockNow !== undefined).map((line) => [line.key, stockChangedText(line)]))
  const reviews = currentStep === 'review' ? pendingLines.map(line => reviewStockLine(withStockNow(line, branchId), branchId,
    canPreview && isActorReadScopeCurrent(previewScope) && costEstimates.signature === previewSignature
      ? costEstimates.values[line.key] ?? { status: 'unavailable' }
      : { status: canPreview && previewKeys.has(line.key) ? 'calculating' : 'unavailable' })) : []

  const footerPrimary = currentStep === 'review'
    ? tr('complete_session', 'Complete Session')
    : tr('next', 'Next')
  const footerDisabled = currentStep === 'items' ? !received.length : currentStep === 'payment' ? Boolean(paymentRefusal) : !pendingLines.length
  const footerTitle = currentStep === 'payment' && paymentRefusal
    ? (paymentRefusal === 'fast_stockin_credit_due' ? tr('fast_stockin_credit_due', 'Not Yet Paid stock needs a due date') : tr('supplier_total_mismatch', 'Paid to supplier does not match the items total'))
    : undefined
  const footerTotal = canViewCosts && received.some((line) => line.mode === 'add' && !line.quantityOnly) ? `${usdSymbol}${itemsTotal.toFixed(2)}` : null
  const busy = saving
  // Once the owner changed, edits would no longer be saved: lock them, but keep
  // the header's close and minimize (they use busy alone). A stop raises the
  // banner and the locks; any render that finds the opening owner current drops them.
  const ownerDiffers = signInChanged && !isActorWriteIdentityCurrent(receivingIdentity)
  const editLocked = busy || ownerDiffers

  if (createForm) {
    return (
      <Suspense fallback={null}>
        <ProductForm
          product={{ name: createForm.name, barcode: createForm.barcode, brand, supplier: supplier.supplierName, branch_id: branchId, stock_quantity: 0 }}
          draftScope={`fast-stock-in-${sessionIdRef.current}-${createForm.barcode || createForm.name}`}
          categories={createCategories}
          units={createUnits.length ? createUnits : [{ id: 'pcs', name: 'pcs' }]}
          branches={receivingBranchOptions.map((option) => ({ id: option.value, name: option.label, is_default: String(option.value) === String(defaultBranchId || '') }))}
          brandOptions={brandOptions}
          sessionDuplicateCheck={(candidate) => Boolean(findSessionProductDuplicate(duplicateRows, candidate))}
          onSave={(payload) => holdNewProduct((payload || {}) as Record<string, unknown>)}
          onClose={() => setCreateForm(null)}
          t={(key: string) => tr(key, key)}
          usdSymbol={usdSymbol}
          khrSymbol={khrSymbol}
          exchangeRate={exchangeRate}
          user={user}
        />
      </Suspense>
    )
  }

  return createPortal(
    <>
    {/* The option sheet and the reasons manager are SIBLINGS of this backdrop:
        React bubbles synthetic events through portals, so a press inside them
        would otherwise ask the float to close (tests/overlayNestedFloatBubbling.test.ts). */}
    <div className={`modal-viewport-safe window-close-room pointer-events-auto fixed inset-0 z-[1050] ${showsAlone ? 'hidden' : 'flex'} items-end justify-center overflow-y-auto bg-black/50 sm:items-center`} onClick={closeBackdropIfIdle}>
      <div
        ref={parentPanelRef}
        role="dialog"
        aria-modal="true"
        aria-label={sessionLabel}
        className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl sm:max-w-2xl sm:rounded-2xl dark:bg-gray-800"
        onClick={(event) => event.stopPropagation()}
      >
        <StockSessionHeader
          mode={mode}
          onModeChange={changeMode}
          modeLocked={modeSwitchBlocked(received)}
          fixedMode={lockMode ?? null}
          disabled={busy}
          tr={tr}
          onMinimize={onMinimize ? preserveAndMinimize : undefined}
          onClose={requestCloseIfIdle}
        />
        <StockSessionSteps steps={steps} current={currentStep} onStep={(next) => { if (next === 'items' || !refuseDestination(pendingLines)) setStep(next) }} disabled={editLocked} tr={tr} />

        <div className="modal-scroll space-y-2 px-3 pb-3 pt-1 sm:px-4 sm:pb-4" tabIndex={0} role="region" aria-label={sessionLabel}>
          {currentStep === 'items' ? (
            <>
              <StockSessionSharedDetails
                tr={tr}
                packLookup={packLookup}
                brand={brand}
                onBrand={setBrand}
                brandOptions={brandOptions || fallbackBrands || []}
                onRequestBrands={ensureBrands}
                supplier={supplier}
                onSupplier={changeSupplier}
                showSupplier={!quantityOnly && (mode === 'add' || batchChoice === 'new' || canViewSupplier(user))}
                supplierRequired={!quantityOnly && (mode === 'add' || batchChoice === 'new')}
                supplierInvalid={invalidField === 'supplier' || (supplierRefused && !supplier.supplierName.trim())}
                branchId={branchId}
                onBranch={changeBranch}
                branchOptions={mode === 'add' ? receivingBranchOptions : labelInactiveChoices(branchOptions, receivingBranchOptions, tr('inactive', 'Inactive'))}
                branchInvalid={destinationInvalid}
                submissionLocked={detailsLocked}
                submissionMessage={stockFailureText({ code: submissionLockCode }, tr, '')}
                receivedDate={receivedDate}
                onReceivedDate={setReceivedDate}
                disabled={editLocked || detailsLocked}
              />
              <StockSessionLineEntry
                tr={tr}
                packLookup={packLookup}
                mode={mode}
                quantityOnly={quantityOnly}
                noDate={noDateForUnits}
                unitsLater={productOnly}
                busy={editLocked || entryLocked}
                searchInputRef={searchInputRef}
                query={query}
                onQuery={(text) => { setQuery(text); setPicked(null); setScannedBarcode(''); setCreatePayload(null) }}
                groups={candidateGroups.map((group) => ({ key: group.key, name: group.name, options: group.sellableItems.length || group.items.length, stock: group.stockTotal }))}
                total={Math.max(candidateTotal, candidateGroups.length)}
                onMore={candidateGroups.length < candidateTotal ? () => { void loadMoreCandidates() } : null}
                moreBusy={candidateMoreBusy}
                onOpenGroup={openGroup}
                createText={createText}
                onCreate={openCreate}
                onScan={(value) => {
                  const barcode = String(value || '').trim()
                  setQuery(barcode)
                  setPicked(null)
                  setScannedBarcode(barcode)
                  setCreatePayload(null)
                }}
                onScanMoved={() => notify(tr('scan_moved_to_search', 'Barcode moved to search'), 'info')}
                hasTypedValues={entryHasTypedValues}
                onScanKept={() => notify(tr('stock_session_scan_finish_item', 'Add or clear this item first'), 'warning')}
                // While sent lines hold the session, or another account signed in, the window would only stand over the page's own message and buttons.
                picked={entryLocked || ownerDiffers ? null : picked}
                covered={reasonsOpen}
                onMinimize={onMinimize ? preserveAndMinimize : undefined}
                modes={lockMode || createPayload || modeSwitchBlocked(received) ? null : <StockModeTabs mode={mode} onModeChange={changeMode} disabled={editLocked || !lotsReady} tr={tr} />}
                receivedDate={receivedDate}
                // One date holds for every new delivery of the session: with others in the list it is changed on the page, where that is said.
                onReceivedDate={detailsLocked || received.some((line) => line.key !== editingKey && line.batchChoice === 'new') ? undefined : setReceivedDate}
                pickedStock={branchQuantity}
                setFigures={setPreview?.valid && chosenLot ? { date: [Number(chosenLot.quantity), setPreview.afterLotQuantity], branch: [branchQuantity, setPreview.afterBranchQuantity] } : null}
                pickedBranch={branchOptions.length > 1 ? String(branchOptions.find((option) => String(option.value) === branchId)?.label || '') : ''}
                pickedIsNew={Boolean(createPayload) || (picked ? createdProductIds.includes(String(picked.id)) : false)}
                closesAll={showsAlone ? { typed: typedAlone, close: discardAndClose } : null}
                onClearPick={() => { setEditingKey(''); resetLine(); init.pristine = { ...init.pristine, ...emptyEntry(mode) } }}
                quantity={quantity}
                onQuantity={setQuantity}
                unitCost={unitCost}
                onUnitCost={setUnitCost}
                canViewCosts={canViewCosts}
                canEditCosts={canEditCosts}
                canReceive={canReceive}
                sellingPrice={sellingPrice}
                onSellingPrice={setSellingPrice}
                wholesalePrice={wholesalePrice}
                onWholesalePrice={setWholesalePrice}
                canEditPrice={canEditPrice || Boolean(createPayload)}
                freeUnits={freeUnits}
                onFreeUnits={canFree ? setFreeUnits : null}
                expiryDate={expiryDate}
                onExpiryDate={setExpiryDate}
                lotOptions={lotOptions}
                lotValue={String(batchChoice)}
                lotNeeded={mode === 'add' || (mode === 'set' && quantity.trim() !== '' && (setPreview ? setPreview.delta : Number(quantity) - branchQuantity) > 0)}
                onLot={onLot}
                held={held.rows.length ? { rows: held.rows, onText: held.setText, onAway: held.setAway } : null}
                conditionTag={conditionTag}
                onConditionTag={setConditionTag}
                tagDisabled={mode === 'set' && !setLowers}
                kindNote={addAsks || entryAsks ? {
                  asks: (addAsks || entryAsks)!, value: { reason: savedReason, note: reason }, refusals: kindRefusals, above: lineAbove ? { reason: lineAbove.savedReason, note: lineAbove.reason } : null,
                  onChange: (next) => { setSavedReason(next.reason); setReason(next.note) },
                } : null}
                reason={reason}
                onReason={setReason}
                savedReasons={savedReasons}
                onManageReasons={canEditReasons ? () => setReasonsOpen(true) : undefined}
                supplier={(mode === 'add' && !quantityOnly) || batchChoice === 'new' ? { value: supplier, onChange: changeSupplier, invalid: invalidField === 'supplier' } : null}
                onAdd={addLine}
                editing={Boolean(editingKey)}
                refusal={refusal ? refusalMessage : noteRefusal ? tr(noteRefusal, noteRefusal) : null}
                invalidField={invalidField}
              />
              <StockSessionItems
                lines={received}
                tr={tr}
                usdSymbol={usdSymbol}
                canViewCosts={canViewCosts}
                busy={editLocked}
                editingKey={editingKey}
                freeEditKey={freeEditKey}
                invalidKey={linesInvalidKey}
                canFree={canFree}
                onEdit={editLine}
                onRemove={removeLine}
                onFree={(key) => setFreeEditKey(key || '')}
                onFreeQuantity={setLineFree}
              />
            </>
          ) : currentStep === 'payment' ? (
            <StockSessionPaymentStep
              tr={tr}
              packLookup={packLookup}
              usdSymbol={usdSymbol}
              busy={editLocked || detailsLocked}
              paymentStatus={paymentStatus}
              onPaymentStatus={(next) => { setPaymentStatus(next); if (next === 'paid') setCreditDueDate('') }}
              creditDueDate={creditDueDate}
              onCreditDueDate={setCreditDueDate}
              dueInvalid={paymentStatus === 'credit' && !creditDueDate.trim()}
              canViewCosts={canViewCosts}
              canEditCosts={canEditCosts}
              paidAmount={paidAmount === '' ? String(itemsTotal) : paidAmount}
              onPaidAmount={setPaidAmount}
              onPaidBlur={() => matchPaid(false)}
              paidInvalid={paymentRefusal === 'supplier_total_mismatch'}
              itemsTotal={itemsTotal}
              difference={difference}
              lines={paymentLines}
              onLineCost={setLineCost}
              onMatch={() => matchPaid(true)}
              onReset={resetCosts}
              canReset={paymentLines.some((line) => line.typedUnitCost != null)}
            />
          ) : (
            <StockSessionReviewStep tr={tr} usdSymbol={usdSymbol} canViewCosts={canViewCosts} summary={reviewSummary} reviews={reviews} changed={changedSentences} onConfirm={confirmStock} onRemove={removeLine} busy={editLocked} />
          )}
        </div>

        {ownerDiffers ? <p role="alert" className="ui-error mx-3 my-1 sm:mx-4">{ownerChangedText()}</p> : null}
        <StockSessionFooter
          tr={tr}
          onBack={goBack}
          itemsCount={received.length}
          total={footerTotal}
          primaryLabel={footerPrimary}
          onPrimary={goNext}
          primaryDisabled={footerDisabled || ownerDiffers}
          primaryTitle={footerTitle}
          saving={saving}
        />
      </div>
      <UnsavedChangesPrompt guard={closeGuard} />
    </div>

      {selectedGroup ? (
        <ProductOptionSheet
          product={{
            ...(selectedGroupChoices[0] || selectedGroup.leadProduct || selectedGroup.items[0]),
            name: selectedGroup.name,
          } as never}
          choices={selectedGroupChoices as never[]}
          t={(key: string) => tr(key, key)}
          fmtUSD={(value: number) => `${usdSymbol}${Number(value || 0).toFixed(2)}`}
          intent="stock"
          activeBranchId={branchId || defaultBranchId || null}
          pickLabel={tr('select', 'Select')}
          onClose={closeCandidateOptions}
          onPick={(candidate, selection) => pickFromGroup(candidate as unknown as ProductCandidate, selection)}
        />
      ) : null}

      {reasonsOpen ? (
        <Suspense fallback={null}>
          <StockReasonsManagerModal
            initialTab="adjust"
            layer="nested"
            onChanged={reloadReasons}
            onClose={() => { setReasonsOpen(false); reloadReasons() }}
          />
        </Suspense>
      ) : null}
    </>,
    document.body,
  )
}
