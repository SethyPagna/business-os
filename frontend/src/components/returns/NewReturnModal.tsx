// ── NewReturnModal ───────────────────────────────────────────────────────────
import Sentences from '../shared/Sentences.tsx'
import { useNoApprovalPopups } from '../shared/waitingApprovals.ts'
import AlertTriangle from 'lucide-react/dist/esm/icons/alert-triangle.js'
import { priceText } from '../../utils/pricing.ts'
import Banknote from 'lucide-react/dist/esm/icons/banknote.js'
import Check from 'lucide-react/dist/esm/icons/check.js'
import ArrowLeft from 'lucide-react/dist/esm/icons/arrow-left.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import ListChecks from 'lucide-react/dist/esm/icons/list-checks.js'
import Loader2 from 'lucide-react/dist/esm/icons/loader-2.js'
import Minus from 'lucide-react/dist/esm/icons/minus.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Receipt from 'lucide-react/dist/esm/icons/receipt.js'
import Repeat from 'lucide-react/dist/esm/icons/repeat.js'
import Search from 'lucide-react/dist/esm/icons/search.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import { useEffect, useRef, useState } from 'react'
import { useApp as useAppHook } from '../../AppContext.tsx'
import AppSelect from '../shared/AppSelect.tsx'
import InfoHint from '../shared/InfoHint.tsx'
import Modal from '../shared/Modal.tsx'
import SearchInput from '../shared/SearchInput.tsx'
import ScanSearchButton from '../shared/ScanSearchButton.tsx'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import ProductOptionSheet from '../shared/ProductOptionSheet.tsx'
import { buildProductGroups } from '../../utils/productGrouping.ts'
import { fmtTime } from '../../utils/formatters'
import {
  beginTrackedRequest,
  getLoaderErrorMessage,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import { identityForIntent, withWriteTimeout, type IntentIdentityRef } from '../../utils/writeIntent.ts'
import { businessDateTimeId } from '../../utils/timestampId.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { getProductBatches, type ProductBatch } from '../../api/batchesTransport.ts'
import { searchProducts } from '../../api/methods.ts'
import { productSearchRequest, useProductSearchIndex } from '../../api/productSearchIndex.ts'
import { localizeBranchRuleError } from '../../api/branchRuleErrors.ts'
import { PAYMENT_METHODS } from '../../constants.ts'
import { returnLineNeedsLotPick, describeBatchOption, stockActionOption, stockActionOptions, type ReturnStockAction } from './helpers/returnOptions.ts'
import { planReplacementParts, replacementPartsTotalUsd, replacementRowsTotalUsd, resolveSameItemCatalog } from './helpers/replacementPricing.ts'
import StockConditionTagRow from '../inventory/StockConditionTagRow.tsx'
import { DEFAULT_STOCK_CONDITION_TAG } from '../../utils/stockCondition.ts'
import type { DamagedDisposition } from './helpers/returnOptions.ts'
import { returnRefusalText } from './helpers/returnRefusalError.ts'
import { normalizeReturnReasonList, returnReasonWords } from './helpers/returnReasonPresets.ts'
import { useReturnReasonPresets } from './helpers/useReturnReasonPresets.ts'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import { formatMoneyNumber } from '../../utils/displayMoney.ts'
import { captureActorReadScope, isActorReadScopeCurrent } from '../../api/actorReadScope.ts'
import type { ExchangeQuoteV1, PendingReturnCreateV1, ReturnQuoteV1 } from '../../api/returnsTransport.ts'
import SaleSettlementEditor from '../sales/SaleSettlementEditor.tsx'
import { CashOutShiftNote } from '../shifts/CashShiftNote.tsx'
import { saleSubmitRefusalText } from '../../api/saleSubmitErrors.ts'
import { releaseRefusedReturnRequest, returnRefusalCode, type AttemptedReturnRequest } from './helpers/returnCashShiftRefusal.ts'
import { configuredSettlementMethods, type SettlementRow } from '../sales/saleSettlement.ts'
import { exchangeGiveBackNeedsShift } from '../sales/settlementCashShift.ts'
import type { ReceiptTotalsSale } from '../../utils/receiptTotals.ts'
import {
  changeRielRoundedDown, exchangeDue, exchangeOverpaymentUsd, exchangePaymentBody, exchangePaymentIssue, exchangeReplacementItems, initialExchangePayRows,
  type ExchangeChangeCurrency,
} from './helpers/returnExchange.ts'
import RefundParts from './RefundParts.tsx'
import { initialRefundRows, refundIssueCode, refundPartsBody, refundPartsIssue, salePaidParts } from './helpers/refundParts.ts'
import { refundTotalUsd, saleRefundDue } from './helpers/saleRefundDue.ts'
import { roundMoney4, subtractDecimalSum } from '../../utils/moneyPrecision.ts'
import { sortLotsForDisplay } from '../../utils/lotDisplayOrder.ts'
import StockActionIcon from './StockActionIcon.tsx'
import { parsePaymentMethodKinds } from '../../utils/paymentMethodKind.ts'

const RETURN_SALE_SEARCH_TIMEOUT_MS = 12000
// Long enough that a fast typist does not fire a request per keystroke, short
// enough that the list feels like it is keeping up with the typing.
const RECEIPT_SUGGEST_DEBOUNCE_MS = 250
const RECEIPT_SUGGEST_TIMEOUT_MS = 8000
// The server caps at 20 as well; stating it here keeps the list a glanceable
// length instead of something to scroll through.
const RECEIPT_SUGGEST_LIMIT = 20
// Below this a query matches most of the table, so it is not yet a search.
const RECEIPT_SUGGEST_MIN_CHARS = 2
const RETURN_HISTORY_LOOKUP_TIMEOUT_MS = 10000
const RETURN_CREATE_TIMEOUT_MS = 15000

// The flow opens on the items screen -- finding the sale is the top of it, not a step in front of it.
type ModalStep = 'items' | 'confirm'
type NoticeKind = 'success' | 'error' | 'info' | 'warning' | string
type MoneyFormatter = (value: number | string) => string
type ReturnType = 'restock' | 'writeoff' | 'refund'
type TranslateFn = (key: string) => string | undefined

interface AppUser {
  id?: number | string | null
  name?: string | null
  username?: string | null
}

interface SaleItemRow {
  id?: number | string | null
  product_id?: number | string | null
  product_name?: string | null
  name?: string | null
  quantity?: number | string | null
  applied_price_usd?: number | string | null
  applied_price_khr?: number | string | null
  cost_price_usd?: number | string | null
  cost_price_khr?: number | string | null
  purchase_price_khr?: number | string | null
  branch_id?: number | string | null
  // RET-B F4: units the sales import recorded as already returned (GET
  // /api/sales imported_returned_quantity). The return history read below
  // does not hold them, so they are added on their own.
  imported_returned_quantity?: number | string | null
  // Which lot this line was sold from: one lot on batch_id, or several
  // recorded as allocations (batch_id NULL, lot_allocation_count > 0). Zero
  // of both means the sale genuinely cannot say -- the only case where the
  // operator has to name the lot the units go back into.
  batch_id?: number | string | null
  batch_label?: string | null
  lot_allocation_count?: number | string | null
  // Sold from damaged stock: Restock puts the units back there, so no received date is asked for.
  damaged_lot_id?: number | string | null
}
const soldFromDamaged = (item: SaleItemRow): boolean => Number(item.damaged_lot_id) > 0

interface SaleReturnItem extends SaleItemRow {
  alreadyQty: number
  remaining: number
  returnQty: number
  included: boolean
  return_to_stock: boolean
  // 11.13: the ONE per-item chooser -- what happens to this item's stock.
  // return_to_stock stays derived from it (restock <=> true) for the wire.
  stock_action: ReturnStockAction
  // P4-3: only meaningful when stock_action is 'damaged'. Defaulted the
  // moment the item becomes 'damaged' (see updateItemAction) to the SAME
  // values an old client's absence of these fields resolves to server-side,
  // so the wire payload is always explicit but never changes behavior.
  condition_tag: string
  damaged_disposition: DamagedDisposition
  // Only used when the sale cannot say which lot: the lots this product has
  // at the branch, and the one the operator named. Every unit goes back into
  // a named lot -- unspecified stock is not a destination.
  lotOptions: ProductBatch[]
  pickedBatchId: number | null
}

// A replacement is a normal sale line linked to this return. It may be any
// catalog product and is selected with the same name/barcode search as POS.
interface ReplacementCandidate {
  id: number | string
  name?: string | null
  sku?: string | null
  barcode?: string | null
  selling_price_usd?: number | string | null
  selling_price_khr?: number | string | null
  // Carried by every /api/products/search row (attachBranchStock runs
  // unconditionally) and read by the shared option sheet for the
  // Warehouse/Shop counts. Declared here because the old narrow shape was
  // why this picker showed a price and nothing else.
  unit?: string | null
  stock_quantity?: number | string | null
  branch_stock?: Array<{ branch_id?: string | number | null; branch_name?: string; quantity?: string | number }>
  __groupChoices?: ReplacementCandidate[]
}

interface ReplacementLine {
  key: string
  product_id: number | string
  product_name: string
  branch_id: number | string | null
  batch_id: number | null
  batches: ProductBatch[]
  quantity: number
  // The catalog price of one unit. What each unit actually goes out at is planned from this and the returned lines
  // (planReplacementParts): the units a returned unit covers at the sold price, every other unit at this. Null when the
  // catalog could not be read here (a "Same item" shortcut for a role without the Products view): those units post no
  // price and the Worker prices them, so nothing on this screen names a figure for them before the Worker's quote.
  catalog_usd: number | null
  catalog_khr: number | null
}

// One row of the receipt typeahead. The server answers with just enough to
// tell two similar receipts apart at a glance -- when it was rung, who for,
// how much -- so the operator picks from the list instead of opening sales
// one at a time to find the right one.
interface ReceiptSuggestion {
  id: number | string
  receipt_number?: string | null
  legacy_receipt_number?: string | null
  created_at?: string | number | Date | null
  customer_name?: string | null
  branch_name?: string | null
  total_usd?: number | string | null
  sale_status?: string | null
}

interface SaleRow {
  money_precision_version?: number | string | null
  id?: number | string | null
  receipt_number?: string | null
  customer_name?: string | null
  branch_id?: number | string | null
  sale_status?: string | null
  exchange_rate?: number | string | null
  payment_method?: string | null
  payment_details?: unknown
  total_usd?: number | string | null
  created_at?: string | number | Date | null
  items?: SaleItemRow[] | null
}

interface ExistingReturnRow {
  status?: string | null
  items?: Array<{
    sale_item_id?: number | string | null
    product_id?: number | string | null
    quantity?: number | string | null
  }> | null
}

interface ReturnCreatePayload extends Record<string, unknown> {
  sale_id: number | string | null
  receipt_number: string | null
  cashier_id: number | string | null | undefined
  cashier_name: string | null | undefined
  customer_name: string | null
  branch_id: number | string | null
  reason: string
  return_type: ReturnType
  notes: string | null
  total_refund_usd: number
  total_refund_khr: number
  exchange_rate: number
  items: Array<{
    sale_item_id: number | string | null
    product_id: number | string | null | undefined
    product_name: string | null | undefined
    quantity: number
    applied_price_usd: number
    applied_price_khr: number
    return_to_stock: boolean
    stock_action: ReturnStockAction
    // P4-3: only sent when stock_action is 'damaged'.
    condition_tag?: string
    damaged_disposition?: DamagedDisposition
    branch_id: number | string | null
    batch_id?: number | null
  }>
}

interface NewReturnModalProps {
  onClose: () => void
  onSuccess?: (result?: unknown) => void | Promise<void>
  fmtUSD: MoneyFormatter
  notify: (message: string, kind?: NoticeKind) => void
  // Optional and additive: a caller that ALREADY knows which receipt is being
  // returned -- the Return button on a sale detail or a receipt view -- seeds
  // the search with it so the modal opens with the number typed and its match
  // listed for the operator to confirm. It is the same component the Returns
  // section opens, with the same flow; seeding the query is the whole
  // difference. Every existing caller omits it and starts on a blank box.
  initialReceiptQuery?: string | null
}

type ReturnedQuantityMap = Record<string, number>

const useApp = useAppHook as () => {
  user?: AppUser | null
  t?: TranslateFn
  getPermissionTier?: (key: string) => string
  settings?: Record<string, unknown> | null
  fmtKHR?: (value: number | string) => string
}

type SalesTransportModule = typeof import('../../api/salesTransport.ts')
type ReturnsTransportModule = typeof import('../../api/returnsTransport.ts')
type ReturnsReadTransportModule = typeof import('../../api/returnsReadTransport.ts')

let salesTransportPromise: Promise<SalesTransportModule> | null = null
let returnsTransportPromise: Promise<ReturnsTransportModule> | null = null
let returnsReadTransportPromise: Promise<ReturnsReadTransportModule> | null = null

function loadSalesTransport(): Promise<SalesTransportModule> {
  if (!salesTransportPromise) salesTransportPromise = import('../../api/salesTransport.ts')
  return salesTransportPromise
}

function loadReturnsTransport(): Promise<ReturnsTransportModule> {
  if (!returnsTransportPromise) returnsTransportPromise = import('../../api/returnsTransport.ts')
  return returnsTransportPromise
}

function loadReturnsReadTransport(): Promise<ReturnsReadTransportModule> {
  if (!returnsReadTransportPromise) returnsReadTransportPromise = import('../../api/returnsReadTransport.ts')
  return returnsReadTransportPromise
}

// The receipt typeahead. This flow used to pull 500 sales to the browser and
// Array.find() them, so a receipt outside that page was simply "not found",
// and nothing at all appeared while the operator typed. The server matches the
// bare YYYYMMDD-HHMMSS number, a run of digits across its separators, the sale
// id and the legacy NNNNNN@YYYY-MM-DD number, and caps the answer at 20 rows.
async function lookupReceiptSuggestions(query: string, limit: number): Promise<ReceiptSuggestion[]> {
  const { lookupReturnReceipts } = await loadReturnsReadTransport()
  const rows = await lookupReturnReceipts({ query, limit })
  return (Array.isArray(rows) ? rows : []) as ReceiptSuggestion[]
}

// A typeahead row carries only header fields; the item lines the return is
// built from come from the ordinary sales read, by exact id.
async function loadSaleById(saleId: number | string, fresh = false): Promise<SaleRow | null> {
  const { getSales } = await loadSalesTransport()
  const rows = await getSales({ id: saleId }, { fresh })
  const list = (Array.isArray(rows) ? rows : []) as SaleRow[]
  return list.find((row) => String(row.id) === String(saleId)) || list[0] || null
}

async function loadExistingSaleReturns(saleId: number | string | null | undefined): Promise<ExistingReturnRow[]> {
  const { getReturns } = await loadReturnsReadTransport()
  const rows = await getReturns({ saleId })
  return (Array.isArray(rows) ? rows : []) as ExistingReturnRow[]
}

async function createReturnRequest(payload: ReturnCreatePayload): Promise<unknown> {
  const { createReturn } = await loadReturnsTransport()
  return createReturn(payload)
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function clampReturnQuantity(value: unknown, maxQuantity: number): number {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value || ''))
  const safeQuantity = Number.isFinite(parsed) ? parsed : 0
  return Math.max(0, Math.min(maxQuantity, safeQuantity))
}

function getSaleItemKey(item: SaleItemRow): string {
  return String(item.id || `p_${item.product_id}`)
}

function exactReturnQuantity(total: number, parts: number[]): number {
  const exact = subtractDecimalSum(total, parts)
  const quantity = Number(exact)
  if (!Number.isFinite(quantity) || subtractDecimalSum(quantity, [exact]) !== '0') throw new Error('return_v1_review_required')
  return quantity
}

// Legacy (v0) sales: the same exact decimal sum (0.2 + 0.1 is 0.3, so the
// last 0.1 of a 0.3 line stays selectable), without the v1 review refusal --
// an old row's float-noise quantity must not block the screen; the server's
// capacity check decides either way.
function legacyReturnQuantity(total: number, parts: number[]): number {
  return Number(subtractDecimalSum(total, parts))
}

// One sale line on the return screen: what already came back -- the recorded
// returns plus the units the import recorded (RET-B F4) -- and what is still
// returnable. The same terms the server's capacity check counts.
function lineReturnQuantities(item: SaleItemRow, recorded: number, v1: boolean): { alreadyQty: number; remaining: number } {
  const exact = v1 ? exactReturnQuantity : legacyReturnQuantity
  const alreadyQty = exact(recorded, [-toNumber(item.imported_returned_quantity)])
  return { alreadyQty, remaining: Math.max(0, exact(toNumber(item.quantity), [alreadyQty])) }
}

export default function NewReturnModal({ onClose, onSuccess, fmtUSD, notify, initialReceiptQuery }: NewReturnModalProps) {
  const { user, t, settings, fmtKHR, getPermissionTier } = useApp()
  useNoApprovalPopups()
  const canUseShifts = typeof getPermissionTier !== 'function' || getPermissionTier('pos') === 'full' || getPermissionTier('sales') === 'full'
  const T = (key: string, fallback: string): string => {
    const value = typeof t === 'function' ? t(key) : undefined
    return value && value !== key ? value : fallback
  }

  const OTHER_LABEL = T('reason_other', 'Other')
  const returnReasonPresets = useReturnReasonPresets(t)
  const RETURN_REASONS = normalizeReturnReasonList([...returnReasonPresets.customer, OTHER_LABEL])

  const [step,          setStep]          = useState<ModalStep>('items')
  const [searchQuery,   setSearchQuery]   = useState(() => String(initialReceiptQuery || '').trim())
  const [foundSale,     setFoundSale]     = useState<SaleRow | null>(null)
  const [searching,     setSearching]     = useState(false)
  const [selectedItems, setSelectedItems] = useState<SaleReturnItem[]>([])
  const [reason,        setReason]        = useState(RETURN_REASONS[0])
  const [customReason,  setCustomReason]  = useState('')
  const [reasonRefused, setReasonRefused] = useState(false)
  const [returnType,    setReturnType]    = useState<ReturnType>('restock')
  const [notes,         setNotes]         = useState('')
  const [submitting,    setSubmitting]    = useState(false)
  const [quote, setQuote] = useState<ReturnQuoteV1 | null>(null)
  // The replacement of a one-step exchange as the Worker priced and netted it, the customer's payment rows beside it, and the currency a
  // give-back (or an overpayment) is handed out in. All three are dropped the moment anything on the form changes (quoteIntent below).
  const [exchangeQuote, setExchangeQuote] = useState<ExchangeQuoteV1 | null>(null)
  const [payRows, setPayRows] = useState<SettlementRow[]>([])
  /** The refund lines once the cashier changed them; null shows the first line, all of it by the method the sale was paid with. */
  const [refundRows, setRefundRows] = useState<SettlementRow[] | null>(null)
  /** The sale was paid while this window was open, so another amount is paid back than the one reviewed. */
  const [refundDueChanged, setRefundDueChanged] = useState(false)
  const [changeCurrency, setChangeCurrency] = useState<ExchangeChangeCurrency>('USD')
  const [quoteBusy, setQuoteBusy] = useState(false)
  const [pendingV1, setPendingV1] = useState<PendingReturnCreateV1 | null>(null)
  const [reviewedPendingBody, setReviewedPendingBody] = useState<string | null>(null)
  const [pendingError, setPendingError] = useState('')
  const [pendingLoaded, setPendingLoaded] = useState(false)
  const [pendingQuoteRejected, setPendingQuoteRejected] = useState(false)
  const [sessionStale, setSessionStale] = useState(false)
  const lifecycle = useRef({ alive: true, generation: 0, scope: captureActorReadScope('returns') })
  const currentAuthority = captureActorReadScope('returns').authority
  const searchRequestRef = useRef(0)
  const searchInFlightRef = useRef(false)
  const submitInFlightRef = useRef(false)
  // SCAN1 F2: the legacy create's identity, one per intent. The UI stops
  // waiting at RETURN_CREATE_TIMEOUT_MS while the POST lives on for up to
  // 45 s, so a retry must resend the SAME id and return number (both are in
  // the Worker's digest) to be replayed instead of refunding twice.
  const legacyReturnIdentityRef = useRef<IntentIdentityRef<{ client_request_id: string; return_number: string }>['current']>(null)
  const [replacements, setReplacements] = useState<ReplacementLine[]>([])
  // The replacement is an ordinary sale, so it takes an ordinary tender.
  const [replacementPaymentMethod, setReplacementPaymentMethod] = useState<string>(PAYMENT_METHODS[0])
  // Receipt typeahead. suggestOpen is separate from suggestions.length so that
  // dismissing the list (Escape, or a pick) does not also throw away rows the
  // operator may want back on the next keystroke.
  const [suggestions, setSuggestions] = useState<ReceiptSuggestion[]>([])
  // The typed text the list on screen answers: Enter must not open a receipt found for what was typed before.
  const suggestionsForRef = useRef('')
  const [suggestOpen, setSuggestOpen] = useState(false)
  const [suggestLoading, setSuggestLoading] = useState(false)
  const [suggestIndex, setSuggestIndex] = useState(-1)
  const suggestRequestRef = useRef(0)
  // The replacement section owns ONE search over the whole catalog -- not one
  // search box per already-picked line, which is what forced the operator to
  // add a line before they could look for what should be on it.
  const [replacementQuery, setReplacementQuery] = useState('')
  const [replacementResults, setReplacementResults] = useState<ReplacementCandidate[]>([])
  // Same-name rows collapse to ONE title row; tapping it opens the shared
  // option sheet to choose branch / option / received date. A standalone
  // product opens the same sheet, so the flow never changes shape.
  const [replacementPicking, setReplacementPicking] = useState<ReplacementCandidate | null>(null)
  const [replacementSearching, setReplacementSearching] = useState(false)
  const [replacementSearched, setReplacementSearched] = useState(false)
  const [sameItemBusy, setSameItemBusy] = useState(false)
  useProductSearchIndex()
  const isKnownReason = RETURN_REASONS.includes(reason)
  useEffect(() => {
    lifecycle.current.alive = true
    return () => { lifecycle.current.alive = false; lifecycle.current.generation++ }
  }, [])
  useEffect(() => {
    if (!isActorReadScopeCurrent(lifecycle.current.scope, false)) {
      lifecycle.current.generation++
      invalidateTrackedRequest(searchRequestRef)
      invalidateTrackedRequest(suggestRequestRef)
      setSessionStale(true)
      setFoundSale(null); setSelectedItems([]); setSuggestions([]); setQuote(null); setPendingV1(null)
      return
    }
    const generation = lifecycle.current.generation
    const scope = captureActorReadScope('returns')
    void loadReturnsTransport().then(transport => {
      if (!lifecycle.current.alive || lifecycle.current.generation !== generation || !isActorReadScopeCurrent(scope, false)) return
      setPendingV1(transport.loadPendingReturnCreateV1(user?.id))
      setPendingError('')
      setPendingLoaded(true)
    }).catch(() => {
      if (lifecycle.current.alive && lifecycle.current.generation === generation && isActorReadScopeCurrent(scope, false)) setPendingError('return_v1_storage_failed')
    })
  }, [user?.id, currentAuthority])
  useEffect(() => {
    if (!reason || reason === OTHER_LABEL || isKnownReason) return
    setCustomReason((current) => current || reason)
    setReason(OTHER_LABEL)
  }, [OTHER_LABEL, isKnownReason, reason])

  // Ask the server as the operator types. Every request carries an id and only
  // the newest one is allowed to write state, so a slow early keystroke can
  // never overwrite the answer to a later, more specific one.
  useEffect(() => {
    const query = searchQuery.trim()
    if (foundSale || query.length < RECEIPT_SUGGEST_MIN_CHARS) {
      invalidateTrackedRequest(suggestRequestRef)
      setSuggestions([])
      setSuggestLoading(false)
      setSuggestIndex(-1)
      return
    }
    const requestId = beginTrackedRequest(suggestRequestRef)
    setSuggestLoading(true)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const rows = await withLoaderTimeout(
            () => lookupReceiptSuggestions(query, RECEIPT_SUGGEST_LIMIT),
            'Receipt lookup',
            RECEIPT_SUGGEST_TIMEOUT_MS,
          )
          if (!isTrackedRequestCurrent(suggestRequestRef, requestId)) return
          suggestionsForRef.current = query
          setSuggestions(rows)
          setSuggestOpen(true)
          setSuggestIndex(rows.length > 0 ? 0 : -1)
        } catch {
          if (!isTrackedRequestCurrent(suggestRequestRef, requestId)) return
          // A failed lookup is not an error the operator has to dismiss --
          // they can still type the full number and press Find, which reports
          // its own failure. Silently leaving the list empty is the honest
          // state: we do not know what matches.
          setSuggestions([])
          setSuggestIndex(-1)
        } finally {
          if (isTrackedRequestCurrent(suggestRequestRef, requestId)) setSuggestLoading(false)
        }
      })()
    }, RECEIPT_SUGGEST_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      invalidateTrackedRequest(suggestRequestRef)
    }
  }, [searchQuery, foundSale])

  // A caller that already knows the receipt (the Return button on a sale
  // detail or a receipt view) seeds searchQuery above, and that seed flows
  // through the SAME debounced lookup a typed query goes through: the modal
  // opens with the number already in the box and the matching receipt rows
  // listed, highlighted on the first one, so Enter or a tap confirms it. There
  // is deliberately no separate auto-open path -- a scan or a seed never
  // picks a record on the operator's behalf; they see the match and choose.

  const loadReplacementBatches = async (lineKey: string, productId: number | string, branchId: number | string | null) => {
    if (!branchId) return
    try {
      const { batches } = await getProductBatches(productId, branchId, true)
      setReplacements((prev) => prev.map((line) => line.key === lineKey
        ? { ...line, batches: (Array.isArray(batches) ? batches : []).filter((batch) => (Number(batch.quantity) || 0) > 0) }
        : line))
    } catch {
      // The lot list is an aid for the operator, not the authority: a
      // replacement with no hand-picked lot still drains FIFO on the server,
      // and a genuine shortfall comes back as the 409 the server raises.
    }
  }

  // One place a replacement line is born, whatever chose it: the catalog
  // search, or the one-tap "same item" shortcut for a straight swap.
  const addReplacementLine = (input: {
    productId: number | string
    productName: string
    branchId: number | string | null
    quantity: number
    catalogUsd: number | null
    catalogKhr: number | null
    batchId?: number | null
  }) => {
    const branchId = input.branchId || foundSale?.branch_id || null
    const key = `rep_${input.productId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    setReplacements((prev) => [...prev, {
      key,
      product_id: input.productId,
      product_name: input.productName,
      branch_id: branchId,
      batch_id: input.batchId ?? null,
      batches: [],
      quantity: Math.max(1, Math.floor(input.quantity) || 1),
      catalog_usd: input.catalogUsd,
      catalog_khr: input.catalogKhr != null && input.catalogKhr > 0 ? input.catalogKhr : null,
    }])
    void loadReplacementBatches(key, input.productId, branchId)
  }

  const addReplacementFromCandidate = (
    candidate: ReplacementCandidate,
    selection?: { branchId: string | null; batch?: { batchId: number } },
  ) => {
    addReplacementLine({
      productId: candidate.id,
      productName: String(candidate.name || '').trim() || String(candidate.id),
      // The branch the sheet resolved wins over the sale's own branch: the
      // replacement is drawn from wherever the operator was just looking at
      // stock, and the sheet refuses the warehouse for them.
      branchId: selection?.branchId ?? (foundSale?.branch_id || null),
      quantity: 1,
      catalogUsd: toNumber(candidate.selling_price_usd),
      catalogKhr: toNumber(candidate.selling_price_khr),
      batchId: selection?.batch?.batchId ?? null,
    })
  }

  // The straight swap -- the returned units back out as the same product. It lives INSIDE the replacement section (not under the
  // returned rows), so the section stays the one place a replacement is chosen. The row starts at the returned quantity, and the
  // returned units go out at the price the sale recorded; any units added beyond them are priced at the catalog price, which is
  // read here. That read needs the Products view, which a role with Returns alone does not have (403), so it can never be what the
  // shortcut depends on: when it is refused or fails, the price of the extras is unknown here -- they are posted with no price, the Worker
  // prices them at the catalog price, and the review shows its quote (resolveSameItemCatalog).
  const addReplacementSameItem = async (item: SaleReturnItem) => {
    if (!item.product_id || sameItemBusy) return
    setSameItemBusy(true)
    try {
      const catalog = await resolveSameItemCatalog(async () => {
        const { getProductsByIds } = await import('../../api/productReadTransport.ts')
        const payload = await getProductsByIds([item.product_id]) as { items?: ReplacementCandidate[] }
        return Array.isArray(payload?.items) ? payload.items[0] : null
      })
      if (!catalog) throw new Error(T('no_products_found', 'No products found. Try another name, SKU or barcode.'))
      addReplacementLine({
        productId: item.product_id as number | string,
        productName: String(item.product_name || item.name || '').trim(),
        branchId: item.branch_id || foundSale?.branch_id || null,
        quantity: item.returnQty || 1,
        catalogUsd: catalog.usd,
        catalogKhr: catalog.khr,
      })
    } catch (error) {
      notify(`${T('search_error', 'Search error')}: ${getLoaderErrorMessage(error, T('error', 'Error'))}`, 'error')
    } finally {
      setSameItemBusy(false)
    }
  }

  const updateReplacement = (lineKey: string, patch: Partial<ReplacementLine>) => {
    setReplacements((prev) => prev.map((line) => line.key === lineKey ? { ...line, ...patch } : line))
  }

  // The replacement section's own catalog search -- the whole catalog, by
  // name, SKU or barcode, exactly as POS searches it. It is deliberately not
  // scoped to the returned product: a customer swapping a faulty item for a
  // different one is the ordinary case, not the exception.
  const searchReplacementCatalog = async (scannedQuery?: string) => {
    const query = (scannedQuery ?? replacementQuery).trim()
    if (!query || replacementSearching) return
    if (scannedQuery != null) setReplacementQuery(query)
    setReplacementSearching(true)
    try {
      // As the till sends it: ids ranked on this device, the text itself only while the list is loading or has no match.
      const payload = await searchProducts({ ...productSearchRequest(query).params, page: 1, pageSize: 30 }) as { items?: ReplacementCandidate[] }
      const rows = Array.isArray(payload?.items) ? payload.items : []
      // Project rule (barcode-scan-select-then-confirm): a scan NEVER
      // auto-picks a product on any surface. The scanned/typed code becomes
      // the query and narrows the result list -- the operator still chooses
      // the row, because a replacement changes what the customer walks out
      // with and what the linked sale charges.
      setReplacementResults(rows)
      setReplacementSearched(true)
    } catch (error) {
      setReplacementResults([])
      setReplacementSearched(true)
      notify(`${T('search_error', 'Search error')}: ${getLoaderErrorMessage(error, T('error', 'Error'))}`, 'error')
    } finally {
      setReplacementSearching(false)
    }
  }
  // The scanner gun does what the camera does: the code becomes the replacement
  // query and narrows the list (the person still picks the row). A burst into a
  // returned quantity or a lot box is put back and moved here.
  const replacementSearchRef = useRef<HTMLInputElement | null>(null)
  useScannerWedge({
    enabled: step === 'items',
    searchRef: replacementSearchRef,
    onScan: (code: string, origin: ScanOrigin) => {
      void searchReplacementCatalog(code)
      if (origin === 'field') notify(T('scan_moved_to_search', 'Barcode moved to search'), 'info')
    },
  })
  const removeReplacement = (lineKey: string) => setReplacements((prev) => prev.filter((line) => line.key !== lineKey))

  // Load ONE sale (by exact id) and open the item step on it. Both entry
  // points end here: picking a typeahead row, and pressing Find/Enter on a
  // query that resolves to a single receipt.
  const openSaleForReturn = async (saleId: number | string) => {
    if (!beginSingleAction(searchInFlightRef)) return
    const requestId = beginTrackedRequest(searchRequestRef)
    setSearching(true)
    setSuggestOpen(false)
    try {
      const found = await withLoaderTimeout(
        () => loadSaleById(saleId),
        'Return sale search',
        RETURN_SALE_SEARCH_TIMEOUT_MS,
      )
      if (!isTrackedRequestCurrent(searchRequestRef, requestId)) return
      if (found) {
        const items = Array.isArray(found.items) ? found.items : []
        const alreadyReturned: ReturnedQuantityMap = {}
        try {
          const existingReturns = await withLoaderTimeout(
            () => loadExistingSaleReturns(found.id),
            'Return history lookup',
            RETURN_HISTORY_LOOKUP_TIMEOUT_MS,
          )
          if (!isTrackedRequestCurrent(searchRequestRef, requestId)) return
          ;(existingReturns || []).forEach((ret) => {
            if ((ret.status || 'completed') === 'cancelled') return
            ;(ret.items || []).forEach((ri) => {
              const key = ri.sale_item_id || `p_${ri.product_id}`
              alreadyReturned[key] = Number(found.money_precision_version) === 1
                ? exactReturnQuantity(alreadyReturned[key] || 0, [-toNumber(ri.quantity)])
                : legacyReturnQuantity(alreadyReturned[key] || 0, [-toNumber(ri.quantity)])
            })
          })
        } catch (error) {
          if (!isTrackedRequestCurrent(searchRequestRef, requestId)) return
          notify(
            T('return_history_lookup_failed', 'Could not verify previous returns for this sale. Please try again before creating a return.'),
            'error',
          )
          return
        }
        if (!isTrackedRequestCurrent(searchRequestRef, requestId)) return
        setFoundSale(found)
        setSelectedItems(items.map((item) => {
          const key = getSaleItemKey(item)
          const { alreadyQty, remaining } = lineReturnQuantities(item, alreadyReturned[key] || 0, Number(found.money_precision_version) === 1)
          return {
            ...item,
            alreadyQty,
            remaining,
            returnQty: 0,
            included: remaining > 0,
            return_to_stock: true,
            stock_action: 'restock' as ReturnStockAction,
            condition_tag: DEFAULT_STOCK_CONDITION_TAG,
            damaged_disposition: 'keep' as DamagedDisposition,
            lotOptions: [],
            pickedBatchId: null,
          }
        }))
        setStep('items')
        // Lines the sale cannot place in a lot need one named before they can
        // be restocked, so fetch what this product HAS at the branch. Every
        // active lot is offered, not only the ones with stock left: an empty
        // lot is exactly where returned units of that lot belong.
        void Promise.all(items.map(async (item, index) => {
          const lotKnown = toNumber(item.batch_id) > 0 || toNumber(item.lot_allocation_count) > 0 || soldFromDamaged(item)
          const branchId = item.branch_id || found.branch_id || null
          if (lotKnown || !item.product_id || !branchId) return
          try {
            const { batches } = await getProductBatches(item.product_id, branchId, false)
            if (!isTrackedRequestCurrent(searchRequestRef, requestId)) return
            setSelectedItems((prev) => prev.map((row, i) => i === index ? { ...row, lotOptions: Array.isArray(batches) ? batches : [] } : row))
          } catch { /* leave the line without options; the server refuses it rather than guessing */ }
        }))
      } else {
        if (!isTrackedRequestCurrent(searchRequestRef, requestId)) return
        notify(T('sale_not_found', 'Sale not found. Try the receipt number or sale ID.'), 'error')
      }
    } catch (error) {
      if (!isTrackedRequestCurrent(searchRequestRef, requestId)) return
      notify((T('search_error','Search error') || T('error','Error')) + ': ' + getLoaderErrorMessage(error, T('error', 'Error')), 'error')
    } finally {
      if (isTrackedRequestCurrent(searchRequestRef, requestId)) {
        finishSingleAction(searchInFlightRef)
        setSearching(false)
      }
    }
  }

  // Find/Enter without a highlighted row. If the debounced list already holds
  // exactly one match we take it; otherwise we ask the server for this exact
  // query rather than guessing off a stale list -- pressing Enter faster than
  // the debounce must not mean "not found".
  const handleSearch = async () => {
    const query = searchQuery.trim()
    if (!query) return
    const listed = suggestionsForRef.current === query ? suggestions : []
    if (suggestIndex >= 0 && listed[suggestIndex]) {
      await openSaleForReturn(listed[suggestIndex].id)
      return
    }
    if (listed.length === 1) {
      await openSaleForReturn(listed[0].id)
      return
    }
    if (listed.length > 1) {
      setSuggestOpen(true)
      notify(T('receipt_pick_one', 'Several receipts match. Pick the one you mean from the list.'), 'info')
      return
    }
    setSuggestLoading(true)
    try {
      const rows = await withLoaderTimeout(
        () => lookupReceiptSuggestions(query, RECEIPT_SUGGEST_LIMIT),
        'Receipt lookup',
        RECEIPT_SUGGEST_TIMEOUT_MS,
      )
      suggestionsForRef.current = query
      setSuggestions(rows)
      setSuggestIndex(rows.length > 0 ? 0 : -1)
      if (rows.length === 1) {
        await openSaleForReturn(rows[0].id)
        return
      }
      if (rows.length > 1) {
        setSuggestOpen(true)
        notify(T('receipt_pick_one', 'Several receipts match. Pick the one you mean from the list.'), 'info')
        return
      }
      notify(T('sale_not_found', 'Sale not found. Try the receipt number or sale ID.'), 'error')
    } catch (error) {
      notify((T('search_error','Search error') || T('error','Error')) + ': ' + getLoaderErrorMessage(error, T('error', 'Error')), 'error')
    } finally {
      setSuggestLoading(false)
    }
  }

  // Arrow keys walk the list, Enter takes the highlighted row (or falls back
  // to the resolve-then-open path above), Escape dismisses without clearing
  // what was typed.
  const handleSearchKeyDown = (event: { key: string; preventDefault: () => void }) => {
    if (event.key === 'ArrowDown' && suggestions.length > 0) {
      event.preventDefault()
      setSuggestOpen(true)
      setSuggestIndex((current) => (current + 1) % suggestions.length)
      return
    }
    if (event.key === 'ArrowUp' && suggestions.length > 0) {
      event.preventDefault()
      setSuggestOpen(true)
      setSuggestIndex((current) => (current <= 0 ? suggestions.length - 1 : current - 1))
      return
    }
    if (event.key === 'Escape' && suggestOpen) {
      event.preventDefault()
      setSuggestOpen(false)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      void handleSearch()
    }
  }

  const handleReturnTypeChange = (v: ReturnType) => {
    setReturnType(v)
    const action: ReturnStockAction = v === 'restock' ? 'restock' : 'none'
    setSelectedItems((prev) => prev.map((it) => ({ ...it, return_to_stock: action === 'restock', stock_action: action })))
  }

  const toggleIncluded = (idx: number) => {
    setSelectedItems((prev) => prev.map((it, i) => {
      if (i !== idx) return it
      const nowIncluded = !it.included
      return { ...it, included: nowIncluded, returnQty: nowIncluded ? (it.remaining || 0) : 0 }
    }))
  }

  const updateItemQty = (idx: number, val: unknown) => {
    const max = toNumber(selectedItems[idx]?.remaining ?? selectedItems[idx]?.quantity ?? Number.POSITIVE_INFINITY)
    const qty = clampReturnQuantity(val, max)
    setSelectedItems((prev) => prev.map((it, i) =>
      i === idx ? { ...it, returnQty: qty, included: qty > 0 } : it
    ))
  }

  const updateItemAction = (idx: number, action: ReturnStockAction) => {
    setSelectedItems((prev) => prev.map((it, i) => i === idx ? {
      ...it, stock_action: action, return_to_stock: action === 'restock',
      // Landing on 'damaged' always starts on the SAME default the server
      // resolves an old client's absent fields to -- kept, tagged 'damaged'.
      ...(action === 'damaged' && it.stock_action !== 'damaged'
        ? { condition_tag: DEFAULT_STOCK_CONDITION_TAG, damaged_disposition: 'keep' as DamagedDisposition }
        : {}),
    } : it))
  }

  // The StockConditionTagRow's own value model: '' = "Remove entirely" (no
  // tag, destroyed immediately, a booked loss), a tag = "Keep in group as
  // <tag>" (held). See planDamagedReturnLine's transition table.
  const updateItemDamagedChoice = (idx: number, value: string) => {
    setSelectedItems((prev) => prev.map((it, i) => i === idx ? {
      ...it,
      damaged_disposition: (value ? 'keep' : 'remove') as DamagedDisposition,
      condition_tag: value || it.condition_tag || DEFAULT_STOCK_CONDITION_TAG,
    } : it))
  }

  const updateItemLot = (idx: number, batchId: number | null) => {
    setSelectedItems((prev) => prev.map((it, i) => i === idx ? { ...it, pickedBatchId: batchId } : it))
  }

  const selectAll = () => setSelectedItems((prev) => prev.map((it) =>
    it.remaining > 0 ? { ...it, included: true, returnQty: it.remaining, return_to_stock: returnType === 'restock', stock_action: (returnType === 'restock' ? 'restock' : 'none') as ReturnStockAction } : it
  ))
  const clearAll  = () => setSelectedItems((prev) => prev.map((it) => ({ ...it, included: false, returnQty: 0 })))

  const activeItems    = selectedItems.filter((it) => it.included && (it.returnQty || 0) > 0)
  const isV1Sale = Number(foundSale?.money_precision_version) === 1
  const unsupportedMoneyVersion = foundSale?.money_precision_version != null && ![0, 1].includes(Number(foundSale.money_precision_version))
  const totalRefund    = isV1Sale ? (quote?.total_refund_usd ?? 0) : refundTotalUsd(activeItems.map((it) => ({ unitUsd: toNumber(it.applied_price_usd), quantity: it.returnQty })))
  const refundDue = foundSale ? saleRefundDue(foundSale as ReceiptTotalsSale, totalRefund) : { dueUsd: 0, rate: 4100 }
  const refundCashUsd = refundDue.dueUsd
  const totalRefundKhr = isV1Sale ? (quote?.total_refund_khr ?? 0) : activeItems.reduce((s, it) => s + toNumber(it.applied_price_khr) * it.returnQty, 0)
  // What each replacement unit goes out at: the units a returned unit of the same product covers at the price the sale recorded,
  // every other unit (extra units, another product) at the catalog price. A row with both kinds is sent as one line of each.
  const replacementPlan = planReplacementParts(
    replacements.map((line) => ({ key: line.key, productId: line.product_id, quantity: line.quantity, catalogUsd: line.catalog_usd, catalogKhr: line.catalog_khr })),
    activeItems.map((it) => ({ productId: it.product_id, quantity: it.returnQty, soldUsd: it.applied_price_usd, soldKhr: it.applied_price_khr })),
    toNumber(foundSale?.exchange_rate),
  )
  const partsOf = (line: ReplacementLine) => replacementPlan.get(line.key) ?? []
  const replacementTotalUsd = replacementRowsTotalUsd(replacements.map((line) => replacementPartsTotalUsd(partsOf(line))))
  // A price this screen does not know is never shown as a figure: the row says "Catalog price" and the Worker's quote names the amount.
  const catalogPriceLabel = T('replacement_price_catalog', 'Catalog price')
  const usdOrCatalog = (value: number | null) => value == null ? catalogPriceLabel : fmtUSD(value)
  // A money-v1 sale carries its replacement in the same call as the return: the Worker prices these lines, nets them against the refund and
  // takes the customer's payment (or hands the difference back) in one step. A part at the catalog price posts no price of its own.
  const configuredMethods = configuredSettlementMethods(settings?.pos_payment_methods)
  const replacementLinesV1 = isV1Sale ? exchangeReplacementItems(replacements, partsOf) : []
  const exchangeActive = replacementLinesV1.length > 0
  const methodKinds = parsePaymentMethodKinds(settings?.pos_payment_method_kinds)
  const exchangePayIssue = exchangeActive && exchangeQuote ? exchangePaymentIssue(payRows, exchangeQuote, configuredMethods, methodKinds) : null
  // How the money is paid back (an exchange settles its difference in its own section below).
  const asksRefundMethods = !!foundSale && replacements.length === 0 && configuredMethods.length > 0
  const refundMethods = { configured: configuredMethods, kinds: methodKinds }
  const refundLoweredUsd = Math.max(0, roundMoney4(totalRefund - refundCashUsd))
  const shownRefundRows = refundRows ?? (foundSale ? initialRefundRows(refundDue, salePaidParts(foundSale), refundMethods) : [])
  const refundIssue = asksRefundMethods ? refundPartsIssue(shownRefundRows, refundDue, refundMethods) : null
  const refundBody = asksRefundMethods ? { refund_payments: refundPartsBody(shownRefundRows, configuredMethods) } : {}
  const finalReason    = reason === OTHER_LABEL ? customReason.trim() : reason
  const refuseReason = () => { setReasonRefused(true); document.getElementById('new-return-reason')?.focus() }
  const quoteIntent = JSON.stringify([foundSale?.id, activeItems.map(it => [it.id, it.returnQty, it.stock_action, it.pickedBatchId]), finalReason, notes, returnType, replacements])
  const quoteIntentRef = useRef(quoteIntent)
  quoteIntentRef.current = quoteIntent
  const reviewedIntentRef = useRef<string | null>(null)
  useEffect(() => { setQuote(null); setExchangeQuote(null); setPayRows([]); setRefundRows(null); setRefundDueChanged(false); reviewedIntentRef.current = null }, [quoteIntent])

  /** The Worker refused parts that add up on this page: the sale is read again, and a new amount is shown to be paid back. The rest of the form stays. */
  const showChangedRefundDue = async (error: unknown, current: () => boolean): Promise<boolean> => {
    if (returnRefusalCode(error) !== 'return_refund_parts_total' || !foundSale?.id || refundIssue) return false
    const sale = await withLoaderTimeout(() => loadSaleById(foundSale.id!, true), 'Return sale search', RETURN_SALE_SEARCH_TIMEOUT_MS).catch(() => null)
    if (!sale || !current() || saleRefundDue(sale as ReceiptTotalsSale, totalRefund).dueUsd === refundDue.dueUsd) return false
    setFoundSale(sale); setRefundRows(null); setRefundDueChanged(true)
    return true
  }

  /** The Worker's refund changed since the review: the saved request is released and the form is reviewed again. */
  const reviewReturnAgain = async () => {
    if (!pendingV1 || submitting) return
    const scope = captureActorReadScope('returns'), generation = lifecycle.current.generation
    const current = () => lifecycle.current.alive && lifecycle.current.generation === generation && isActorReadScopeCurrent(scope, false)
    setSubmitting(true)
    try {
      const transport = await loadReturnsTransport()
      if (!current()) return
      const recovery = transport.authorizeReturnCreateRecovery(user?.id, pendingV1, reviewedPendingBody === pendingV1.bodyJson)
      await transport.clearPendingReturnCreateV1(user?.id, pendingV1, recovery)
      // What changed can be a payment, and the amount to pay back is worked out from this sale.
      const sale = foundSale?.id ? await loadSaleById(foundSale.id, true).catch(() => null) : null
      if (!current()) return
      if (sale) setFoundSale(sale)
      setPendingV1(null); setPendingQuoteRejected(false); setQuote(null); reviewedIntentRef.current = null
      setStep('items')
    } catch (error) { if (current()) notify(getLoaderErrorMessage(error), 'error') } finally { if (current()) setSubmitting(false) }
  }

  // Every line that still owes an answer about WHICH lot. Restock is the only
  // action that puts units back on a shelf, so it is the only one that needs
  // one; the server refuses the same lines (return_lot_required), this is
  // just the operator finding out before they press Confirm.
  const lineNeedsLot = (item: SaleReturnItem): boolean => item.stock_action === 'restock' && returnLineNeedsLotPick({
    originalBatchId: toNumber(item.batch_id) > 0 ? item.batch_id : (toNumber(item.lot_allocation_count) > 0 ? 1 : null),
    pickedBatchId: item.pickedBatchId,
    lotOptionCount: item.lotOptions.length,
  })
  const itemsMissingLot = activeItems.filter(lineNeedsLot)
  const replacementsMissingLot = replacements.filter((line) => line.batches.length > 0 && line.batch_id == null)

  const handleSubmit = async () => {
    if (!pendingLoaded || pendingError) return
    if (sessionStale || !isActorReadScopeCurrent(lifecycle.current.scope, false)) return
    if (pendingV1 || isV1Sale || unsupportedMoneyVersion) {
      await submitNetReturn()
      return
    }
    if (!activeItems.length) { notify(T('select_items_to_return','Select at least one item to return.'), 'error'); return }
    if (!finalReason) { refuseReason(); notify(T('return_reason','Please provide a return reason.'), 'error'); return }
    if (itemsMissingLot.length || replacementsMissingLot.length) {
      notify(T('lot_required', 'Pick the received date for every line first — stock never goes back to, or comes out of, unspecified stock.'), 'error')
      return
    }
    if (!beginSingleAction(submitInFlightRef)) return
    setSubmitting(true)
    try {
      const legacyReturnIntent = {
          sale_id:          foundSale?.id   || null,
          receipt_number:   foundSale?.receipt_number || null,
          cashier_id:       user?.id,
          cashier_name:     user?.name || user?.username,
          customer_name:    foundSale?.customer_name || null,
          branch_id:        foundSale?.branch_id || null,
          reason:           finalReason,
          return_type:      returnType,
          notes:            notes || null,
          total_refund_usd: totalRefund,
          total_refund_khr: totalRefundKhr,
          exchange_rate:    toNumber(foundSale?.exchange_rate) || 4100,
          items: activeItems.map((it) => ({
            sale_item_id:      it.id || null,
            product_id:        it.product_id,
            product_name:      it.product_name || it.name,
            quantity:          it.returnQty,
            applied_price_usd: toNumber(it.applied_price_usd),
            applied_price_khr: toNumber(it.applied_price_khr),
            // Acquisition costs come from the server's recorded sale/lot, not
            // a possibly redacted or stale product snapshot in this browser.
            return_to_stock:   it.return_to_stock !== false,
            stock_action:      it.stock_action,
            // The tag always rides along, even under "Remove entirely" --
            // it still stamps the held-then-disposed row and its write_off's
            // reason (see planDamagedReturnLine); only disposition decides
            // whether the row stays open.
            ...(it.stock_action === 'damaged' ? {
              condition_tag: it.condition_tag || DEFAULT_STOCK_CONDITION_TAG,
              damaged_disposition: it.damaged_disposition,
            } : {}),
            branch_id:         it.branch_id || foundSale?.branch_id || null,
            // Sent ONLY for a line the sale itself cannot place. When the
            // sale knows the lot(s), the server restocks exactly those --
            // including a multi-lot split an operator pick would collapse.
            ...(it.pickedBatchId != null ? { batch_id: it.pickedBatchId } : {}),
          })),
          ...(replacements.length ? {
            replacement_items: replacements.flatMap((line) => partsOf(line).map((part) => ({
              product_id: line.product_id,
              product_name: line.product_name,
              branch_id: line.branch_id,
              batch_id: line.batch_id,
              quantity: part.quantity,
              // No price known (the catalog could not be read for a "Same item" extra): none is posted and the Worker uses the catalog price.
              ...(part.priceUsd != null ? { applied_price_usd: part.priceUsd } : {}),
              // No riel price known (the sale line or the catalog has none): left out, and the Worker uses the catalog riel price.
              ...(part.priceUsd != null && part.priceKhr != null ? { applied_price_khr: part.priceKhr } : {}),
            }))),
            replacement_payment_method: replacementPaymentMethod,
          } : {}),
          ...refundBody,
      }
      const legacyReturnIdentity = identityForIntent(legacyReturnIdentityRef, legacyReturnIntent, () => ({
        client_request_id: createClientRequestId('return'),
        return_number: `RET-${businessDateTimeId()}`,
      }))
      const result = await withWriteTimeout(
        () => createReturnRequest({ ...legacyReturnIntent, ...legacyReturnIdentity }),
        'Create return',
        RETURN_CREATE_TIMEOUT_MS,
        (key: string) => T(key, ''),
      )
      // Committed: the next return, even an identical one, is a new request.
      legacyReturnIdentityRef.current = null
      const response = (result || {}) as { replacementReceiptNumber?: string | null }
      notify(response.replacementReceiptNumber
        ? `${T('return_processed_with_receipt', 'Return processed. Replacement sale receipt')}: ${response.replacementReceiptNumber}`
        : T('sale_complete','Return processed successfully'))
      window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'returns' } }))
      window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'inventory' } }))
      window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'sales' } }))
      // The save already succeeded server-side, so the modal can close (and
      // show the success state) immediately -- Returns.tsx's list refetch,
      // history snapshot fetch and undo-entry push run in the background
      // instead of holding the modal open for them (same pattern as
      // Products.tsx's row patch replacing a full-page reload).
      onClose()
      void Promise.resolve(onSuccess?.(result))
    } catch (error) {
      if (await showChangedRefundDue(error, () => lifecycle.current.alive)) return
      // A replacement line the Worker refuses (its branch is the warehouse)
      // is shown as the same pack sentence the replacement picker greys the
      // warehouse pill with, in whichever language is active.
      notify((T('error','Error') || 'Error') + ': ' + (returnRefusalText(error, T) ?? localizeBranchRuleError(getLoaderErrorMessage(error, T('error', 'Error')), (key: string) => T(key, ''))), 'error')
    } finally {
      finishSingleAction(submitInFlightRef)
      setSubmitting(false)
    }
  }

  // Backdrop/X close should not fire while a submit is in flight -- same
  // guard ReceiveBatchModal.tsx/ManageBatchesModal.tsx/InventoryBatchModal.tsx
  // already use for this exact reason (an outside click or the X button
  // used to close the modal mid-request even though the Confirm button
  // itself was correctly disabled during `submitting`).
  // S4-21: what an accidental dismissal would really cost here is the
  // looked-up receipt plus every line, lot, reason and replacement chosen
  // against it -- minutes of work at a counter. A receipt number typed and
  // nothing else is NOT worth a prompt (retyping it is the same keystrokes),
  // so the guard starts once a sale is actually loaded and something has
  // been chosen on it.
  const returnDirty = Boolean(foundSale) && (
    activeItems.length > 0
    || replacements.length > 0
    || notes.trim().length > 0
    || customReason.trim().length > 0
  )

  const reviewReturn = async () => {
    if (!pendingLoaded || pendingError) return
    if (!activeItems.length) { notify(T('select_items_to_return', 'Select at least one item to return.'), 'error'); return }
    if (!finalReason) { refuseReason(); notify(T('return_reason', 'Please provide a return reason.'), 'error'); return }
    if (itemsMissingLot.length || replacementsMissingLot.length) {
      notify(T('lot_required', 'Pick the received date for every line first — stock never goes back to, or comes out of, unspecified stock.'), 'error')
      return
    }
    if (pendingV1 || sessionStale || unsupportedMoneyVersion) return
    if (isV1Sale) {
      if (pendingError) { notify(T(pendingError, 'The original return request could not be saved safely. No new request was sent.'), 'error'); return }
      if (!beginSingleAction(submitInFlightRef)) return
      const generation = lifecycle.current.generation
      const scope = captureActorReadScope('returns')
      const intent = quoteIntent
      const current = () => lifecycle.current.alive && lifecycle.current.generation === generation && isActorReadScopeCurrent(scope, false) && quoteIntentRef.current === intent
      setQuoteBusy(true)
      try {
        const transport = await loadReturnsTransport()
        if (!current()) return
        const quoted = activeItems.map(it => ({ sale_item_id: Number(it.id), quantity: it.returnQty }))
        const next = exchangeActive
          ? await withLoaderTimeout(() => transport.getReturnExchangeQuoteV1(Number(foundSale?.id), quoted, replacementLinesV1), 'Return quote', RETURN_HISTORY_LOOKUP_TIMEOUT_MS)
          : { quote: await withLoaderTimeout(() => transport.getReturnQuoteV1(Number(foundSale?.id), quoted), 'Return quote', RETURN_HISTORY_LOOKUP_TIMEOUT_MS), exchange: null }
        if (!current()) return
        setQuote(next.quote); setExchangeQuote(next.exchange); setPayRows(next.exchange ? initialExchangePayRows(next.exchange, configuredMethods) : []); setRefundRows(null)
        reviewedIntentRef.current = intent; setStep('confirm')
      } catch (error) {
        if (current()) { setQuote(null); notify(T((error as { code?: string })?.code || 'return_v1_review_required', getLoaderErrorMessage(error)), 'error') }
      } finally {
        finishSingleAction(submitInFlightRef)
        if (lifecycle.current.alive && lifecycle.current.generation === generation && isActorReadScopeCurrent(scope, false)) setQuoteBusy(false)
      }
      return
    }
    setStep('confirm')
  }

  const submitNetReturn = async () => {
    if (sessionStale || !isActorReadScopeCurrent(lifecycle.current.scope, false) || !beginSingleAction(submitInFlightRef)) return
    const scope = captureActorReadScope('returns'), generation = lifecycle.current.generation
    const current = () => lifecycle.current.alive && lifecycle.current.generation === generation && isActorReadScopeCurrent(scope, false)
    let attempted: AttemptedReturnRequest | null = null
    setSubmitting(true)
    try {
      const transport = await loadReturnsTransport()
      if (!current()) return
      let pending = pendingV1 || transport.loadPendingReturnCreateV1(user?.id)
      const recovery = pending ? transport.authorizeReturnCreateRecovery(user?.id, pending, reviewedPendingBody === pending.bodyJson) : undefined
      setReviewedPendingBody(null)
      if (!pending) {
        if (!isV1Sale || !quote || reviewedIntentRef.current !== quoteIntent || pendingError) throw Object.assign(new Error('return_v1_review_required'), { code: 'return_v1_review_required' })
        if (!activeItems.length || !finalReason || itemsMissingLot.length || (exchangeActive && !exchangeQuote)) throw Object.assign(new Error('return_v1_review_required'), { code: 'return_v1_review_required' })
        // The payment is checked before anything is frozen: a short or malformed tender is the operator's to fix on this screen, not a saved request.
        if (exchangeActive && exchangePayIssue) throw Object.assign(new Error('return_exchange_payment'), { code: exchangePayIssue === 'short' ? 'return_exchange_payment_short' : exchangePayIssue === 'riel_cash' ? 'riel_cash_not_hundreds' : 'return_exchange_payment_invalid' })
        if (refundIssue) throw Object.assign(new Error('return_refund_parts'), { code: refundIssueCode(refundIssue) })
        pending = await transport.prepareReturnCreateV1(user?.id, {
          reason: finalReason, return_type: returnType, notes: notes || null,
          branch_id: foundSale?.branch_id || null,
          items: activeItems.map(it => ({ sale_item_id: Number(it.id), product_id: it.product_id, quantity: it.returnQty,
            stock_action: it.stock_action, return_to_stock: it.stock_action === 'restock', branch_id: it.branch_id || foundSale?.branch_id || null,
            ...(it.stock_action === 'damaged' ? {
              condition_tag: it.condition_tag || DEFAULT_STOCK_CONDITION_TAG,
              damaged_disposition: it.damaged_disposition,
            } : {}),
            ...(it.pickedBatchId != null ? { batch_id: it.pickedBatchId } : {}) })),
          ...refundBody,
        }, quote, exchangeActive && exchangeQuote
          ? { quote: exchangeQuote, payment: exchangePaymentBody(payRows, exchangeQuote, configuredMethods, changeCurrency), lines: replacementLinesV1 }
          : null)
        if (!current()) return
        setPendingV1(pending)
      }
      attempted = { pending, recovery }
      const result = await withLoaderTimeout(() => transport.submitReturnCreateV1(user?.id, pending!, recovery), 'Create net return', RETURN_CREATE_TIMEOUT_MS)
      if (!current()) return
      await transport.clearPendingReturnCreateV1(user?.id, pending, recovery)
      if (!current()) return
      setPendingV1(null)
      notify(T('record_kind_return_created', 'Return recorded'), 'success')
      for (const channel of ['returns', 'inventory', 'sales']) window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel } }))
      // Same close-before-refetch as handleSubmit above: the save already
      // succeeded, so the modal closes immediately and the list refetch runs
      // in the background instead of holding the modal open for it.
      if (current()) onClose()
      void Promise.resolve(onSuccess?.(result))
    } catch (error) {
      if (!current()) return
      // Unknown, permission and capability failures never rewrite/remove the
      // frozen request: an earlier timed-out attempt could already be committed.
      if (await releaseRefusedReturnRequest(error, attempted, async (saved, recovery) => { await (await loadReturnsTransport()).clearPendingReturnCreateV1(user?.id, saved, recovery) })) {
        if (!current()) return
        setPendingV1(null); setReviewedPendingBody(null)
        if (await showChangedRefundDue(error, current) || !current()) return
      }
      setPendingQuoteRejected((error as { returnV1QuoteRejected?: boolean })?.returnV1QuoteRejected === true)
      notify(saleSubmitRefusalText(error, (key) => T(key, ''), { canOpen: canUseShifts }) ?? T(returnRefusalCode(error) || 'return_v1_pending', getLoaderErrorMessage(error)), 'error')
    } finally {
      finishSingleAction(submitInFlightRef)
      if (current()) setSubmitting(false)
    }
  }

  // The two notices hold no field: the X above the window is their one close.
  if (sessionStale || !isActorReadScopeCurrent(lifecycle.current.scope, false)) return (
    <Modal title={T('new_return', 'New Return')} onClose={onClose} size="sm" unsavedChanges="read-only">
      <p role="status" className="text-sm"><Sentences text={T('return_v1_session_changed', 'Your session changed. Close and reopen this return before continuing.')} /></p>
    </Modal>
  )

  const pendingReview = pendingV1 ? JSON.parse(pendingV1.bodyJson) as { return_number: string; reason?: string; expected_quote: ReturnQuoteV1; items: Array<{ sale_item_id: number; quantity: number; stock_action: string }> } : null
  const khr = (value: number): string => (typeof fmtKHR === 'function' ? fmtKHR(value) : `${formatMoneyNumber(value)}៛`)
  if (pendingV1 && pendingReview) return (
    <Modal title={T('new_return', 'New Return')} onClose={onClose} size="sm" closeDisabled={submitting} unsavedChanges="read-only">
        <p role="status" className="mb-4 text-sm"><Sentences text={T('return_v1_pending', 'An earlier return has an unknown outcome. Retry only the saved original request.')} /></p>
        <div className="mb-3 max-h-64 overflow-auto rounded border p-3 text-sm">
          <p className="break-all">{T('return_number', 'Return #')}: {pendingReview.return_number}</p>
          <p>{T('refund_amount', 'Refund Amount')}: {fmtUSD(pendingReview.expected_quote.total_refund_usd)} / {khr(pendingReview.expected_quote.total_refund_khr)}</p>
          <p className="break-words">{T('reason', 'Reason')}: {pendingReview.reason}</p>
          <ul className="mt-2 space-y-1">{pendingReview.items.map(item => <li key={item.sale_item_id}>#{item.sale_item_id} · {T('quantity', 'Quantity')}: {item.quantity} · {T('stock_action', 'Stock action')}: {T(item.stock_action, item.stock_action)}</li>)}</ul>
        </div>
        <details className="mb-3"><summary className="cursor-pointer text-sm">{T('details', 'Details')}</summary><pre tabIndex={0} className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border p-2 text-xs">{JSON.stringify(JSON.parse(pendingV1.bodyJson), null, 2)}</pre></details>
        <label className="mb-4 flex items-start gap-2 text-sm"><input type="checkbox" disabled={submitting} checked={reviewedPendingBody === pendingV1.bodyJson} onChange={event => setReviewedPendingBody(event.target.checked ? pendingV1.bodyJson : null)} />{T('confirm', 'Confirm')}: {T('retry_original_request', 'Retry original request')}</label>
        <button type="button" disabled={submitting || reviewedPendingBody !== pendingV1.bodyJson} onClick={submitNetReturn} className="btn-primary w-full">{submitting ? T('submitting', 'Processing…') : T('retry_original_request', 'Retry original request')}</button>
        {pendingQuoteRejected && <button type="button" disabled={submitting} className="btn-secondary mt-3 w-full" onClick={reviewReturnAgain}>{T('return_v1_review_required', 'Review the current server refund before confirming.')}</button>}
    </Modal>
  )

  const reasonLabel = T('return_reason', 'Return Reason')
  const notesLabel = T('return_notes', 'Notes')
  const returnTypes = ([
    ['restock', T('return_type_restock', 'Restock'), T('return_type_restock_desc', 'Items back to inventory')],
    ['writeoff', T('return_type_writeoff', 'Write Off'), T('return_type_writeoff_desc', 'Lost / damaged goods')],
    ['refund', T('return_type_refund', 'Refund Only'), T('return_type_refund_desc', 'Refund with no stock change')],
  ] as Array<[ReturnType, string, string]>)
  const iconActionClass = 'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-gray-700'

  return (
    <Modal
      title={T('new_return', 'New Return')}
      onClose={onClose}
      size="lg"
      closeDisabled={submitting}
      unsavedChanges={{ dirty: returnDirty }}
    >
      <div className="space-y-3">
        {pendingError && <p role="alert" className="ui-error"><Sentences text={T('return_v1_storage_failed', 'The original return request could not be saved safely. No new request was sent.')} /></p>}

        {/* The modal opens on real content: the receipt search, and under it
            the items of whichever sale gets picked. Finding the sale is the
            top of this one screen, not a separate step in front of it. */}
        {step === 'items' && (
          <div className="space-y-3">
            {foundSale ? (
              <div className="flex items-center gap-2 rounded-xl bg-green-50 py-2 pl-3 pr-1 dark:bg-green-900/20">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1 text-sm font-semibold text-green-700 dark:text-green-400"><Check className="h-4 w-4 shrink-0" aria-hidden="true" /> <span className="min-w-0 break-all">{foundSale.receipt_number}</span></div>
                  <div className="mt-0.5 text-xs text-green-600 dark:text-green-400">
                    {fmtTime(foundSale.created_at)} · {foundSale.customer_name || T('walk_in', 'General')} · {fmtUSD(foundSale.total_usd || 0)}
                  </div>
                </div>
                <button
                  type="button"
                  className={iconActionClass}
                  aria-label={T('change_sale', 'Change sale')}
                  title={T('change_sale', 'Change sale')}
                  disabled={submitting}
                  onClick={() => { invalidateTrackedRequest(searchRequestRef); finishSingleAction(searchInFlightRef); setSearching(false); setFoundSale(null); setSelectedItems([]); setReplacements([]) }}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                {/* The matching receipts appear as they are typed -- part of a
                    number is enough, and the date/customer/total on each row
                    is what tells two similar receipts apart. */}
                <div className="relative flex items-center gap-2">
                  <SearchInput
                    id="return-receipt-search"
                    value={searchQuery}
                    onChange={(value) => { setSearchQuery(value); setSuggestOpen(true) }}
                    placeholder={T('search_receipt_or_id', 'Search by receipt number or sale ID')}
                    onFocus={() => { if (suggestions.length > 0) setSuggestOpen(true) }}
                    onKeyDown={handleSearchKeyDown}
                    role="combobox"
                    aria-expanded={suggestOpen && suggestions.length > 0}
                    aria-controls="return-receipt-suggestions"
                    aria-autocomplete="list"
                    autoFocus
                  />
                  <button type="button" className={iconActionClass} onClick={() => void handleSearch()} disabled={searching || !searchQuery.trim()} aria-label={T('btn_search', 'Search')} title={T('btn_search', 'Search')}>
                    {searching ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
                  </button>
                  {suggestOpen && suggestions.length > 0 && (
                    <ul
                      id="return-receipt-suggestions"
                      role="listbox"
                      aria-label={T('receipt_matches', 'Matching receipts')}
                      className="absolute left-0 right-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-xl border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-600 dark:bg-gray-800"
                    >
                      {suggestions.map((row, index) => (
                        <li key={String(row.id)} role="option" aria-selected={index === suggestIndex}>
                          <button
                            type="button"
                            onMouseEnter={() => setSuggestIndex(index)}
                            onClick={() => { void openSaleForReturn(row.id) }}
                            className={`block w-full px-3 py-2 text-left transition-colors ${index === suggestIndex
                              ? 'bg-blue-50 dark:bg-blue-900/30'
                              : 'hover:bg-gray-50 dark:hover:bg-gray-700/60'}`}
                          >
                            <div className="flex items-baseline justify-between gap-2">
                              <span className="font-mono text-sm font-semibold text-gray-900 dark:text-white">
                                {row.receipt_number || row.legacy_receipt_number || `#${row.id}`}
                              </span>
                              <span className="flex-shrink-0 text-sm font-medium text-gray-700 dark:text-gray-200">{fmtUSD(row.total_usd || 0)}</span>
                            </div>
                            <div className="mt-0.5 text-xs text-gray-400">
                              {fmtTime(row.created_at)}
                              {row.customer_name ? ` · ${row.customer_name}` : ''}
                              {row.branch_name ? ` · ${row.branch_name}` : ''}
                              {/* The legacy number only shows when it is NOT
                                  what is already on the first line, so an
                                  old receipt is still recognisable by the
                                  number printed on the customer's copy. */}
                              {row.legacy_receipt_number && row.receipt_number ? ` · ${row.legacy_receipt_number}` : ''}
                            </div>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                {suggestLoading && searchQuery.trim().length >= RECEIPT_SUGGEST_MIN_CHARS ? (
                  <div className="text-xs text-gray-400">{T('searching', 'Searching…')}</div>
                ) : null}
                {!suggestLoading && !searching && searchQuery.trim().length >= RECEIPT_SUGGEST_MIN_CHARS && suggestions.length === 0 ? (
                  <div className="text-xs text-amber-600 dark:text-amber-400">{T('no_receipts_found', 'No receipt matches that yet.')}</div>
                ) : null}
              </div>
            )}

            {foundSale ? (<>
              {/* Return type: three radios; what each does is its tooltip. */}
              <div role="radiogroup" aria-label={T('return_type_label', 'Return type')} className="grid grid-cols-3 gap-2">
                {returnTypes.map(([value, label, description]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={returnType === value}
                    title={description}
                    onClick={() => handleReturnTypeChange(value)}
                    className={`rounded-xl border-2 px-2 py-2 text-xs font-semibold leading-relaxed transition-colors ${returnType === value ? 'border-blue-600 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' : 'border-gray-200 text-gray-700 hover:border-gray-300 dark:border-gray-600 dark:text-gray-300'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Items list */}
              {selectedItems.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold leading-relaxed text-gray-700 dark:text-gray-300">
                      {T('select_items_to_return', 'Select items to return')}
                    </span>
                    <div className="flex shrink-0 items-center">
                      <button type="button" onClick={selectAll} className={iconActionClass} aria-label={T('select_all', 'Select all')} title={T('select_all', 'Select all')}><ListChecks className="h-4 w-4" aria-hidden="true" /></button>
                      <button type="button" onClick={clearAll} className={iconActionClass} aria-label={T('deselect_all', 'Clear')} title={T('deselect_all', 'Clear')}><X className="h-4 w-4" aria-hidden="true" /></button>
                    </div>
                  </div>
                  <div className="space-y-2">
                    {selectedItems.map((item, idx) => {
                      const availableQuantity = item.remaining ?? toNumber(item.quantity)
                      const isFullyReturned = availableQuantity <= 0
                      const isIncluded = item.included && !isFullyReturned
                      return (
                        <div key={idx} className={`border rounded-xl p-3 transition-colors ${
                          isFullyReturned
                            ? 'border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/40 opacity-60'
                            : isIncluded
                              ? 'border-blue-400 dark:border-blue-600 bg-blue-50/60 dark:bg-blue-900/15'
                              : 'border-gray-200 dark:border-gray-700'
                        }`}>
                          <div className="flex items-start gap-3">
                            <button
                              disabled={isFullyReturned}
                              onClick={() => !isFullyReturned && toggleIncluded(idx)}
                              aria-pressed={isIncluded}
                              aria-label={String(item.product_name || item.name || '')}
                              className={`mt-0.5 w-5 h-5 rounded border-2 flex-shrink-0 flex items-center justify-center transition-colors ${
                                isFullyReturned
                                  ? 'border-gray-300 dark:border-gray-600 cursor-not-allowed'
                                  : isIncluded
                                    ? 'bg-blue-600 border-blue-600 text-white'
                                    : 'border-gray-400 dark:border-gray-500 hover:border-blue-500'
                              }`}>
                              {isIncluded && <Check className="h-3 w-3" aria-hidden="true" />}
                            </button>
                            <div className="flex-1 min-w-0">
                              {/* The name decides WHICH product is coming
                                  back, so it is never cut off here: it wraps
                                  onto as many lines as it needs. */}
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-sm font-medium text-gray-800 break-words dark:text-gray-200">
                                  {item.product_name || item.name}
                                </span>
                                {isIncluded && item.stock_action === 'damaged' ? (
                                  <span
                                    data-tag="damaged"
                                    title={T('stock_action_damaged_hint', 'Tracked as damaged stock tied to this return — kept out of sellable stock.')}
                                    className="inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-orange-300 bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-700 dark:border-orange-700 dark:bg-orange-900/40 dark:text-orange-300"
                                  >
                                    <StockActionIcon action="damaged" /> {T('stock_action_damaged', 'Damaged')}
                                  </span>
                                ) : null}
                              </div>
                              <div className="text-xs text-gray-400 flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5">
                                <span>{T('qty_sold', 'Sold')}: {toNumber(item.quantity)} × {priceText(fmtUSD, toNumber(item.applied_price_usd))}</span>
                                {(item.alreadyQty || 0) > 0 && (
                                  <span className="inline-flex items-center gap-1 text-orange-500 dark:text-orange-400">
                                    <StockActionIcon action="restock" /> {item.alreadyQty} {T('already_returned', 'already returned')}
                                  </span>
                                )}
                                {isFullyReturned && (
                                  <span className="text-gray-400 font-medium">— {T('restocked', 'fully returned')}</span>
                                )}
                              </div>
                            </div>
                            {!isFullyReturned && (
                              <div className="flex items-center gap-1 flex-shrink-0">
                                <button onClick={() => updateItemQty(idx, Math.max(0, (item.returnQty || 0) - 1))}
                                  aria-label={T('decreaseQty', 'Decrease quantity')}
                                  className="w-9 h-9 rounded-lg border border-gray-300 dark:border-gray-600 flex items-center justify-center text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 text-sm font-bold"><Minus className="h-4 w-4" aria-hidden="true" /></button>
                                <input type="number" min="0" max={availableQuantity} step="1"
                                  className="input w-14 text-center text-sm py-1"
                                  aria-label={T('quantity', 'Quantity')}
                                  value={item.returnQty || 0}
                                  onChange={e => updateItemQty(idx, e.target.value)} />
                                <button onClick={() => updateItemQty(idx, Math.min(availableQuantity, (item.returnQty || 0) + 1))}
                                  aria-label={T('increaseQty', 'Increase quantity')}
                                  className="w-9 h-9 rounded-lg border border-gray-300 dark:border-gray-600 flex items-center justify-center text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 text-sm font-bold"><Plus className="h-4 w-4" aria-hidden="true" /></button>
                                <span className="text-xs text-gray-400 ml-1 w-12 text-left">
                                  / {availableQuantity}
                                </span>
                              </div>
                            )}
                          </div>
                          {isIncluded && (
                            <div className="mt-2 pl-8 space-y-1.5">
                              {/* 11.13: the ONE chooser -- each option says what
                                  happens to this item's stock */}
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex flex-wrap gap-1">
                                  {stockActionOptions(soldFromDamaged(item)).map((option) => (
                                    <button key={option.value} type="button"
                                      onClick={() => updateItemAction(idx, option.value)}
                                      title={T(option.descKey, option.descEn)}
                                      className={`rounded-lg border px-2 py-1 text-xs leading-relaxed transition-colors ${item.stock_action === option.value
                                        ? 'border-blue-500 bg-blue-100/70 font-semibold text-blue-700 dark:border-blue-500 dark:bg-blue-900/40 dark:text-blue-300'
                                        : 'border-gray-200 text-gray-500 hover:border-gray-300 dark:border-gray-600 dark:text-gray-400'}`}>
                                      <StockActionIcon action={option.value} className="mr-1 h-3 w-3 align-[-1px]" />{T(option.labelKey, option.labelEn)}
                                    </button>
                                  ))}
                                </div>
                                <span className="text-xs font-semibold text-blue-600 dark:text-blue-400 flex-shrink-0">
                                  {isV1Sale ? '—' : fmtUSD(toNumber(item.applied_price_usd) * (item.returnQty || 0))}
                                </span>
                              </div>
                              {item.stock_action === 'damaged' && (
                                <div className="space-y-1">
                                  {/* P4-3: the SAME remove-stock chooser
                                      (StockConditionTagRow, mode='remove') --
                                      keep as a tagged, held row (default) or
                                      destroy immediately as a booked loss. */}
                                  <StockConditionTagRow
                                    mode="remove"
                                    value={item.damaged_disposition === 'remove' ? '' : (item.condition_tag || DEFAULT_STOCK_CONDITION_TAG)}
                                    onChange={(next) => updateItemDamagedChoice(idx, next)}
                                    tr={(key, fallback) => T(key, fallback ?? key)}
                                    id={`return-damaged-tag-${idx}`}
                                  />
                                  <div className="text-xs leading-relaxed text-orange-500 dark:text-orange-400">
                                    {item.damaged_disposition === 'remove'
                                      ? T('stock_action_damaged_remove_hint', 'Destroyed immediately -- booked as a loss at cost.')
                                      : T('stock_action_damaged_hint', 'Tracked as damaged stock tied to this return — kept out of sellable stock.')}
                                  </div>
                                </div>
                              )}
                              {/* WHICH lot these units go back into. When the
                                  sale knows, it is stated and not editable --
                                  units belong in the lot they came out of,
                                  including a multi-lot split. When the sale
                                  cannot say, the operator names one; there is
                                  nothing unspecified to fall back on. */}
                              {item.stock_action === 'restock' && !soldFromDamaged(item) && (
                                toNumber(item.batch_id) > 0 || toNumber(item.lot_allocation_count) > 0 ? (
                                  <div data-lot="known" className="flex items-center gap-1 text-xs leading-relaxed text-gray-400">
                                    <StockActionIcon action="restock" />
                                    <span>{T('return_lot_from_sale', 'Back into the received date this line was sold from')}
                                    {item.batch_label ? `: ${item.batch_label}` : ''}</span>
                                  </div>
                                ) : item.lotOptions.length > 0 ? (
                                  <div data-lot="pick" className="flex items-center gap-2">
                                    <AppSelect
                                      value={item.pickedBatchId != null ? String(item.pickedBatchId) : ''}
                                      onChange={(next) => updateItemLot(idx, next ? Number(next) : null)}
                                      ariaLabel={T('return_lot_pick', 'Back into received date')}
                                      prefix={T('return_lot_pick', 'Back into received date')}
                                      className="min-w-0 flex-1"
                                      buttonClassName={`h-8 w-full text-xs ${item.pickedBatchId == null ? 'border-amber-400 dark:border-amber-600' : ''}`}
                                      optionClassName="text-xs"
                                      options={[
                                        { value: '', label: T('select_lot', 'Choose a received date…') },
                                        ...sortLotsForDisplay(item.lotOptions).map((batch) => ({ value: String(batch.id), label: describeBatchOption(batch) })),
                                      ]}
                                    />
                                  </div>
                                ) : (
                                  <div data-lot="untracked" className="text-xs leading-relaxed text-gray-400">
                                    {T('lot_untracked', 'This product has no received dates — stock goes back to the branch count.')}
                                  </div>
                                )
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                  {activeItems.length > 0 && (
                    <div className="mt-2 flex justify-between text-sm font-semibold text-gray-700 dark:text-gray-300 bg-blue-50 dark:bg-blue-900/20 rounded-lg px-3 py-2 border border-blue-200 dark:border-blue-800">
                      <span>{activeItems.length} {T('items', 'item(s)')} {T('return_type_restock', 'to return')}
                        {activeItems.length < selectedItems.filter((it) => it.remaining > 0).length
                          ? <span className="text-orange-500 ml-1 font-normal">({T('status_partial_return', 'partial')})</span>
                          : null}
                      </span>
                      <span className="text-blue-700 dark:text-blue-300">{isV1Sale && !quote ? T('return_v1_review_required', 'Review the current server refund before confirming.') : <>{fmtUSD(totalRefund)} {T('refund', 'refund')}</>}</span>
                    </div>
                  )}
                </div>
              )}

              {selectedItems.length === 0 && (
                <div className="rounded-xl bg-gray-50 p-4 text-center text-sm text-gray-400 dark:bg-gray-700/50">
                  {T('manual_return_no_items', 'This sale has no items to return.')}
                </div>
              )}

              {/* Replacement sale -- its OWN section with its OWN catalog
                  search, not a search box buried under each returned row.
                  Any product can be found here by name, SKU or barcode and
                  then drawn from an optional exact lot. */}
              <div data-section="replacement-sale" className="rounded-xl border border-emerald-200 p-3 dark:border-emerald-800">
                <div className="mb-2 flex items-center gap-1 text-sm font-semibold leading-relaxed text-gray-700 dark:text-gray-300">
                  <Repeat className="h-4 w-4 shrink-0" aria-hidden="true" />{T('replacement_sale_items_label', 'Replacement sale items')}
                </div>
                <div className="flex gap-2">
                  <input
                    ref={replacementSearchRef}
                    className="input h-9 min-w-0 flex-1 py-1 text-xs"
                    value={replacementQuery}
                    onChange={(event) => { setReplacementQuery(event.target.value); setReplacementSearched(false) }}
                    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void searchReplacementCatalog() } }}
                    placeholder={T('replacement_product_search', 'Search another product by name, SKU or barcode')}
                    aria-label={T('replacement_product_search', 'Search another product by name, SKU or barcode')}
                  />
                  <button
                    type="button"
                    className={iconActionClass}
                    disabled={replacementSearching || !replacementQuery.trim()}
                    onClick={() => void searchReplacementCatalog()}
                    aria-label={T('btn_search', 'Search')}
                    title={T('btn_search', 'Search')}
                  >
                    {replacementSearching ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
                  </button>
                  <ScanSearchButton
                    onDetected={(value) => { void searchReplacementCatalog(value) }}
                    t={(key: string) => T(key, key)}
                    className="h-9 w-9"
                  />
                </div>
                {replacementResults.length > 0 && (
                  <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto">
                    {buildProductGroups(replacementResults as never[], new Map(), { preserveInputOrder: true }).map((group) => {
                      const rows = (group.items || []) as unknown as ReplacementCandidate[]
                      const lead = (group.leadProduct || rows[0]) as unknown as ReplacementCandidate
                      return (
                        <li key={group.key}>
                          <button
                            type="button"
                            onClick={() => setReplacementPicking({ ...lead, __groupChoices: rows })}
                            className="flex w-full items-baseline justify-between gap-2 rounded-lg border border-gray-200 px-2 py-1.5 text-left transition-colors hover:border-emerald-400 hover:bg-emerald-50/60 dark:border-gray-600 dark:hover:border-emerald-600 dark:hover:bg-emerald-900/20"
                          >
                            <span className="min-w-0">
                              <span className="block break-words text-xs font-medium text-gray-800 dark:text-gray-200">{group.name}</span>
                              <span className="block text-xs leading-relaxed text-gray-400">
                                {rows.length > 1
                                  ? `${rows.length} ${T('options', 'options')}`
                                  : [lead?.sku, lead?.barcode].filter(Boolean).join(' · ')}
                              </span>
                            </span>
                            <span className="flex-shrink-0 text-xs font-semibold text-emerald-700 dark:text-emerald-400">{priceText(fmtUSD, toNumber(lead?.selling_price_usd))}</span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
                {replacementPicking ? (
                  <ProductOptionSheet
                    product={replacementPicking as never}
                    t={(key: string) => T(key, key)}
                    fmtUSD={(value: number) => fmtUSD(value)}
                    intent="sell"
                    activeBranchId={foundSale?.branch_id ?? null}
                    pickLabel={T('add', 'Add')}
                    onClose={() => setReplacementPicking(null)}
                    onPick={(picked, selection) => {
                      addReplacementFromCandidate(picked as unknown as ReplacementCandidate, selection as { branchId: string | null; batch?: { batchId: number } })
                      setReplacementPicking(null)
                    }}
                  />
                ) : null}
                {replacementSearched && !replacementSearching && replacementResults.length === 0 ? (
                  <div className="mt-2 text-xs text-amber-600 dark:text-amber-400"><Sentences text={T('no_products_found', 'No products found. Try another name, SKU or barcode.')} /></div>
                ) : null}
                {/* The straight swap, kept where a replacement is chosen. */}
                {activeItems.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-xs leading-relaxed text-gray-400">{T('replacement_same_item', 'Same item back out:')}</span>
                    {activeItems.filter((item) => item.product_id).map((item, index) => (
                      <button
                        key={`same_${item.id ?? item.product_id}_${index}`}
                        type="button"
                        disabled={sameItemBusy}
                        onClick={() => void addReplacementSameItem(item)}
                        className="rounded-md border border-emerald-300 px-2 py-0.5 text-xs leading-relaxed text-emerald-700 transition-colors hover:bg-emerald-50 disabled:opacity-50 dark:border-emerald-700 dark:text-emerald-300 dark:hover:bg-emerald-900/20"
                      >
                        + {item.product_name || item.name}
                      </button>
                    ))}
                  </div>
                )}
                {replacements.length > 0 && (
                <>
                  <div className="mt-3 space-y-2">
                    {replacements.map((line) => (
                      <div key={line.key} className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 space-y-2 dark:border-emerald-800 dark:bg-emerald-900/10">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 break-words text-sm font-medium text-gray-800 dark:text-gray-200">{line.product_name}</div>
                          <button type="button" onClick={() => removeReplacement(line.key)} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20" aria-label={T('remove', 'Remove')} title={T('remove', 'Remove')}><X className="h-4 w-4" aria-hidden="true" /></button>
                        </div>
                        <div className="flex items-center gap-2">
                          <AppSelect
                            value={line.batch_id != null ? String(line.batch_id) : ''}
                            onChange={(next) => updateReplacement(line.key, { batch_id: next ? Number(next) : null })}
                            ariaLabel={T('batch', 'Received date')}
                            className="flex-1 min-w-0"
                            optionClassName="text-xs"
                            buttonClassName={`h-9 w-full text-xs ${line.batches.length > 0 && line.batch_id == null ? 'border-amber-400 dark:border-amber-600' : ''}`}
                            options={line.batches.length > 0
                              ? [{ value: '', label: T('select_lot', 'Choose a received date…') },
                                ...sortLotsForDisplay(line.batches).map((batch) => ({ value: String(batch.id), label: describeBatchOption(batch) }))]
                              : [{ value: '', label: T('lot_untracked_out', 'No received dates — drawn from the branch count') }]}
                          />
                          <input type="number" min="1" step="1" className="input w-16 flex-shrink-0 py-1 text-center text-sm"
                            aria-label={T('quantity', 'Quantity')}
                            value={line.quantity}
                            onChange={(e) => updateReplacement(line.key, { quantity: Math.max(1, Math.floor(Number(e.target.value) || 1)) })} />
                          <span className={`${replacementPartsTotalUsd(partsOf(line)) == null ? 'max-w-[6rem] leading-tight' : 'w-16'} flex-shrink-0 text-right text-xs font-semibold text-emerald-700 dark:text-emerald-400`} data-replacement-total={replacementPartsTotalUsd(partsOf(line)) == null ? 'catalog' : 'amount'}>{usdOrCatalog(replacementPartsTotalUsd(partsOf(line)))}</span>
                        </div>
                        {partsOf(line).length > 1 ? (
                          <div className="text-right text-xs leading-relaxed text-gray-400" data-replacement-parts="split">
                            {partsOf(line).map((part) => `${part.quantity} × ${usdOrCatalog(part.priceUsd)}`).join(' + ')}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                  {/* Two separate movements of money, stated as two. The
                      refund is what the return pays back; this is a new sale
                      the customer pays for as usual. Nothing is netted, so
                      there is no difference to owe or settle. */}
                  <div data-section="replacement-sale-summary" className="mt-2 space-y-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-900/20 dark:text-emerald-200">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1"><Receipt className="h-4 w-4 shrink-0" aria-hidden="true" />{T('replacement_sale_new', 'New sale for these items')}</span>
                      <span className="font-semibold">{usdOrCatalog(replacementTotalUsd)}</span>
                    </div>
                    {isV1Sale ? (
                      <div className="flex items-center justify-end">
                        <InfoHint label={T('replacement_sale_new', 'New sale for these items')} text={T('return_exchange_net_hint', 'Review shows the refund against these items: the customer pays the difference, or is given it back, in this one step.')} />
                      </div>
                    ) : (
                    <div className="flex items-center gap-2">
                      <AppSelect
                        value={replacementPaymentMethod}
                        onChange={(next) => setReplacementPaymentMethod(next)}
                        ariaLabel={T('payment_method', 'Payment method')}
                        prefix={T('payment_method', 'Payment method')}
                        className="min-w-0 flex-1"
                        buttonClassName="h-8 w-full text-xs"
                        optionClassName="text-xs"
                        options={PAYMENT_METHODS.map((method) => ({ value: method, label: method }))}
                      />
                      <InfoHint label={T('replacement_sale_new', 'New sale for these items')} text={T('replacement_sale_hint', 'It gets its own receipt and is recorded in Sales like any other sale. The refund above is paid back separately.')} />
                    </div>
                    )}
                  </div>
                </>
                )}
              </div>

              {/* Reason */}
              <div className="space-y-2">
                <AppSelect
                  value={reason}
                  onChange={(nextValue) => setReason(nextValue)}
                  ariaLabel={reasonLabel}
                  prefix={<>{reasonLabel}<RequiredMark /></>}
                  className="w-full"
                  buttonClassName="h-10 w-full text-sm"
                  menuClassName="min-w-[14rem]"
                  optionClassName="text-sm"
                  options={RETURN_REASONS.map((returnReason) => ({ value: returnReason, label: returnReasonWords(returnReason, T) }))}
                />
                {reason === OTHER_LABEL && (
                  <input id="new-return-reason" className={`input text-sm ${reasonRefused && !finalReason ? INVALID_INPUT_CLASS : ''}`} aria-required="true" aria-invalid={(reasonRefused && !finalReason) || undefined} placeholder={T('reason_placeholder', 'Describe the reason…')} aria-label={T('reason_placeholder', 'Describe the reason…')}
                    value={customReason} onChange={e => setCustomReason(e.target.value)} />
                )}
                <textarea className="input text-sm resize-none" rows={2} placeholder={notesLabel} aria-label={notesLabel}
                  value={notes} onChange={e => setNotes(e.target.value)} />
              </div>
            </>) : null}
          </div>
        )}

        {/* Step 2 — Confirm */}
        {step === 'confirm' && (
          <div className="space-y-4">
            <div className="bg-orange-50 dark:bg-orange-900/20 rounded-xl p-4 border border-orange-200 dark:border-orange-800">
              <div className="mb-2 flex items-center gap-1 text-sm font-semibold text-orange-800 dark:text-orange-300"><AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />{T('confirm', 'Confirm Return')}</div>
              <div className="text-xs text-orange-700 dark:text-orange-400 space-y-1">
                {foundSale && <div>{T('original_receipt', 'Original Sale')}: <span className="font-mono font-bold">{foundSale.receipt_number}</span></div>}
                <div>{T('reason', 'Reason')}: <span className="font-medium">{finalReason}</span></div>
                <div>{T('return_type_label', 'Handling')}: <span className="font-medium">
                  {returnType === 'restock' ? T('return_type_restock', 'Restock') : returnType === 'writeoff' ? T('return_type_writeoff', 'Write Off') : T('return_type_refund', 'Refund Only')}
                </span></div>
                <div>{T('returns', 'Returning')}: <span className="font-medium">{activeItems.length} {T('items', 'item type(s)')}</span></div>
                {activeItems.filter(it => it.return_to_stock !== false).length > 0 && (
                  <div className="flex items-center gap-1"><StockActionIcon action="restock" />{activeItems.filter(it => it.return_to_stock !== false).length} {T('restocked', 'will be restocked')}</div>
                )}
                {activeItems.filter(it => it.stock_action === 'none').length > 0 && (
                  <div className="flex items-center gap-1"><StockActionIcon action="none" />{activeItems.filter(it => it.stock_action === 'none').length} {T('written_off', 'will NOT restock')}</div>
                )}
                {activeItems.filter(it => it.stock_action === 'damaged' && it.damaged_disposition !== 'remove').length > 0 && (
                  <div className="flex items-center gap-1"><StockActionIcon action="damaged" />{activeItems.filter(it => it.stock_action === 'damaged' && it.damaged_disposition !== 'remove').length} {T('tracked_as_damaged', 'tracked as damaged stock')}</div>
                )}
                {activeItems.filter(it => it.stock_action === 'damaged' && it.damaged_disposition === 'remove').length > 0 && (
                  <div className="flex items-center gap-1"><Trash2 className="h-3 w-3 shrink-0" aria-hidden="true" />{activeItems.filter(it => it.stock_action === 'damaged' && it.damaged_disposition === 'remove').length} {T('stock_action_damaged_remove_hint_short', 'destroyed immediately (booked loss)')}</div>
                )}
                {replacements.length > 0 && (
                  <div className="flex items-center gap-1"><Repeat className="h-3 w-3 shrink-0" aria-hidden="true" />{replacements.length} {T('replacement_sale_items_short', 'item(s) on the replacement sale receipt')} — {exchangeQuote ? fmtUSD(exchangeQuote.total_usd) : usdOrCatalog(replacementTotalUsd)}{exchangeQuote ? '' : ` · ${replacementPaymentMethod}`}</div>
                )}
              </div>
            </div>

            <div className="bg-gray-50 dark:bg-gray-700/50 rounded-xl p-3 space-y-1">
              {activeItems.map((it, i) => (
                <div key={i} className="flex justify-between text-sm py-1 border-b border-gray-200 dark:border-gray-700 last:border-0">
                  <div className="flex-1 min-w-0 mr-2">
                    {/* Reviewed in full: the last screen before the write is
                        the worst place to cut a product name short. */}
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="break-words text-gray-700 dark:text-gray-300">{it.product_name || it.name}</span>
                      {it.stock_action === 'damaged' ? (
                        <span
                          data-tag="damaged"
                          className="inline-flex flex-shrink-0 items-center gap-1 rounded-md border border-orange-300 bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-orange-700 dark:border-orange-700 dark:bg-orange-900/40 dark:text-orange-300"
                        >
                          <StockActionIcon action="damaged" /> {T('stock_action_damaged', 'Damaged')}
                        </span>
                      ) : null}
                    </span>
                    <span className="block text-xs leading-relaxed text-gray-400">
                      <StockActionIcon action={it.stock_action} className="mr-0.5 h-3 w-3 align-[-2px]" />{T(stockActionOption(it.stock_action, soldFromDamaged(it)).labelKey, stockActionOption(it.stock_action, soldFromDamaged(it)).labelEn)}
                      {' · '}{T('quantity', 'qty')} {it.returnQty}
                    </span>
                  </div>
                  <span className="font-medium text-gray-900 dark:text-white flex-shrink-0">
                    {fmtUSD(isV1Sale ? (quote?.items.find(line => line.sale_item_id === Number(it.id))?.total_usd ?? 0) : toNumber(it.applied_price_usd) * it.returnQty)}
                  </span>
                </div>
              ))}
              <div className="flex justify-between font-bold text-base text-gray-900 dark:text-white pt-2 mt-1 border-t border-gray-300 dark:border-gray-600">
                <span>{T('total_refunded', 'Total Refund')}</span>
                <span>{fmtUSD(totalRefund)}</span>
              </div>
              {asksRefundMethods && refundDueChanged ? (
                <p role="alert" className="ui-error mt-2" data-refund-changed=""><Sentences text={T('return_refund_amount_changed', 'The refund amount changed. Choose how it is paid back.')} /></p>
              ) : null}
              {asksRefundMethods ? (
                <RefundParts due={refundDue} loweredUsd={refundLoweredUsd} rows={shownRefundRows} methods={refundMethods} branchId={foundSale?.branch_id ? Number(foundSale.branch_id) : null}
                  saving={submitting} t={t} fmtUSD={fmtUSD} fmtKHR={(value) => khr(Number(value))} onChange={setRefundRows} />
              ) : replacements.length === 0 && refundCashUsd > 0 ? (
                <CashOutShiftNote branchId={foundSale?.branch_id ? Number(foundSale.branch_id) : null} usd={refundCashUsd} className="mt-2" />
              ) : null}
            </div>

            {replacements.length > 0 && (
              <div className="space-y-1 rounded-xl border border-emerald-200 bg-emerald-50 p-3 dark:border-emerald-800 dark:bg-emerald-900/20">
                {exchangeQuote ? exchangeQuote.lines.map((line, index) => (
                  <div key={`${line.product_id}_${index}`} className="flex justify-between py-1 text-sm">
                    <span className="mr-2 min-w-0 break-words text-gray-700 dark:text-gray-300"><Repeat className="mr-1 inline h-3.5 w-3.5 align-[-2px]" aria-hidden="true" />{line.product_name} × {line.quantity}</span>
                    <span className="flex-shrink-0 font-medium text-gray-900 dark:text-white">{fmtUSD(line.total_usd)}</span>
                  </div>
                )) : replacements.map((line) => (
                  <div key={line.key} className="flex justify-between py-1 text-sm">
                    <span className="mr-2 min-w-0 break-words text-gray-700 dark:text-gray-300"><Repeat className="mr-1 inline h-3.5 w-3.5 align-[-2px]" aria-hidden="true" />{line.product_name} × {line.quantity}</span>
                    <span className="flex-shrink-0 font-medium text-gray-900 dark:text-white">{usdOrCatalog(replacementPartsTotalUsd(partsOf(line)))}</span>
                  </div>
                ))}
                <div className="flex justify-between border-t border-emerald-200 pt-1 text-xs font-semibold text-emerald-700 dark:border-emerald-800 dark:text-emerald-300">
                  <span>{T('replacement_sale_total', 'New sale total')}{exchangeQuote ? '' : ` · ${replacementPaymentMethod}`}</span>
                  <span>{exchangeQuote ? fmtUSD(exchangeQuote.total_usd) : usdOrCatalog(replacementTotalUsd)}</span>
                </div>
              </div>
            )}

            {/* What the exchange comes to, in one line: the customer pays the difference, is given it back, or nothing moves. The payment is
                taken here, with the same controls a sale uses, so there is no second screen and no way to be left with half an exchange. */}
            {exchangeQuote ? (() => {
              const due = exchangeDue(exchangeQuote)
              const overpaidUsd = exchangeOverpaymentUsd(payRows, exchangeQuote)
              // At the rate the Worker named in the quote (the sale's for money given back, the shop's for change), so the screen shows what is recorded.
              const rielOut = changeRielRoundedDown(overpaidUsd, exchangeQuote.change_exchange_rate)
              const tr = (key: string, english: string, khmer?: string): string => {
                const value = typeof t === 'function' ? t(key) : undefined
                return value && value !== key ? value : (/[\u1780-\u17FF]/.test(typeof t === 'function' ? String(t('cancel') || '') : '') ? (khmer || english) : english)
              }
              return (
                <div data-section="exchange-net" className="space-y-2 rounded-xl border border-blue-200 bg-blue-50 p-3 dark:border-blue-800 dark:bg-blue-900/20">
                  <div className="flex items-center justify-between gap-2 text-sm font-semibold text-blue-800 dark:text-blue-200">
                    <span className="flex items-center gap-1.5">
                      {due.kind === 'pay' ? <Banknote className="h-4 w-4 shrink-0" aria-hidden="true" /> : due.kind === 'give' ? <Undo2 className="h-4 w-4 shrink-0" aria-hidden="true" /> : <Repeat className="h-4 w-4 shrink-0" aria-hidden="true" />}
                      {due.kind === 'pay' ? T('return_exchange_customer_pays', 'Customer pays') : due.kind === 'give' ? T('return_exchange_give_back', 'Give back') : T('return_exchange_even', 'Even exchange')}
                    </span>
                    {due.kind === 'even' ? null : <span>{fmtUSD(due.usd)}</span>}
                  </div>
                  {exchangeQuote.not_paid ? (
                    <p className="text-xs leading-relaxed text-gray-500 dark:text-gray-400">{T('return_exchange_not_paid_note', 'The original sale is Not Paid: the refund lowers its debt and the replacement stays Not Paid.')}</p>
                  ) : null}
                  {due.kind === 'pay' && !exchangeQuote.not_paid ? (
                    <SaleSettlementEditor
                      rows={payRows}
                      configuredMethods={configuredMethods}
                      exchangeRate={exchangeQuote.exchange_rate}
                      totalUsd={due.usd}
                      moneyPrecisionVersion={1}
                      saving={submitting}
                      error=""
                      recordedIssue={null}
                      methodKinds={methodKinds}
                      cashShift={{ branchId: foundSale?.branch_id ? Number(foundSale.branch_id) : null }}
                      translate={tr}
                      fmtUSD={fmtUSD}
                      fmtKHR={(value) => typeof fmtKHR === 'function' ? fmtKHR(value) : `${value}៛`}
                      onChange={setPayRows}
                    />
                  ) : null}
                  {exchangeGiveBackNeedsShift(overpaidUsd, payRows, methodKinds) ? (
                    <CashOutShiftNote branchId={foundSale?.branch_id ? Number(foundSale.branch_id) : null} usd={overpaidUsd} />
                  ) : null}
                  {overpaidUsd > 0 ? (
                    <div role="radiogroup" aria-label={T('return_exchange_change_in', 'Hand back in')} className="flex items-center gap-1.5 text-xs">
                      <span className="text-gray-500 dark:text-gray-400">{T('return_exchange_change_in', 'Hand back in')}</span>
                      {([['USD', fmtUSD(overpaidUsd)], ['KHR', khr(rielOut)]] as Array<[ExchangeChangeCurrency, string]>).map(([currency, label]) => (
                        <button key={currency} type="button" role="radio" aria-checked={changeCurrency === currency} disabled={submitting}
                          onClick={() => setChangeCurrency(currency)}
                          className={`min-h-8 rounded-lg border px-2 py-1 font-semibold ${changeCurrency === currency ? 'border-blue-600 bg-blue-600 text-white' : 'border-gray-300 bg-white text-gray-700 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200'}`}>
                          {label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              )
            })() : null}
          </div>
        )}

        {/* One footer for the whole flow, pinned to the end of the panel: the
            step's one main action is always on screen, and the screen before
            it is one icon away. */}
        {foundSale && step === 'items' ? (
          <div className="sticky -bottom-3 sm:-bottom-4 -mx-3 -mb-3 flex border-t border-gray-200 bg-white px-3 pb-3 pt-3 dark:border-gray-700 dark:bg-gray-800 sm:-mx-4 sm:-mb-4 sm:px-4 sm:pb-4">
            <button onClick={reviewReturn} disabled={!pendingLoaded || !!pendingError || quoteBusy || unsupportedMoneyVersion} className="btn-primary inline-flex flex-1 items-center justify-center gap-1.5 text-sm disabled:opacity-50">
              {quoteBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
              {quoteBusy ? T('return_v1_quote_loading', 'Checking the net refund…') : T('return_review', 'Review')}
              {activeItems.length > 0 ? ` · ${activeItems.length}` : ''}
            </button>
          </div>
        ) : null}
        {step === 'confirm' ? (
          <div className="sticky -bottom-3 sm:-bottom-4 -mx-3 -mb-3 flex gap-2 border-t border-gray-200 bg-white px-3 pb-3 pt-3 dark:border-gray-700 dark:bg-gray-800 sm:-mx-4 sm:-mb-4 sm:px-4 sm:pb-4">
            <button onClick={() => setStep('items')} disabled={submitting} className="btn-secondary inline-flex w-11 shrink-0 items-center justify-center px-0 disabled:opacity-50" aria-label={T('back', 'Back')} title={T('back', 'Back')}>
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <button onClick={handleSubmit} disabled={!pendingLoaded || !!pendingError || submitting || !!refundIssue || (isV1Sale && (!quote || reviewedIntentRef.current !== quoteIntent || (exchangeActive && (!exchangeQuote || !!exchangePayIssue))))}
              className="btn-primary inline-flex flex-1 items-center justify-center gap-1.5 text-sm disabled:opacity-50">
              {submitting
                ? <><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> {T('submitting', 'Processing…')}</>
                : <><Check className="h-4 w-4" aria-hidden="true" /> {T('confirm', 'Confirm')}</>}
            </button>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
