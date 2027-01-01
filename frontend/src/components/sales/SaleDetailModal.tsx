import Sentences from '../shared/Sentences.tsx'
import { useNoApprovalPopups } from '../shared/waitingApprovals.ts'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { priceText } from '../../utils/pricing.ts'
import { createPortal } from 'react-dom'
import { receiptRoundingDisplay } from '../../utils/receiptRoundingDisplay.ts'
import X from 'lucide-react/dist/esm/icons/x.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import UserX from 'lucide-react/dist/esm/icons/user-x.js'
import Check from 'lucide-react/dist/esm/icons/check.js'
import { searchProducts } from '../../api/methods.ts'
import { canSearchProductText, productSearchRequest } from '../../api/productSearchIndex.ts'
import { productSearchDelay } from '../../utils/productSearchDelay.ts'
import { getSaleDeliveryOptions, getSaleLineReceipt } from '../../api/salesTransport.ts'
import { captureActorReadScope, isActorReadScopeCurrent } from '../../api/actorReadScope.ts'
import { getSyncServerUrl } from '../../api/httpState.ts'
import { discardUnreadableSaleLineRecord, runSaleLineMutation, savedSaleLineChange, replaceReviewedSaleLineHeader, withSaleLineMutationLock, type SaleLineMutationKind } from '../../utils/directMutationRequest.ts'
import { saleSubmitRefusalText } from '../../api/saleSubmitErrors.ts'
import { localizeBranchRuleError } from '../../api/branchRuleErrors.ts'
import { BRANCH_REDIRECT_REQUIRED_CODE, askBranchRedirect, clientBranchRedirectDetail } from '../../api/branchRedirect.ts'
import { useBranchRows } from '../../utils/useBranchRows.ts'
import { branchIsActive } from '../../utils/branchRoles.ts'
import ConfirmDialog, { type ConfirmReviewItem } from '../shared/ConfirmDialog.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { listOwnsEscape } from '../shared/useDialogKeyboard.ts'
import { fmtDateOnly, fmtDateTime24, fmtTime } from '../../utils/formatters.ts'
import { getSaleReturnBlockReason } from '../../utils/saleReturnGuard.ts'
import { DELIVERY_AMOUNT_ERROR_KEYS, deliveryAmountChanged, parseDeliveryAmountUsd } from '../../utils/deliveryAmounts.ts'
import { buildProductGroups } from '../../utils/productGrouping.ts'
// S4-30: the STAFF-facing half of an amended sale. The receipt uses none of
// this -- it renders the net state the backend keeps in sale_items and the
// sales row, which is the whole point of the ledger split.
import {
  pairReplacements,
  saleLooksAmendable,
  toAmendmentDisplayRows,
  type AmendmentDisplayRow,
  type SaleAmendmentRow,
} from '../../utils/saleAmendments.ts'
import { receiptTotalsFigures, returnOwedReductionUsd } from '../../utils/receiptTotals.ts'
import { refundPartAmount, storedRefundParts } from '../returns/helpers/refundPartsText.ts'
import { recordedSaleOutstandingUsd, saleReadsNotPaid } from '../../utils/saleStatusResolution.ts'
import { raiseHiddenByChange } from '../../utils/saleOwed.ts'
import { returnWaitsForConfirmation, saleStatusDestinations, saleStatusDisplay } from '../../utils/saleStatusDisplay.ts'
import { saleOwnExchangeRate, saleUsesSavedExchangeRate } from '../../utils/saleMoneyV1.ts'
import { CURRENCY } from '../../constants'
import { receiptLineFigures } from '../../utils/receiptLineMath.ts'
import { saleLineEditPreview, saleRemovalSubtotal } from '../../utils/saleLineEditor.ts'
import { quoteSaleMutationHeader, compareSaleHeaderQuote, type SaleMutationHeaderQuote } from '../../utils/saleMutationHeaderQuote.ts'
import { useSaleMoneyCapability } from './useSaleMoneyCapability.ts'
import { multiplyMoney4, roundMoney4, sellingPriceCeilCent, subtractMoney4, sumMoney4 } from '../../utils/moneyPrecision.ts'
import { promotionLabelText, saleEditorInputWidth } from '../../utils/saleItemNameLayout.ts'
import ProductNameRail from '../shared/ProductNameRail.tsx'
import CopyableId from '../shared/CopyableId.tsx'
import { SaleCopyValue as EntityLink, SaleCustomerAddress, SaleCustomerPhone } from './SalesListSurface.tsx'
import { DetailRow, DetailRowGroup, MoneyRow } from '../shared/DetailRows.tsx'
import InfoHint from '../shared/InfoHint.tsx'
import StatusBadge, { SaleMarks, getSaleStatusText, getStatusBadgeLabel as getStatusLabel } from './StatusBadge.tsx'
import {
  mergeStagedAddLine,
  stagedAddLineKey,
  stagedLineBatchCaption,
  stagedLineFromSheetPick,
  stagedLinePricingIntent,
  type SaleAddCandidate,
  type SaleAddSheetSelection,
  type StagedAddLine,
} from './saleAddLines.ts'
import ProductOptionSheet from '../shared/ProductOptionSheet.tsx'
import ScanSearchButton from '../shared/ScanSearchButton.tsx'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
// The POS's own product card and the one 'units at this branch' rule it is
// read with -- the same rule saleAddLines.ts caps a staged line by.
import ProductCard from '../pos/ProductCard.tsx'
import { branchStockQuantity } from '../pos/productSheetState.ts'
import { useApp, useLowStockConfig } from '../../AppContext'
import { batchDisplayLabel } from '../../utils/batchLabel.ts'
import SaleStatusWorkflow from './SaleStatusWorkflow.tsx'
import { claimSyncProblemPresentation, type SyncProblemPresentationOwner } from '../../utils/syncProblemLifecycle.ts'
import { sanitizeSaleDetailText } from './saleDetailText.ts'
import SaleSettlementEditor, { MAX_SETTLEMENT_ROWS } from './SaleSettlementEditor.tsx'
import { advanceSaleSecurityScope, saleSecurityFingerprint, readSettlementConfig, startSettlementConfigRead, type SettlementConfig, type SaleSecurityUser } from './saleSettlementConfig.ts'
import {
  advanceSettlementReviewVersion,
  buildSettlementPayload,
  configuredSettlementMethods,
  createSettlementRequestId,
  initialSettlementRows,
  recordedSettlementIssue,
  settlementRowsEqual,
  settlementOutstandingUsd,
  settlementRowsIssue,
  type SettlementRow,
} from './saleSettlement.ts'
import { useCloseGuard } from '../../utils/useCloseGuard.ts'
import BesideDivider from '../shared/BesideDivider.tsx'
import { pageDialogOpen, useBesideWindow } from '../shared/besideWindow.ts'
import { useVisualViewportInset } from '../../utils/useVisualViewportInset.ts'
import { useInert } from '../shared/useInert.ts'
import { contactDisplayAddress, deliveryOptionHint } from '../contacts/contactOptionUtils.ts'
import UnsavedChangesPrompt from '../shared/UnsavedChangesPrompt.tsx'
import { saleRecordsCount } from '../../utils/saleRecords.ts'
import { bankChangeQuestion, parsePaymentMethodKinds } from '../../utils/paymentMethodKind.ts'
import { typedChangeUsd } from '../../utils/salePayments.ts'
import { isAnonymousCustomerIdentity } from '../../utils/customerIdentity.ts'
import {
  mergeSaleProductSearchCandidates,
  normalizeSaleProductSearchPage,
  SALE_DETAIL_PRODUCT_PAGE_SIZE,
  saleProductSearchHasMore,
} from './saleProductSearch.ts'

type TranslateFn = (key: string) => string
type MoneyFormatter = (value: number | string) => string

interface SaleLineItem {
  id?: string | number | null
  product_id?: string | number | null
  product_name?: string | null
  name?: string | null
  quantity?: number | string | null
  qty?: number | string | null
  applied_price_usd?: number | string | null
  applied_price_khr?: number | string | null
  total_usd?: number | string | null
  total_khr?: number | string | null
  base_price_usd?: number | string | null
  base_price_khr?: number | string | null
  product_discount_usd?: number | string | null
  product_discount_khr?: number | string | null
  // The promotion's title as captured on the line at sale time; named
  // beside the cut so staff can see which offer produced it.
  product_discount_label?: string | null
  manual_discount_usd?: number | string | null
  manual_discount_khr?: number | string | null
  manual_discount_type?: string | null
  manual_discount_value?: number | string | null
  price_usd?: number | string | null
  price_khr?: number | string | null
  price?: number | string | null
  branch_name?: string | null
  branch_id?: number | string | null
  barcode?: string | null
  unit?: string | null
  supplier?: string | null
  returned_quantity?: number | string | null
  batch_id?: number | string | null
  batch_label?: string | null
  batch_expiry_date?: string | null
  batch_received_at?: string | null
  lot_allocation_count?: number | string | null
}

interface SaleDetail {
  money_precision_version?: number | null
  calculated_total_usd?: number | string | null
  rounding_adjustment_usd?: number | string | null
  id: string | number
  receipt_number?: string | null
  source_return_id?: number | string | null
  created_at?: string | Date | null
  updated_at?: string | null
  sale_status?: string | null
  customer_membership_number?: string | null
  customer_is_anonymous?: number | boolean | null
  items?: SaleLineItem[] | string | null
  total_usd?: number | string | null
  total?: number | string | null
  total_khr?: number | string | null
  refund_usd?: number | string | null
  refund_khr?: number | string | null
  refund_payments?: string | null
  return_owed_reduction_usd?: number | string | null
  membership_discount_usd?: number | string | null
  membership_discount_khr?: number | string | null
  membership_points_redeemed?: number | string | null
  discount_usd?: number | string | null
  tax_usd?: number | string | null
  subtotal_usd?: number | string | null
  amount_paid_usd?: number | string | null
  amount_paid_khr?: number | string | null
  change_usd?: number | string | null
  change_is_actual?: number | null
  change_exchange_rate?: number | string | null
  cashier_name?: string | null
  payment_method?: string | null
  branch_name?: string | null
  branch_id?: number | string | null
  device_tz?: string | null
  device_name?: string | null
  customer_name?: string | null
  customer_phone?: string | null
  customer_present_phone?: string | null
  customer_present_address?: string | null
  customer_id?: number | string | null
  customer_address?: string | null
  notes?: string | null
  // Cancellation record (migration 0066) -- present only on cancelled
  // sales cancelled through the Part 383 flow; legacy/imported cancelled
  // rows keep these null and render as plain "cancelled".
  cancel_reason?: string | null
  cancel_note?: string | null
  cancelled_at?: string | null
  cancelled_by_name?: string | null
  status_before_cancel?: string | null
  cancel_fee_id?: number | string | null
  // Payment + delivery + KHR fields the admin detail view now surfaces. All
  // are already returned by GET /api/sales (SELECT s.*); the audit flagged
  // them as captured-but-shown-only-on-the-printable-receipt.
  subtotal_khr?: number | string | null
  discount_khr?: number | string | null
  tax_khr?: number | string | null
  /** S4-2's sticky flag: this sale is permanently outside the stock ledger. */
  stock_skipped?: number | string | null
  change_khr?: number | string | null
  exchange_rate?: number | string | null
  payment_currency?: string | null
  payment_details?: string | Array<{ method?: string | null; amount_usd?: number | string | null; amount_khr?: number | string | null }> | null
  is_delivery?: number | null
  delivery_fee_usd?: number | string | null
  delivery_fee_khr?: number | string | null
  /**
   * Who the fee fell on. `store` means the shop absorbed it and the customer
   * was NOT charged, so it is absent from total_usd -- see
   * utils/receiptTotals.ts. Already returned by GET /api/sales (SELECT s.*);
   * this screen simply never read it.
   */
  delivery_fee_paid_by?: string | null
  delivery_actual_cost_usd?: number | string | null
  delivery_actual_cost_khr?: number | string | null
  delivery_contact_name?: string | null
  delivery_contact_phone?: string | null
  delivery_contact_id?: number | string | null
  delivery_contact_address?: string | null
  credit_due_date?: string | null
  payment_correction_allowed?: number | boolean | null
  records_count?: number | string | null
}

type ParsedPayment = { method: string; amount_usd: number; amount_khr: number; refund_credit: boolean }

// S4-24b -- the product search's rows. The staged line itself, and every
// rule that builds one, live in saleAddLines.ts so they can be tested on
// data instead of on this file's source text.
type AddProductCandidate = SaleAddCandidate

// S4-30: what this modal asks the server to change. Mirrors
// api/salesTransport.ts's SaleAmendmentRequest -- one shape, so the button and
// the request cannot drift.
interface SaleAmendmentRequest {
  client_request_id?: string
  expected_updated_at?: string
  expected_exchange_rate?: number
  expected_recorded_line_total_usd?: number
  expected_header_quote?: SaleMutationHeaderQuote
  pricing_quote?: { gross_usd: number; product_discount_usd: number; manual_discount_usd: number; total_usd: number; total_khr: number }
  money_precision_version?: 1
  selling_price_input_usd?: number | string
  kind: 'line_quantity_increased' | 'line_quantity_decreased' | 'line_removed' | 'line_updated' | 'line_replaced' | 'delivery_fee_changed' | 'delivery_actual_cost_changed' | 'delivery_added'
  sale_item_id?: number
  quantity?: number
  applied_price_usd?: number
  base_price_usd?: number
  manual_discount_usd?: number
  manual_discount_type?: 'percent' | 'fixed' | null
  manual_discount_value?: number
  delivery_fee_usd?: number
  /** P10-23: who pays the delivery fee, corrected by the same amendment
      as the amount. Omitted leaves the recorded payer alone. */
  delivery_fee_paid_by?: 'customer' | 'store'
  delivery_actual_cost_usd?: number | string | null
  delivery_contact_id?: number
  replacement?: { product_id: number; quantity: number; applied_price_usd?: number; branch_id?: number | null } & Partial<ReturnType<typeof stagedLinePricingIntent>>
  notes?: string
}

type SaleLineDraft = {
  detail: string
  actor: string
  scope: ReturnType<typeof captureActorReadScope>
  saleId: string
  expectedUpdatedAt: string
  exchangeRate: number
}

type DeliveryContactOption = {
  id: number
  name?: string | null
  phone?: string | null
  area?: string | null
  address?: string | null
}

function deliveryContactRows(payload: unknown): DeliveryContactOption[] {
  const rows = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { items?: unknown }).items)
      ? (payload as { items: unknown[] }).items
      : []
  return rows.filter((row): row is DeliveryContactOption => (
    !!row && typeof row === 'object' && Number.isSafeInteger(Number((row as { id?: unknown }).id))
  )).map((row) => ({ ...row, id: Number(row.id) }))
}

type SaleMutationReview = { client_request_id: string; expected_exchange_rate: number; expected_updated_at?: string; money_precision_version?: 1; expected_header_quote?: SaleMutationHeaderQuote }
type SaleMutationUiResult = boolean | { exchangeRateChanged: number; proven_uncommitted?: boolean } | { mutationError: string; code?: string; params?: unknown; header_quote?: unknown; proven_uncommitted?: boolean } | { committed: true; response: unknown }

/** Why a change to the sale's items was refused, in the language of the screen. */
function saleLineRefusalText(result: Exclude<SaleMutationUiResult, boolean>, t: (key: string) => string): string {
  if ('exchangeRateChanged' in result) return t('sale_mutation_rate_changed')
  if ('code' in result && result.code === 'sale_pricing_quote_conflict') return t('sale_line_price_changed')
  return saleSubmitRefusalText(result, t) ?? localizeBranchRuleError('mutationError' in result ? result.mutationError : '', t)
}

// Nothing here draws a product card. Both product searches on this screen --
// adding items, and replacing a line -- mount components/pos/ProductCard.tsx,
// the POS's own card, in the POS's own grid.
//
// They used to render a one-line row of this file's own ("name / N options ·
// Stock: n / price range") while the POS showed its card grid, which is the
// other half of the owner's 2026-09-06 report: "the design when clicked
// should be like the POS, same identical design, don't create new." The click
// already opened the POS sheet; what you looked at BEFORE clicking was still
// something new. The row is gone rather than restyled, because a lookalike is
// exactly what drifts.
//
// Promotion rules are shop-wide pricing the POS loads and charges by. This
// screen loads none, and an amendment does not price by them either, so the
// card is handed an empty list: it still advertises the product's OWN
// discount (which evaluates with no rules at all) and never advertises a
// promotion this surface would not honour.
const NO_PROMOTION_RULES: never[] = []

// One search RESULT as buildProductGroups leaves it: the family's lead row,
// plus the three figures the card prints off the whole group.
type AddCandidateGroup = AddProductCandidate & {
  __groupStock: number
  __groupKind: 'variant' | 'option'
  __groupMaxPrice: number
}

// Which sale states accept a new line. Hand-synced twin of the Worker's
// SALE_STATUSES_ACCEPTING_NEW_LINES (lib/saleLineAddition.ts) -- the server
// is the authority and refuses anything else with a 400; this list only
// decides whether the surface is offered, so a cashier is never invited into
// a form whose submit is guaranteed to fail.
const STATUSES_ACCEPTING_ADDED_ITEMS = ['completed', 'awaiting_delivery', 'awaiting_payment']

function parsePaymentDetails(raw: SaleDetail['payment_details']): ParsedPayment[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? (() => { try { const v = JSON.parse(raw); return Array.isArray(v) ? v : [] } catch { return [] } })()
      : []
  return list
    .map((entry) => ({
      method: String((entry as { method?: unknown })?.method ?? '').trim(),
      amount_usd: Number((entry as { amount_usd?: unknown })?.amount_usd) || 0,
      amount_khr: Number((entry as { amount_khr?: unknown })?.amount_khr) || 0,
      // The one tender row of an exchange that is its refund credit, not money handed over: named as such, never as the cash method.
      refund_credit: (entry as { refund_credit?: unknown })?.refund_credit === true,
    }))
    .filter((entry) => entry.method && (entry.amount_usd > 0 || entry.amount_khr > 0))
}

interface SaleDetailModalProps {
  sale?: SaleDetail | null
  settings?: unknown
  /** Another window of this sale (Cancel sale, Edit customer, a new status) stands above it: Escape and Tab are that window's. */
  covered?: boolean
  onClose: () => void
  lineRefreshRequired?: boolean
  onRefreshLineReview?: () => unknown
  pendingStatus?: boolean
  statusRecoveryOwner?: SyncProblemPresentationOwner | null
  onRetryStatus?: () => Promise<void>
  onDiscardStatus?: () => void
  // recordHistory/extra mirror Sales.tsx's handleStatusChange -- `extra`
  // carries the reviewed full tender when settling an awaiting-payment sale.
  onStatusChange?: (saleId: string | number, status: string, notes: string, recordHistory?: boolean, extra?: Record<string, unknown> | null) => Promise<unknown> | unknown
  onAttachMembership?: (saleId: string | number, membershipNumber: string) => Promise<boolean | unknown> | boolean | unknown
  onCustomerAction?: (sale: SaleDetail) => void
  // Edit the linked customer's own profile (name, phone, email, address, notes,
  // gender) from this sale; the change is recorded on the sale's records.
  onCustomerDetails?: (sale: SaleDetail) => void
  onPrint?: (sale: SaleDetail) => void
  /** A full return waits for a person: absent for who may neither change a sale nor record a return. */
  onConfirmReturn?: (sale: SaleDetail) => Promise<void>
  // Opens the SAME new-return flow the Returns section uses
  // (returns/NewReturnModal), pre-filled with this sale. Omitted entirely
  // when the signed-in user lacks `returns:add` -- the identical
  // hide-by-omission pattern as onStatusChange / onAttachMembership above.
  onReturn?: (sale: SaleDetail) => void
  // S4-24b: add product lines to this already-recorded sale. Omitted entirely
  // when the signed-in user lacks `sales:add_items` -- the same
  // hide-by-omission gate as the write callbacks above, and the Worker
  // enforces the identical action server-side.
  onAddItems?: (saleId: string | number, items: Array<{ product_id: number; quantity: number; applied_price_usd?: number; branch_id?: number; batch_id?: number; batch_label?: string; batch_expiry_date?: string; unlotted_stock?: boolean }>, review: SaleMutationReview) => Promise<SaleMutationUiResult> | SaleMutationUiResult
  // S4-30: amend this already-recorded sale -- change a line's quantity,
  // remove a line, replace one product with another, or correct the customer
  // delivery fee / staff-paid actual courier cost. Omitted entirely when the signed-in user lacks `sales:amend`, the
  // same hide-by-omission gate as every write callback above; the Worker
  // enforces the identical action server-side.
  onAmend?: (saleId: string | number, request: SaleAmendmentRequest & SaleMutationReview) => Promise<SaleMutationUiResult> | SaleMutationUiResult
  // Change or clear the driver of a delivery sale (null clears). Omitted when
  // the user lacks the grants; the Worker refuses a cancelled sale.
  onDriverChange?: (sale: SaleDetail, target: { id: number; name: string } | null) => Promise<boolean>
  // Asked before the review dialog opens: how many delivery expenses (linked to this sale and its current driver)
  // would move with the change. Null = the change was refused (the page already said why), so no dialog opens.
  onDriverPreview?: (sale: SaleDetail, target: { id: number; name: string } | null) => Promise<{ expenseCount: number } | null>
  // The sale's audit trail. NOT gated on the write permission: anyone who can
  // open the sale can see how it got that way -- hiding the trail from the
  // people who reconcile the books would defeat the feature. Resolves to null
  // when the history could not be fetched, which the view shows differently
  // from "this sale was never amended".
  onLoadAmendments?: (saleId: string | number) => Promise<SaleAmendmentRow[] | null>
  onOpenRecords?: (sale: SaleDetail) => void
  t: TranslateFn
  fmtUSD: MoneyFormatter
  fmtKHR: MoneyFormatter
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Typed change stays on the sale when the rest is paid, so the payment asks for it too: 30.00 in, 5.00 back, 37.50 to pay leaves 12.50. A correction starts anew. */
function keptChangeUsd(sale: SaleDetail | null | undefined): number {
  return sale && !Number(sale.payment_correction_allowed || 0) ? roundMoney4(typedChangeUsd(sale)) : 0
}

// Every card in this modal wears the same shell, so "Sale", "Customer",
// "Delivery" and the items/money block are visibly one family instead of the
// four different treatments they used to be.
function SectionCard({ title, children, action, className = '' }: { title: string; children: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-gray-200 p-3 dark:border-gray-700 ${className}`}>
      <div className="mb-2 flex min-w-0 items-center justify-between gap-2">
        <div className="min-w-0 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{title}</div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      {children}
    </section>
  )
}

function parseItems(raw: SaleDetail['items']): SaleLineItem[] {
  if (Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is SaleLineItem => !!item && typeof item === 'object') : []
  } catch {
    return []
  }
}

export default function SaleDetailModal({
  sale,
  settings,
  covered = false,
  onClose,
  lineRefreshRequired = false,
  onRefreshLineReview,
  pendingStatus = false,
  statusRecoveryOwner,
  onRetryStatus,
  onDiscardStatus,
  onStatusChange,
  onAttachMembership,
  onCustomerAction,
  onCustomerDetails,
  onPrint,
  onConfirmReturn,
  onReturn,
  onAddItems,
  onAmend,
  onDriverChange,
  onDriverPreview,
  onLoadAmendments,
  onOpenRecords,
  t,
  fmtUSD,
  fmtKHR,
}: SaleDetailModalProps) {
  useEffect(() => {
    if (!pendingStatus || !statusRecoveryOwner) return
    return claimSyncProblemPresentation(statusRecoveryOwner)
  }, [pendingStatus, statusRecoveryOwner?.actorId, statusRecoveryOwner?.requestId, statusRecoveryOwner?.problem.errorId, statusRecoveryOwner?.problem.channel, statusRecoveryOwner?.problem.code])
  const { navigateTo, user, authReady, notify } = useApp() as { navigateTo?: (page: string, anchor?: string) => void; user?: SaleSecurityUser | null; authReady: boolean; notify?: (message: string, kind?: string) => void }
  useNoApprovalPopups()
  const securityFingerprint = saleSecurityFingerprint(user, authReady)
  const moneyCapability = useSaleMoneyCapability(Boolean(sale && user && authReady), securityFingerprint, sale?.money_precision_version !== 1)
  const savedMoneyVersion = sale?.money_precision_version === 1 ? 1 : 0
  const usesSavedExchangeRate = saleUsesSavedExchangeRate(sale)
  const savedExchangeRate = Number(sale?.exchange_rate)
  const saleSettlementRate = saleOwnExchangeRate(sale) ?? CURRENCY.DEFAULT_EXCHANGE_RATE
  const securityGenerationRef = useRef({ fingerprint: securityFingerprint, generation: 0 })
  const detailScope = `${advanceSaleSecurityScope(securityGenerationRef.current, securityFingerprint)}:${sale?.id ?? ''}`
  const detailScopeRef = useRef(detailScope)
  detailScopeRef.current = detailScope
  const detailAliveRef = useRef(true)
  const lineWriteOwnerRef = useRef<symbol | null>(null)
  const [pendingLineMutation, setPendingLineMutation] = useState<{ actor: string; kind: SaleLineMutationKind; body: Record<string, unknown> } | null>(null)
  const [lineUnreadable, setLineUnreadable] = useState<SaleLineMutationKind | null>(null)
  const [lineDiscardConfirm, setLineDiscardConfirm] = useState<'unreadable' | 'unclear' | null>(null)
  // What the last Retry or Discard came to, beside the change that waits. It locks nothing.
  const [lineRecoveryError, setLineRecoveryError] = useState('')
  const [lineRecoveryBusy, setLineRecoveryBusy] = useState(false)
  const [lineHeaderConflict, setLineHeaderConflict] = useState<{ actor: string; detail: string; scope: ReturnType<typeof captureActorReadScope>; kind: SaleLineMutationKind; body: Record<string, unknown>; quote: SaleMutationHeaderQuote } | null>(null)
  const [lineReviewConfirm, setLineReviewConfirm] = useState<{ actor: string; detail: string; scope: ReturnType<typeof captureActorReadScope>; kind: SaleLineMutationKind; body: Record<string, unknown>; quote: SaleMutationHeaderQuote } | null>(null)
  const lineMutationActor = (() => {
    try { const runtimeUrl = new URL(getSyncServerUrl() || window.location.origin, window.location.origin)
      return `${window.location.origin}|${runtimeUrl.origin}${runtimeUrl.pathname}|${String(user?.id || '')}` }
    catch { return '' }
  })()
  useEffect(() => { detailAliveRef.current = true; return () => { detailAliveRef.current = false } }, [])
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  const [newStatus, setNewStatus] = useState(sale?.sale_status || 'completed')
  const [statusNotes, setStatusNotes] = useState('')
  const [statusSaving, setStatusSaving] = useState(false)
  const [paymentConfig, setPaymentConfig] = useState<{ scope: string; status: 'loading' | 'ready' | 'failed'; value?: SettlementConfig }>({ scope: detailScope, status: 'loading' })
  const [paymentConfigReload, setPaymentConfigReload] = useState(0)
  const rawMethodsVersion = settings && typeof settings === 'object' ? String((settings as Record<string, unknown>).pos_payment_methods ?? '') : ''
  const rawRateVersion = settings && typeof settings === 'object' ? String((settings as Record<string, unknown>).exchange_rate ?? '') : ''
  const paymentConfigLoaded = paymentConfig.scope === detailScope && paymentConfig.status === 'ready'
  const settlementMethodKinds = parsePaymentMethodKinds(settings && typeof settings === 'object' ? (settings as Record<string, unknown>).pos_payment_method_kinds : undefined)
  const settlementSnapshot = (selectedSale: SaleDetail | null | undefined) => {
    const rawSettings = settings && typeof settings === 'object' ? settings as Record<string, unknown> : {}
    const configuredMethods = configuredSettlementMethods(rawSettings.pos_payment_methods)
    const savedRate = saleUsesSavedExchangeRate(selectedSale)
    // The sale's own booked rate, legacy or v1 -- never today's setting. A
    // sale with none shows the 4100 default; the Worker refuses to settle it.
    const exchangeRate = saleOwnExchangeRate(selectedSale) ?? CURRENCY.DEFAULT_EXCHANGE_RATE
    const owedReductionUsd = selectedSale ? returnOwedReductionUsd(selectedSale) : 0
    const rows = initialSettlementRows({
      paymentDetails: selectedSale?.payment_details,
      paymentMethod: selectedSale?.payment_method,
      amountPaidUsd: selectedSale?.amount_paid_usd,
      amountPaidKhr: selectedSale?.amount_paid_khr,
      // A return lowers what is owed by its debt part (returnOwedReductionUsd): settle the total less that.
      totalUsd: sumMoney4([owedReductionUsd > 0
        ? subtractMoney4(toNumber(selectedSale?.total_usd || selectedSale?.total), owedReductionUsd)
        : toNumber(selectedSale?.total_usd || selectedSale?.total), keptChangeUsd(selectedSale)]),
      exchangeRate,
      moneyPrecisionVersion: savedRate ? 1 : 0,
      configuredMethods,
    })
    return {
      saleId: String(selectedSale?.id ?? ''),
      expectedUpdatedAt: String(selectedSale?.updated_at || ''),
      configuredMethods,
      exchangeRate,
      rows,
      recordedIssue: recordedSettlementIssue({
        paymentDetails: selectedSale?.payment_details,
        paymentMethod: selectedSale?.payment_method,
        amountPaidUsd: selectedSale?.amount_paid_usd,
        amountPaidKhr: selectedSale?.amount_paid_khr,
      }),
    }
  }
  const [settlementSession, setSettlementSession] = useState(() => settlementSnapshot(sale))
  const paymentConfigReady = paymentConfigLoaded && !!paymentConfig.value &&
    JSON.stringify(settlementSession.configuredMethods) === JSON.stringify(paymentConfig.value.configuredMethods) &&
    settlementSession.exchangeRate === saleSettlementRate
  const [settlementRows, setSettlementRows] = useState<SettlementRow[]>(settlementSession.rows)
  const [cashShiftBlocked, setCashShiftBlocked] = useState(false)
  const settlementBaselineRef = useRef<SettlementRow[]>(settlementSession.rows)
  const settlementRequestIdRef = useRef(createSettlementRequestId())
  const addRequestIdRef = useRef(createSettlementRequestId())
  const amendRequestIdRef = useRef(createSettlementRequestId())
  const settlementFrozenRef = useRef(false)
  settlementFrozenRef.current = statusSaving || pendingStatus
  const [addMutationError, setAddMutationError] = useState('')
  const [amendMutationError, setAmendMutationError] = useState('')
  const modalPanelRef = useRef<HTMLDivElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const [payError, setPayError] = useState('')
  const [statusReviewRequestId, setStatusReviewRequestId] = useState(0)
  // Z8 (user, Aug 29): "credit is the same as awaiting payment, just that you
  // can click near the payment method to edit later." The Record-payment
  // affordance lives on the Payment-method field for an awaiting-payment
  // sale; clicking it selects the completing status (revealing the payment
  // inputs) and scrolls this section into view.
  const statusSectionRef = useRef<HTMLDivElement | null>(null)
  const startRecordPayment = () => {
    if (newStatus === 'awaiting_payment' || newStatus === (sale?.sale_status || 'completed')) setNewStatus('completed')
    setStatusReviewRequestId((requestId) => requestId + 1)
    setTimeout(() => statusSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60)
  }
  // "Paid now" on a change that raises the total: once the changed sale is here as Not Paid, its payment opens with the rest filled in.
  const [payRest, setPayRest] = useState(false)
  const [membershipNumber, setMembershipNumber] = useState(sale?.customer_membership_number || '')
  const [membershipSaving, setMembershipSaving] = useState(false)
  // S4-24b: "add items to this sale". Staged locally, written in one request,
  // and reviewed in a ConfirmDialog first -- this write deducts real stock, so
  // it gets the same review-before-commit treatment every other stock write on
  // this app has.
  const [addQuery, setAddQuery] = useState('')
  const [addCandidates, setAddCandidates] = useState<AddProductCandidate[]>([])
  const [addSearching, setAddSearching] = useState(false)
  const [addLoadingMore, setAddLoadingMore] = useState(false)
  const [addSearchError, setAddSearchError] = useState('')
  const [addSearchFailedPage, setAddSearchFailedPage] = useState(1)
  const [addSearchPage, setAddSearchPage] = useState({ page: 1, pageSize: SALE_DETAIL_PRODUCT_PAGE_SIZE, total: 0, totalPages: 1 })
  const [addLines, setAddLines] = useState<StagedAddLine[]>([])
  const [addSaving, setAddSaving] = useState(false)
  const [addConfirmOpen, setAddConfirmOpen] = useState(false)
  const [addReview, setAddReview] = useState<{ draft: SaleLineDraft; body: Record<string, unknown>; lines: StagedAddLine[]; subtotalUsd: number } | null>(null)
  const addReviewedHeader = addReview?.body.expected_header_quote as SaleMutationHeaderQuote | undefined
  const addDraftRef = useRef<SaleLineDraft | null>(null)
  const amendDraftRef = useRef<SaleLineDraft | null>(null)
  // ONE step, and it is the POS's. WHICH row of the family, at WHICH branch,
  // with WHICH received date is the shared option sheet's question on every
  // surface (components/shared/ProductOptionSheet.tsx mounts the POS's own
  // components/pos/ProductDetailSheet.tsx). This flow used to answer it and
  // then open a SECOND, private modal -- SaleDetailProductPicker.tsx, a
  // layout the POS has never rendered -- to ask the received date, the
  // quantity and the price all over again. That modal is deleted: the pick
  // stages the line directly, and quantity/price are edited on the staged row
  // the same way a POS cart line is edited.
  const [addSheetGroup, setAddSheetGroup] = useState<AddProductCandidate | null>(null)
  // Replace used to be a flat list that committed the swap on the first tap,
  // with no branch quantity and no way to say WHICH option or received date.
  // It now opens the same option sheet every other picker opens.
  const [replacePicking, setReplacePicking] = useState<AddProductCandidate | null>(null)
  const addSearchSeqRef = useRef(0)
  const addSearchInputRef = useRef<HTMLInputElement | null>(null)
  // The card colours its quantity by the owner's Stock Alerts numbers, the
  // same source the POS grid reads.
  const lowStockConfig = useLowStockConfig()
  /**
   * Units on the shelf THIS sale sells from.
   *
   * The POS card reads its branch filter's shelf; here the shelf is fixed --
   * the sale's own branch -- and it must be the SAME number the pick is then
   * capped at, or the card advertises 32 (2 at the shop, 30 at the warehouse)
   * over a sale the Worker will only let take 2. That cap is
   * branchStockQuantity, so this is branchStockQuantity too.
   */
  // A sale made at a branch that has since been disabled (an old Shop sale after the branch consolidation) sells its
  // added and replacement goods from the active branch the operator confirms first (the shared redirect float and
  // confirm, api/branchRedirect.ts). The sale and its lines keep their own branch; the Worker takes the stock at the
  // confirmed branch (X-Branch-Redirect). While the sale's branch is active nothing here changes.
  const branchRows = useBranchRows()
  const saleBranchRow = branchRows?.find((row) => String(row.id) === String(sale?.branch_id ?? '')) ?? null
  const saleBranchDisabled = !!saleBranchRow && !branchIsActive(saleBranchRow)
  const [stockRedirect, setStockRedirect] = useState<number | null>(null)
  useEffect(() => { setStockRedirect(null) }, [detailScope, sale?.id])
  const stockBranchId: number | string | null = saleBranchDisabled ? stockRedirect : (sale?.branch_id ?? null)
  const confirmStockRedirect = async (): Promise<boolean> => {
    if (!saleBranchDisabled) return true
    if (stockRedirect !== null) return true
    const detail = clientBranchRedirectDetail(branchRows || [], sale?.branch_id, { sells: true })
    if (!detail) {
      setAddMutationError(translateOr('branch_redirect_no_target', 'No active branch can take this change. Nothing was changed.'))
      return false
    }
    const target = await askBranchRedirect({ code: BRANCH_REDIRECT_REQUIRED_CODE, detail })
    if (target === null || !detailAliveRef.current) return false
    setStockRedirect(target)
    return true
  }
  const stockRedirectFields = (): { branch_redirect_id?: number } => (saleBranchDisabled && stockRedirect !== null ? { branch_redirect_id: stockRedirect } : {})
  const cardStock = useCallback(
    (row: AddProductCandidate): number => branchStockQuantity(row, stockBranchId) ?? toNumber(row.stock_quantity),
    [stockBranchId],
  )
  const addCandidateGroups = useMemo(() => buildProductGroups(addCandidates, new Map(), { preserveInputOrder: true }).map((group) => {
    const choices = (group.sellableItems.length ? group.sellableItems : [group.leadProduct]) as AddProductCandidate[]
    const lead = choices[0] || group.leadProduct as AddProductCandidate
    return {
      ...lead,
      __displayName: group.name || String(lead.name || ''),
      __groupKey: group.key,
      __groupChoices: choices,
      // Summed on the sale's shelf, not across every branch -- the group's
      // total has to be the total of the numbers its options would show.
      __groupStock: choices.reduce((sum, row) => sum + cardStock(row), 0),
      __groupKind: group.groupKind,
      __groupMaxPrice: group.maxSellingPriceUsd,
    } satisfies AddProductCandidate
  }), [addCandidates, cardStock])
  const addSearchVisible = addCandidateGroups.length
  const addSearchTotal = Math.max(addSearchVisible, addSearchPage.total)
  const addSearchCanLoadMore = saleProductSearchHasMore(addSearchPage)
  /**
   * One search result, described as a POS card. Both product searches on this
   * screen spread this, so they cannot answer the same query differently --
   * which is how they drifted apart the first time.
   */
  const productCardProps = (candidate: AddCandidateGroup) => ({
    product: candidate,
    // A family of one is a flat product: it has no options to count, and the
    // card prints its "qty unit" rather than an "Options: 1" row.
    variants: (candidate.__groupChoices?.length || 0) > 1 ? (candidate.__groupChoices as AddProductCandidate[]) : [],
    groupMeta: {
      groupKind: String(candidate.__groupKind || 'option'),
      maxSellingPriceUsd: toNumber(candidate.__groupMaxPrice),
      stockTotal: toNumber(candidate.__groupStock),
    },
    getStock: cardStock,
    lowStockConfig,
    promotionRules: NO_PROMOTION_RULES,
    // The sale's own rate: what its money was already converted at.
    exchangeRate: toNumber(sale?.exchange_rate) || 4100,
    fmtUSD,
    fmtKHR,
    t,
    copy: (en: string, km = en): string => (isKhmer ? km : en),
  })
  const closeAddPicker = (): void => {
    setAddSheetGroup(null)
    requestAnimationFrame(() => { if (document.activeElement === document.body) addSearchInputRef.current?.focus() })
  }

  // S4-30. `amendments === null` means "not loaded / could not load"; an empty
  // array means "the server says this sale was never amended". They render
  // differently on purpose -- showing the second for the first would be the
  // exact silent gap this feature exists to close.
  const [amendments, setAmendments] = useState<SaleAmendmentRow[] | null>(null)
  const [amendmentsLoading, setAmendmentsLoading] = useState(false)
  const [amendmentsFailed, setAmendmentsFailed] = useState(false)
  // Which line's inline amend controls are open, and what is typed in them.
  const [amendLineId, setAmendLineId] = useState<number | null>(null)
  const [amendQtyText, setAmendQtyText] = useState('')
  const [amendPriceText, setAmendPriceText] = useState('')
  const [amendDiscountText, setAmendDiscountText] = useState('')
  const [amendDiscountType, setAmendDiscountType] = useState<'percent' | 'fixed' | null>(null)
  const [amendSaving, setAmendSaving] = useState(false)
  const [amendConfirm, setAmendConfirm] = useState<{ request: SaleAmendmentRequest; draft: SaleLineDraft; title: string; summary: string } | null>(null)
  // The delivery fee editor: the CORRECTED value, not a delta. A cashier
  // reading "$1.50" and typing what it should be cannot get the arithmetic
  // wrong; the ledger derives the "+$0.50" the owner asked to see.
  const [feeEditing, setFeeEditing] = useState(false)
  const [feeText, setFeeText] = useState('')
  // Owner (Sep 17, P10-23): "sales after made, the sale rows, free can't be
  // changed to paid by customer". The payer is edited in the same row as the
  // amount because it is the same fact -- the terms of this delivery's fee.
  const [feePayer, setFeePayer] = useState<'customer' | 'store'>('customer')
  const [actualCostEditing, setActualCostEditing] = useState(false)
  const [actualCostText, setActualCostText] = useState('')
  const [deliveryAdding, setDeliveryAdding] = useState(false)
  // G3: the driver of a delivery sale is changed or cleared with the same
  // searchable picker the Add delivery form uses.
  const [driverChanging, setDriverChanging] = useState(false)
  const [driverSaving, setDriverSaving] = useState(false)
  // The reviewed change: null target = remove the driver. The dialog shows the sale's driver before and after.
  const [driverConfirm, setDriverConfirm] = useState<{ target: DeliveryContactOption | null; expenseCount: number } | null>(null)
  const [deliverySearch, setDeliverySearch] = useState('')
  const [deliveryOptions, setDeliveryOptions] = useState<DeliveryContactOption[]>([])
  const [deliveryContact, setDeliveryContact] = useState<DeliveryContactOption | null>(null)
  const [deliveryContactsLoading, setDeliveryContactsLoading] = useState(false)
  const [deliveryContactsError, setDeliveryContactsError] = useState('')
  // Replace: the line being replaced, while the existing product search picks
  // its replacement. Reuses the add-items search rather than growing a second
  // picker with its own bugs.
  const [replaceLineId, setReplaceLineId] = useState<number | null>(null)
  // Bumped after every successful amendment so the trail below reloads. The
  // history is the record of what just happened; a stale one would be the
  // least useful thing on the screen.
  const [amendReloadToken, setAmendReloadToken] = useState(0)

  const saleId = sale?.id
  useEffect(() => {
    setPaymentConfig((current) => ({ ...current, scope: detailScope, status: 'loading' }))
    if (!authReady) return
    return startSettlementConfigRead(readSettlementConfig, (value) => {
      setPaymentConfig({ scope: detailScope, status: 'ready', value })
    }, () => { setPaymentConfig((current) => ({ ...current, scope: detailScope, status: 'failed' })) })
  }, [detailScope, authReady, rawMethodsVersion, rawRateVersion, paymentConfigReload])

  useEffect(() => {
    if (!paymentConfigLoaded || !paymentConfig.value || statusSaving || pendingStatus) return
    // Eligibility and rate may hydrate after open. Never replace typed tender
    // rows, baseline, or request identity here; pending requests stay exact.
    setSettlementSession((current) => ({ ...current, ...paymentConfig.value, exchangeRate: saleSettlementRate }))
  }, [paymentConfig, paymentConfigLoaded, statusSaving, pendingStatus, saleSettlementRate])

  const lastServerStatusRef = useRef(`${detailScope}:${sale?.sale_status || 'completed'}`)
  useEffect(() => {
    if (statusSaving || pendingStatus) return
    const serverStatus = `${detailScope}:${sale?.sale_status || 'completed'}`
    if (lastServerStatusRef.current === serverStatus) return
    lastServerStatusRef.current = serverStatus
    setNewStatus(sale?.sale_status || 'completed')
  }, [detailScope, sale?.sale_status, statusSaving, pendingStatus])

  useEffect(() => {
    const next = settlementSnapshot(sale)
    setSettlementSession(next)
    setSettlementRows(next.rows)
    settlementBaselineRef.current = next.rows
    settlementRequestIdRef.current = createSettlementRequestId()
    addRequestIdRef.current = createSettlementRequestId()
    amendRequestIdRef.current = createSettlementRequestId()
    addDraftRef.current = null
    amendDraftRef.current = null
    setAddReview(null)
    setAddConfirmOpen(false)
    setAmendConfirm(null)
    setAddMutationError('')
    setAmendMutationError('')
    setActualCostEditing(false)
    setActualCostText('')
    setAmendLineId(null)
    setAmendQtyText('')
    setAmendPriceText('')
    setAmendDiscountText('')
    setAmendDiscountType(null)
    setDeliveryAdding(false)
    setDriverChanging(false)
    setDeliverySearch('')
    setDeliveryOptions([])
    setDeliveryContact(null)
    setDeliveryContactsError('')
    setPayError('')
    // Sale identity starts a new draft. Configuration has a separate guarded
    // hydration lifecycle, so opening before settings load cannot freeze [].
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailScope])

  useEffect(() => {
    if (!deliveryAdding && !driverChanging) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      setDeliveryContactsLoading(true)
      setDeliveryContactsError('')
      getSaleDeliveryOptions(deliverySearch.trim())
        .then((payload) => {
          if (!cancelled) setDeliveryOptions(deliveryContactRows(payload))
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            setDeliveryOptions([])
            setDeliveryContactsError((error as Error)?.message || translateOr('delivery_drivers_load_error', 'Could not load delivery drivers.'))
          }
        })
        .finally(() => { if (!cancelled) setDeliveryContactsLoading(false) })
    }, 200)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [deliveryAdding, driverChanging, deliverySearch, detailScope])
  const amendmentsLoaderRef = useRef(onLoadAmendments)
  amendmentsLoaderRef.current = onLoadAmendments
  const hasAmendmentsLoader = !!onLoadAmendments
  useEffect(() => {
    if (!hasAmendmentsLoader || saleId === undefined || saleId === null) return
    let cancelled = false
    setAmendmentsLoading(amendments === null)
    setAmendmentsFailed(false)
    void (async () => {
      const rows = await amendmentsLoaderRef.current!(saleId).catch(() => null)
      if (cancelled) return
      setAmendments(rows)
      setAmendmentsFailed(rows === null)
      setAmendmentsLoading(false)
    })()
    return () => { cancelled = true }
  }, [hasAmendmentsLoader, detailScope, amendReloadToken])

  // The POS's own tracked-ids lookup, scoped to this sale's branch. A FAILED
  // lookup must not collapse into "nothing is batch-tracked" -- that would
  // drop the received-date step from an addition that genuinely needs one and
  // move stock with no lot recorded -- so the last known set is kept and the
  // failure is logged, exactly as POS.tsx and TransferModal.tsx do.
  const canLoadSaleProducts = !!onAddItems || !!onAmend

  const loadAddProductSearchPage = async (text: string, page: number, append: boolean): Promise<void> => {
    const query = text.trim()
    if (!canLoadSaleProducts || !canSearchProductText(query)) return
    const seq = ++addSearchSeqRef.current
    const requestScope = detailScope
    if (append) setAddLoadingMore(true)
    else setAddSearching(true)
    setAddSearchError('')
    try {
      // This is a POS operation performed from a sale, not a Products-page
      // read. `surface=pos` preserves the existing Worker contract that a
      // cashier with POS or full Sales access can add/replace sale lines even
      // when Products-page access is absent. The endpoint paginates product
      // FAMILIES; matched siblings may expand `items` beyond pageSize.
      // The till's own search list when it is on this device (the ids it ranks), the text otherwise.
      const payload = await searchProducts({
        ...productSearchRequest(query).params,
        page,
        pageSize: SALE_DETAIL_PRODUCT_PAGE_SIZE,
        branchId: stockBranchId ?? undefined,
        surface: 'pos',
      })
      if (!detailAliveRef.current || detailScopeRef.current !== requestScope || seq !== addSearchSeqRef.current) return
      const result = normalizeSaleProductSearchPage<AddProductCandidate>(payload, page)
      setAddCandidates((current) => append ? mergeSaleProductSearchCandidates(current, result.items) : result.items)
      setAddSearchPage({ page: result.page, pageSize: result.pageSize, total: result.total, totalPages: result.totalPages })
      setAddSearchFailedPage(1)
    } catch (error: unknown) {
      if (!detailAliveRef.current || detailScopeRef.current !== requestScope || seq !== addSearchSeqRef.current) return
      if (!append) setAddCandidates([])
      setAddSearchFailedPage(page)
      setAddSearchError(error instanceof Error && error.message ? error.message : 'Could not load products.')
    } finally {
      if (detailAliveRef.current && detailScopeRef.current === requestScope && seq === addSearchSeqRef.current) {
        setAddSearching(false)
        setAddLoadingMore(false)
      }
    }
  }

  useEffect(() => {
    ++addSearchSeqRef.current
    const text = addQuery.trim()
    setAddSearchError('')
    setAddSearchFailedPage(1)
    setAddSearchPage({ page: 1, pageSize: SALE_DETAIL_PRODUCT_PAGE_SIZE, total: 0, totalPages: 1 })
    if (!canLoadSaleProducts || !canSearchProductText(text)) {
      setAddCandidates([])
      setAddSearching(false)
      setAddLoadingMore(false)
      return undefined
    }
    setAddCandidates([])
    setAddSearching(true) // the pause counts as searching: "No products matched" is an answer, never the wait for one
    const timer = window.setTimeout(() => { void loadAddProductSearchPage(text, 1, false) }, productSearchDelay(text, 300))
    return () => { window.clearTimeout(timer); ++addSearchSeqRef.current }
    // The request function deliberately belongs to this effect's render. Its
    // scope/query are captured and independently checked before publication.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addQuery, canLoadSaleProducts, detailScope, stockBranchId])

  // What makes two staged lines the SAME line, and how a pick folds into
  // what is already staged, both live in saleAddLines.ts -- one rule, tested
  // on data (tests/saleAddLines.test.ts) rather than on this file's text.
  const stagedLineKey = stagedAddLineKey
  // The shared POS sheet's pick IS the whole answer: which row, which shelf,
  // which received date. It lands as one staged line at one unit and the
  // row's own selling price, exactly as a POS tap adds one cart line -- the
  // Qty and Unit price boxes on the staged row below are where either is
  // changed, the same place a POS cart line is changed.
  const stageAddLineFromPick = (picked: AddProductCandidate, selection: SaleAddSheetSelection): void => {
    const line = stagedLineFromSheetPick(picked, selection, 1)
    if (!line) return
    setAddQuery('')
    setAddCandidates([])
    if (!addLines.length) addDraftRef.current = captureLineDraft()
    setAddLines((current) => mergeStagedAddLine(current, line))
  }
  const isKhmer = /[\u1780-\u17FF]/.test(t('cancel') || '')
  const translateOr = (key: string, fallbackEn: string, fallbackKm = fallbackEn): string => {
    const value = t(key)
    if (value && value !== key) return value
    return isKhmer ? fallbackKm : fallbackEn
  }

  // ---- scanner: camera and gun ----
  // A scan only fills a search; the person still picks the card. Typing, the camera
  // and the gun all end in changeAddQuery. It sits above the `!sale` return because
  // the two hooks below cannot follow it.
  const changeAddQuery = (value: string): void => {
    // Invalidate immediately, before React commits the next render/effect.
    // This closes the small window in which an older query could resolve
    // after the user has already typed a different value.
    ++addSearchSeqRef.current
    setAddQuery(value)
  }
  // Typing into the add-items box is dropped while a disabled sale branch has no
  // redirect yet (focusing the box asks for one), so a scan asks the same first.
  const fillAddSearch = (value: string): void => {
    if (!saleBranchDisabled || stockRedirect !== null) { changeAddQuery(value); return }
    void confirmStockRedirect().then((ready) => { if (ready && detailAliveRef.current) changeAddQuery(value) })
  }
  const replaceSearchInputRef = useRef<HTMLInputElement | null>(null)
  const tellScanMoved = (origin: ScanOrigin): void => {
    if (origin === 'field') notify?.(translateOr('scan_moved_to_search', 'Barcode moved to search', 'បាកូដត្រូវបានផ្លាស់ទៅប្រអប់ស្វែងរក'), 'info')
  }
  // One target at a time: the replace-line search while it is open, else add-items.
  useScannerWedge({
    enabled: replaceLineId === null,
    searchRef: addSearchInputRef,
    onScan: (code: string, origin: ScanOrigin) => { fillAddSearch(code); tellScanMoved(origin) },
  })
  useScannerWedge({
    enabled: replaceLineId !== null,
    searchRef: replaceSearchInputRef,
    onScan: (code: string, origin: ScanOrigin) => { changeAddQuery(code); tellScanMoved(origin) },
  })

  const items = useMemo(() => parseItems(sale?.items), [sale?.items])

  // ---- S4-30: amending ----
  //
  // Every amendment moves stock or money on a sale the customer has already
  // been given a receipt for, so each one is reviewed in a ConfirmDialog
  // before it is sent -- the same review-before-commit treatment every other
  // stock write in this app has. `submitAmendment` is the ONE place a request
  // is actually sent, so there is one error path and one reload.
  const amendmentRows: AmendmentDisplayRow[] = useMemo(
    () => toAmendmentDisplayRows(amendments, (value) => fmtUSD(value), t('delivery') || 'Delivery', {
      feeLabel: translateOr('delivery_fee', 'Delivery fee', 'ថ្លៃដឹក'),
      actualCostLabel: translateOr('delivery_actual_cost', 'Actual delivery cost', 'ថ្លៃដឹកដើម'),
      notRecordedLabel: translateOr('not_recorded', 'Not recorded', 'មិនទាន់កត់ត្រា'),
    }),
    [amendments, fmtUSD, t],
  )
  const amendmentGroups = useMemo(() => pairReplacements(amendmentRows), [amendmentRows])
  // The controls are offered only where the server would accept them. This is
  // a mirror of the server's guard, never the enforcement: the Worker also
  // checks the edit window and reads the real return records, neither of which
  // this side can prove.
  const canAmendThisSale = !!onAmend && saleLooksAmendable(sale as { sale_status?: string | null; return_count?: number | null })
  // Whether this amendment will touch stock, predicted the way the Worker
  // decides it (lib/saleAmendments.ts saleAmendmentMovesStock): S4-2's sticky
  // `stock_skipped` flag wins over the status, because a sale the system never
  // took units for must not have units handed back to it either.
  // Awaiting-payment sales already hold their units. Amendments to one of
  // those sales therefore move stock immediately, just like completed and
  // awaiting-delivery sales; excluding it here made the review preview lie
  // even though the server correctly deducted/restored the delta.
  const amendStockMoves = !Number(sale?.stock_skipped || 0)

  const headerQuote = (subtotal: number, overrides: Parameters<typeof quoteSaleMutationHeader>[3] = {}): SaleMutationHeaderQuote => {
    const raw = settings && typeof settings === 'object' ? settings as Record<string, unknown> : {}
    return quoteSaleMutationHeader(sale as unknown as Record<string, unknown>, subtotal, { tax_enabled: raw.tax_enabled, tax_rate: raw.tax_rate }, overrides)
  }

  /** Shows what this device still holds for this sale; answers the kind of a change that waits for its answer. */
  const showSavedLine = (): SaleLineMutationKind | null => {
    let store: Storage | null = null
    try { store = window.localStorage } catch { /* a browser that keeps nothing holds nothing */ }
    const saved = savedSaleLineChange(lineMutationActor, String(sale?.id ?? ''), store)
    const kind = saved.pending ? saved.pending.kind as SaleLineMutationKind : null
    setPendingLineMutation(saved.pending && kind ? { actor: lineMutationActor, kind, body: saved.pending.body } : null)
    setLineUnreadable(saved.unreadable)
    return kind
  }

  /** The new total of a refused change, when it can be shown for review here. */
  const reviewableHeader = (result: SaleMutationUiResult): SaleMutationHeaderQuote | null => {
    if (!result || typeof result !== 'object' || !('header_quote' in result) || result.code !== 'sale_header_quote_conflict' || !result.header_quote) return null
    const quote = result.header_quote as SaleMutationHeaderQuote
    try { return compareSaleHeaderQuote(quote, headerQuote(quote.subtotal_usd)) === 'missing' ? null : quote } catch { return null }
  }

  const executeLineMutation = async (kind: SaleLineMutationKind, body?: Record<string, unknown>, readOnly = false, discard?: 'settled' | 'any'): Promise<SaleMutationUiResult> => {
    if (lineWriteOwnerRef.current) return false
    if (body && lineUnreadable) return { mutationError: t('sale_line_unreadable') }
    const owner = Symbol('sale-line-request'), scope = captureActorReadScope('sale-line-request'), requestDetail = detailScope
    const current = () => detailAliveRef.current && detailScopeRef.current === requestDetail && isActorReadScopeCurrent(scope)
    const waitNote = (ms: number) => t('sale_line_wait').replace('{n}', String(Math.ceil(ms / 60_000)))
    if (!authReady || !user?.id || !sale || !lineMutationActor || !current()) return false
    lineWriteOwnerRef.current = owner
    setLineRecoveryBusy(true)
    try {
      const outcome = await runSaleLineMutation<SaleMutationUiResult>({ kind, actorId: lineMutationActor, entityId: String(sale.id), storage: window.localStorage, body, readOnly, discard, isCurrent: current,
        // Without the right, or once the edit window closed, the page has no way to send it.
        canSend: () => kind === 'sale-amendment' ? !!onAmend : !!onAddItems,
        readReceipt: frozen => getSaleLineReceipt(sale.id, kind === 'sale-add-items' ? 'add_items' : 'amendment', frozen),
        send: async frozen => {
          if (!current()) return false
          try {
            moneyCapability.assertReady()
            if (sale.money_precision_version !== 1 && frozen.kind !== 'delivery_actual_cost_changed') await moneyCapability.assertFreshReady()
          } catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { not_sent: true }) }
          if (!current()) return false
          if (kind === 'sale-amendment') return onAmend ? await onAmend(sale.id, frozen as unknown as SaleAmendmentRequest & SaleMutationReview) : false
          const { items: frozenItems, notes: _notes, ...review } = frozen
          return onAddItems ? await onAddItems(sale.id, frozenItems as Parameters<NonNullable<typeof onAddItems>>[1], review as SaleMutationReview) : false
        },
        isCommitted: result => result === true || (!!result && typeof result === 'object' && 'committed' in result && result.committed === true),
        isProvenUncommitted: result => !!result && typeof result === 'object' && 'proven_uncommitted' in result && result.proven_uncommitted === true,
        needsReceipt: result => !!result && typeof result === 'object' && 'code' in result && String(result.code).startsWith('money_precision'),
        // A header conflict that carries the new quote keeps its request for
        // the explicit "Review the updated total" replacement instead.
        keepForReview: result => !!reviewableHeader(result),
        onPending: frozen => { if (current()) setPendingLineMutation({ actor: lineMutationActor, kind, body: frozen }) },
      })
      if (!current()) return false
      if (outcome.committed) {
        setPendingLineMutation(null)
        setLineRecoveryError('')
        setLineHeaderConflict(null)
        setLineReviewConfirm(null)
        window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'sales' } }))
        return { committed: true, response: outcome.response ?? (outcome.result && typeof outcome.result === 'object' && 'response' in outcome.result ? outcome.result.response : outcome.result) }
      }
      if (outcome.released) {
        setPendingLineMutation(null)
        setLineRecoveryError('')
        setLineHeaderConflict(null)
        setLineReviewConfirm(null)
        setAmendConfirm(null)
        setAddConfirmOpen(false)
        if (!outcome.result) notify?.(t(outcome.unclear ? 'sale_line_discarded' : 'sale_line_not_saved'), 'info')
        if (outcome.unclear) {
          // It may have been saved: show the sale as the server has it now.
          void onRefreshLineReview?.()
          window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'sales' } }))
        }
        return outcome.result ?? false
      }
      setLineRecoveryError(outcome.waitMs ? waitNote(outcome.waitMs) : '')
      if (outcome.unclear && discard) setLineDiscardConfirm('unclear')
      const quote = reviewableHeader(outcome.result ?? false)
      if (quote) {
        setLineHeaderConflict({ actor: lineMutationActor, detail: requestDetail, scope, kind, body: outcome.body, quote: structuredClone(quote) })
        setAmendConfirm(null)
        setAddConfirmOpen(false)
      }
      return outcome.result ?? false
    } catch (error) {
      if (current()) {
        const { code, wait_ms: waitMs } = (error || {}) as { code?: unknown; wait_ms?: number }
        const waits = showSavedLine(), numberUsed = code === 'idempotency_conflict'
        setLineRecoveryError(!waits || numberUsed ? '' : waitMs ? waitNote(waitMs) : t('sale_line_no_answer'))
        // Retry can never do more under a used number: straight to the question.
        if (waits && numberUsed && !readOnly) setLineDiscardConfirm('unclear')
      }
      throw error
    } finally { if (lineWriteOwnerRef.current === owner) { lineWriteOwnerRef.current = null; if (current()) setLineRecoveryBusy(false) } }
  }

  const reviewLineHeader = async (): Promise<void> => {
    const conflict = lineHeaderConflict
    if (!conflict || conflict.actor !== lineMutationActor || conflict.detail !== detailScope || !isActorReadScopeCurrent(conflict.scope) || lineWriteOwnerRef.current) return
    const scope = captureActorReadScope('sale-line-request'), requestDetail = detailScope
    const current = () => detailAliveRef.current && detailScopeRef.current === requestDetail && isActorReadScopeCurrent(scope)
    const newBody = { ...structuredClone(conflict.body), client_request_id: createSettlementRequestId(), expected_header_quote: structuredClone(conflict.quote) }
    try {
      await withSaleLineMutationLock(lineMutationActor, String(sale?.id), current,
        () => replaceReviewedSaleLineHeader(conflict.kind, lineMutationActor, String(sale?.id), conflict.body, newBody, window.localStorage))
      if (!current()) return
      setPendingLineMutation({ actor: lineMutationActor, kind: conflict.kind, body: newBody })
      setLineHeaderConflict(null)
      setAmendConfirm(null)
      setAddConfirmOpen(false)
      setLineReviewConfirm({ actor: lineMutationActor, detail: requestDetail, scope, kind: conflict.kind, body: newBody, quote: conflict.quote })
    } catch { if (current()) setLineRecoveryError(showSavedLine() ? t('sale_line_no_answer') : '') }
  }

  const retryLineMutationAndClose = async (kind: SaleLineMutationKind, body?: Record<string, unknown>, review = lineReviewConfirm, discard?: 'settled' | 'any'): Promise<void> => {
    const requestDetail = detailScope, scope = captureActorReadScope('sale-line-request')
    const current = () => detailAliveRef.current && detailScopeRef.current === requestDetail && isActorReadScopeCurrent(scope)
    if (!current() || (body && (!review || review.actor !== lineMutationActor || review.detail !== requestDetail || !isActorReadScopeCurrent(review.scope)))) return
    try {
      const result = await executeLineMutation(kind, body, false, discard)
      if (!current() || !result || typeof result !== 'object') return
      if ('committed' in result && result.committed) onClose()
      else if (!reviewableHeader(result)) notify?.(saleLineRefusalText(result, t), 'error')
    } catch { /* The durable request and recovery notice remain available. */ }
  }

  const discardSavedLine = async (): Promise<void> => {
    const asked = lineDiscardConfirm
    setLineDiscardConfirm(null)
    if (asked === 'unclear') { if (pendingLineMutation) await retryLineMutationAndClose(pendingLineMutation.kind, undefined, null, 'any'); return }
    if (!lineUnreadable || lineWriteOwnerRef.current) return
    const scope = captureActorReadScope('sale-line-request'), requestDetail = detailScope
    const current = () => detailAliveRef.current && detailScopeRef.current === requestDetail && isActorReadScopeCurrent(scope)
    try { await discardUnreadableSaleLineRecord(lineUnreadable, lineMutationActor, String(sale?.id), current, window.localStorage) }
    catch (error) { if (current()) notify?.(String((error as Error)?.message || error), 'error') }
    if (current()) showSavedLine()
  }

  useEffect(() => {
    setPendingLineMutation(null)
    setLineUnreadable(null)
    setLineDiscardConfirm(null)
    setLineRecoveryError('')
    setLineRecoveryBusy(false)
    setLineHeaderConflict(null)
    setLineReviewConfirm(null)
    lineWriteOwnerRef.current = null
    if (!authReady || !user?.id || !sale?.id || !lineMutationActor) return
    const kind = showSavedLine()
    // Reopen only reads the exact receipt. A false/missing result never
    // submits; the operator must press Retry for that original body.
    if (kind) void executeLineMutation(kind, undefined, true).catch(() => {})
  }, [lineMutationActor, detailScope])

  const captureLineDraft = (): SaleLineDraft | null => {
    const expectedUpdatedAt = typeof sale?.updated_at === 'string' ? sale.updated_at : ''
    if (lineRefreshRequired || !sale?.id || !expectedUpdatedAt || !(savedExchangeRate > 0) || !lineMutationActor) return null
    return { detail: detailScope, actor: lineMutationActor, scope: captureActorReadScope('sale-line-review'), saleId: String(sale.id), expectedUpdatedAt, exchangeRate: savedExchangeRate }
  }

  const lineDraftOwned = (draft: SaleLineDraft | null): draft is SaleLineDraft => !lineRefreshRequired && !!draft
    && draft.detail === detailScope && draft.actor === lineMutationActor && draft.saleId === String(sale?.id)
    && isActorReadScopeCurrent(draft.scope)

  const lineDraftCurrent = (draft: SaleLineDraft | null): draft is SaleLineDraft => lineDraftOwned(draft)
    && draft.expectedUpdatedAt === sale?.updated_at && draft.exchangeRate === savedExchangeRate

  const lineDraftConflict = () => `${t('write_conflict_older_version').replace('{entityLower}', t('sale') || 'sale')} ${t('sale_edit_redo_latest')}`

  const stageAmendReview = (review: { request: SaleAmendmentRequest; title: string; summary: string }, draft = amendDraftRef.current): void => {
    if (!lineDraftCurrent(draft)) { setAmendMutationError(lineDraftConflict()); return }
    setAmendConfirm({ ...review, draft, request: structuredClone({ ...review.request,
      money_precision_version: 1, client_request_id: amendRequestIdRef.current,
      expected_exchange_rate: draft.exchangeRate, expected_updated_at: draft.expectedUpdatedAt,
    }) })
  }

  const submitAmendment = async (review = amendConfirm, payAfter = false): Promise<void> => {
    if (!onAmend || !sale || !review || !lineDraftOwned(review.draft)) return
    const requestScope = detailScope
    setPayRest(false)
    setAmendSaving(true)
    try {
      moneyCapability.assertReady()
      const result = await executeLineMutation('sale-amendment', { ...review.request, ...stockRedirectFields() })
      if (!detailAliveRef.current || detailScopeRef.current !== requestScope) return
      const changedRate = result && typeof result === 'object' ? Number((result as { exchangeRateChanged?: unknown }).exchangeRateChanged) : NaN
      const mutationError = result && typeof result === 'object' ? String((result as { mutationError?: unknown }).mutationError || '') : ''
      if (Number.isFinite(changedRate) && changedRate > 0) {
        setAmendMutationError(translateOr('sale_mutation_rate_changed', 'The exchange rate changed. Review the updated KHR rate, then confirm again.', 'អត្រាប្តូរប្រាក់បានផ្លាស់ប្តូរ។ សូមពិនិត្យអត្រា KHR ថ្មី ហើយបញ្ជាក់ម្តងទៀត។'))
      } else if (mutationError) {
        // A replacement line the Worker refuses because its branch is the
        // warehouse comes back as the exact English of a pack key; show the
        // pack's own sentence so a Khmer session does not read an English one.
        setAmendMutationError(saleLineRefusalText(result as Exclude<SaleMutationUiResult, boolean>, t))
      } else if (result !== false) {
        setAmendLineId(null)
        setReplaceLineId(null)
        setFeeEditing(false)
        setActualCostEditing(false)
        setDeliveryAdding(false)
        setDeliveryContact(null)
        setDeliverySearch('')
        setAmendQtyText('')
        setAmendPriceText('')
        setAmendDiscountText('')
        setAmendDiscountType(null)
        setAmendConfirm(null)
        setPayRest(payAfter)
        setAmendReloadToken((token) => token + 1)
      }
    } catch (error) {
      if (detailAliveRef.current && detailScopeRef.current === requestScope) setAmendMutationError(error instanceof Error && error.message === 'money_precision_unavailable' ? t('money_precision_unavailable') : String((error as Error)?.message || error))
    } finally {
      if (detailAliveRef.current && detailScopeRef.current === requestScope) setAmendSaving(false)
    }
  }

  /** Open the amend controls on one line, prefilled with its current quantity. */
  const startAmendLine = (lineId: number, currentQuantity: number, currentBasePrice: number, currentDiscountType: 'percent' | 'fixed' | null, currentDiscountValue: number): void => {
    amendDraftRef.current = captureLineDraft()
    setAmendLineId(lineId)
    setReplaceLineId(null)
    setAmendQtyText(String(currentQuantity))
    setAmendPriceText(Number.isFinite(currentBasePrice) ? String(currentBasePrice) : '')
    setAmendDiscountType(currentDiscountType)
    setAmendDiscountText(String(currentDiscountValue))
    setAmendMutationError('')
  }

  /** Stage quantity and final selling-price edits as one atomic amendment. */
  const stageLineUpdate = (lineId: number, currentQuantity: number, currentBasePrice: number, currentDiscountType: 'percent' | 'fixed' | null, currentDiscountValue: number, currentManualDiscount: number, name: string): void => {
    if (Number(amendQtyText) === currentQuantity && Number(amendPriceText) === currentBasePrice && amendDiscountType === currentDiscountType && Number(amendDiscountText) === currentDiscountValue) {
      setAmendMutationError(translateOr('amend_no_change', 'Enter a new quantity, price, or discount.'))
      return
    }
    try {
      if ([amendQtyText, amendPriceText, amendDiscountText].some(value => value.trim().startsWith('-')) || !amendQtyText.trim() || !amendPriceText.trim()) throw new Error('sale_item_pricing_invalid')
      const preview = saleLineEditPreview(items as unknown as Record<string, unknown>[], sale as unknown as Record<string, unknown>, lineId, {
        quantity: Number(amendQtyText),
        ...(Number(amendPriceText) !== currentBasePrice ? { selling_price_input_usd: sellingPriceCeilCent(amendPriceText) } : {}),
        ...(amendDiscountType !== currentDiscountType ? { manual_discount_type: amendDiscountType } : {}),
        ...(Number(amendDiscountText) !== currentDiscountValue ? { manual_discount_value: Number(amendDiscountText) } : {}),
      })
      if (!preview) { setAmendMutationError(translateOr('amend_no_change', 'Enter a new quantity, price, or discount.')); return }
      amendRequestIdRef.current = createSettlementRequestId()
      setAmendMutationError('')
      stageAmendReview({
        request: { ...preview.request, expected_header_quote: headerQuote(preview.subtotalUsd) },
        title: translateOr('amend_line_update_title', 'Update this item?', 'ធ្វើបច្ចុប្បន្នភាពទំនិញនេះ?'),
        summary: `${preview.pricingBasis === 'recorded' ? `${translateOr('sale_recorded_pricing', 'Recorded pricing', 'តម្លៃដែលបានកត់ត្រា')} · ` : ''}${name}: ${currentQuantity} → ${preview.quantity} · ${fmtUSD(currentBasePrice)} → ${fmtUSD(preview.basePriceUsd)} · ${translateOr('discount', 'Discount', 'បញ្ចុះតម្លៃ')} ${fmtUSD(currentManualDiscount)} → ${fmtUSD(preview.manualDiscountUsd)} · ${translateOr('total', 'Total', 'សរុប')} ${fmtUSD(preview.lineTotalUsd)}${preview.recordedTotalDerived ? ` · ${translateOr('sale_recorded_unit_fallback', 'Line total derived from the recorded unit price and quantity.', 'សរុបបន្ទាត់គណនាពីតម្លៃឯកតា និងបរិមាណដែលបានកត់ត្រា។')}` : ''}`,
      })
    } catch (error) {
      setAmendMutationError(saleSubmitRefusalText(error, t) ?? t('money_precision_unavailable'))
    }
  }

  const stageRemoval = (lineId: number, currentQuantity: number, name: string): void => {
    let expectedHeader: SaleMutationHeaderQuote
    let removal: ReturnType<typeof saleRemovalSubtotal>
    try { removal = saleRemovalSubtotal(items as unknown as Record<string, unknown>[], sale as unknown as Record<string, unknown>, lineId); expectedHeader = headerQuote(removal.subtotalUsd) }
    catch { setAmendMutationError(t('money_precision_unavailable')); return }
    amendRequestIdRef.current = createSettlementRequestId()
    setAmendMutationError('')
    stageAmendReview({
      request: { kind: 'line_removed', sale_item_id: lineId, expected_header_quote: expectedHeader, ...(removal.recordedTotalDerived ? { expected_recorded_line_total_usd: removal.expectedRecordedLineTotal } : {}) },
      title: translateOr('amend_remove_title', 'Take this off the sale?', 'ដកចេញពីការលក់នេះ?'),
      summary: `${name} × ${currentQuantity}${removal.recordedTotalDerived ? ` · ${translateOr('sale_recorded_unit_fallback', 'Line total derived from the recorded unit price and quantity.', 'សរុបបន្ទាត់គណនាពីតម្លៃឯកតា និងបរិមាណដែលបានកត់ត្រា។')}` : ''}`,
    }, captureLineDraft())
  }

  /**
   * Replace one product with another. Sent as ONE request so the server can
   * pair the removal and the addition under a single group id and the history
   * reads as the single act the cashier performed.
   */
  const stageReplacement = (candidate: AddProductCandidate, branchId: string | null = null): void => {
    const lineId = replaceLineId
    const productId = Number(candidate?.id)
    if (!lineId || !Number.isFinite(productId) || productId <= 0) return
    const line = items.find((item) => Number(item.id) === lineId)
    const quantity = toNumber(line?.quantity ?? line?.qty) || 1
    const replacementBranchId = branchId != null && String(branchId) !== '' && Number.isFinite(Number(branchId))
      ? Number(branchId)
      : null
    let replacementIntent: ReturnType<typeof stagedLinePricingIntent>
    let replacementHeader: SaleMutationHeaderQuote
    let removal: ReturnType<typeof saleRemovalSubtotal>
    try {
      moneyCapability.assertReady()
      const staged = stagedLineFromSheetPick(candidate, { branchId }, 1)
      if (!staged) throw new Error('sale_item_pricing_invalid')
      replacementIntent = stagedLinePricingIntent({ ...staged, quantity }, savedExchangeRate)
      removal = saleRemovalSubtotal(items as unknown as Record<string, unknown>[], sale as unknown as Record<string, unknown>, lineId, replacementIntent.pricing_quote.total_usd)
      replacementHeader = headerQuote(removal.subtotalUsd)
    } catch {
      setAmendMutationError(t('money_precision_unavailable'))
      return
    }
    setAddQuery('')
    setAddCandidates([])
    amendRequestIdRef.current = createSettlementRequestId()
    setAmendMutationError('')
    stageAmendReview({
      request: {
        kind: 'line_replaced',
        expected_header_quote: replacementHeader,
        ...(removal.recordedTotalDerived ? { expected_recorded_line_total_usd: removal.expectedRecordedLineTotal } : {}),
        sale_item_id: lineId,
        replacement: {
          product_id: productId,
          quantity,
          ...replacementIntent,
          ...(saleBranchDisabled ? { branch_id: Number(sale?.branch_id) } : replacementBranchId != null ? { branch_id: replacementBranchId } : {}),
        },
      },
      title: translateOr('amend_replace_title', 'Replace this product?', 'ជំនួសផលិតផលនេះ?'),
      summary: `${line?.product_name || line?.name || ''} → ${candidate?.name || `#${productId}`} × ${quantity}${removal.recordedTotalDerived ? ` · ${translateOr('sale_recorded_unit_fallback', 'Line total derived from the recorded unit price and quantity.', 'សរុបបន្ទាត់គណនាពីតម្លៃឯកតា និងបរិមាណដែលបានកត់ត្រា។')}` : ''}`,
    })
  }

  // The two payer names, in one place: the confirm summary and the toggle
  // must never disagree about what "Store" is called.
  const payerLabel = (payer: 'customer' | 'store'): string => (payer === 'store'
    ? translateOr('fee_by_store', 'Store', 'ហាង')
    : translateOr('fee_by_customer', 'Customer', 'អតិថិជន'))

  // Both delivery editors validate through utils/deliveryAmounts.ts, which is
  // the browser mirror of the Worker's lib/deliveryAmounts.ts (parity pinned by
  // tests/deliveryAmountParity.test.ts). Refusing here therefore refuses
  // exactly what the route would refuse -- and it SAYS SO. Before this, both
  // stage functions answered a bad or unchanged amount with a bare `return`:
  // Apply did nothing at all, with no dialog, no message and no reason, which
  // is the one thing a form is never allowed to do. The typed text is left
  // alone on every refusal, so the failed action keeps the form.
  const stageDeliveryFeeAmendment = (currentFeeUsd: number): void => {
    const parsed = parseDeliveryAmountUsd(feeText, 1)
    if (!parsed.ok) {
      setAmendMutationError(t(DELIVERY_AMOUNT_ERROR_KEYS[parsed.code]) || DELIVERY_AMOUNT_ERROR_KEYS[parsed.code])
      return
    }
    const next = parsed.usd
    const payerChanged = feePayer !== (deliveryPaidByStore ? 'store' : 'customer')
    // Switching a free delivery to customer-paid leaves the AMOUNT alone, so
    // the unchanged-amount refusal would have blocked exactly the correction
    // the owner asked for. It still refuses a form where nothing moved.
    if (!deliveryAmountChanged(currentFeeUsd, next, 1) && !payerChanged) {
      setAmendMutationError(translateOr('delivery_amount_unchanged', 'That is already the amount on this sale.', 'នេះជាចំនួនដែលមានស្រាប់លើការលក់នេះ។'))
      return
    }
    let expectedHeader: SaleMutationHeaderQuote
    try { expectedHeader = headerQuote(Number(sale?.subtotal_usd), { delivery_fee_usd: next, delivery_fee_paid_by: feePayer }) }
    catch { setAmendMutationError(t('money_precision_unavailable')); return }
    amendRequestIdRef.current = createSettlementRequestId()
    setAmendMutationError('')
    stageAmendReview({
      request: { kind: 'delivery_fee_changed', delivery_fee_usd: next, delivery_fee_paid_by: feePayer, expected_header_quote: expectedHeader },
      title: translateOr('amend_fee_title', 'Correct the delivery fee?', 'កែថ្លៃដឹក?'),
      // The payer is named in the summary only when it actually moves, so a
      // plain amount correction still confirms in the owner's own terms.
      summary: `${fmtUSD(currentFeeUsd)} → ${fmtUSD(next)}${payerChanged
        ? ` · ${translateOr('fee_paid_by', 'Fee Paid By', 'ថ្លៃបង់ដោយ')}: ${payerLabel(deliveryPaidByStore ? 'store' : 'customer')} → ${payerLabel(feePayer)}`
        : ''}`,
    })
  }

  const stageActualDeliveryCostAmendment = (currentCostUsd: number | null): void => {
    // Blank is the ONE refusal this field forgives, and it means "not
    // recorded" -- clearing a cost entered by mistake, which is a different
    // fact from a courier who worked for free. The route agrees, by asking the
    // same module the same question.
    const parsed = parseDeliveryAmountUsd(actualCostText, 1)
    if (!parsed.ok && parsed.code !== 'blank') {
      setAmendMutationError(t(DELIVERY_AMOUNT_ERROR_KEYS[parsed.code]) || DELIVERY_AMOUNT_ERROR_KEYS[parsed.code])
      return
    }
    const next = parsed.ok ? parsed.usd : null
    if (!deliveryAmountChanged(currentCostUsd, next, 1)) {
      setAmendMutationError(translateOr('delivery_amount_unchanged', 'That is already the amount on this sale.', 'នេះជាចំនួនដែលមានស្រាប់លើការលក់នេះ។'))
      return
    }
    amendRequestIdRef.current = createSettlementRequestId()
    setAmendMutationError('')
    stageAmendReview({
      request: { kind: 'delivery_actual_cost_changed', delivery_actual_cost_usd: next },
      title: translateOr('amend_actual_cost_title', 'Correct the actual delivery cost?', 'កែថ្លៃដឹកដើម?'),
      summary: `${currentCostUsd === null ? translateOr('not_recorded', 'Not recorded', 'មិនទាន់កត់ត្រា') : fmtUSD(currentCostUsd)} → ${next === null ? translateOr('not_recorded', 'Not recorded', 'មិនទាន់កត់ត្រា') : fmtUSD(next)}`,
    })
  }

  const stageDeliveryAddition = (): void => {
    if (!deliveryContact) {
      setAmendMutationError(translateOr('delivery_driver_required', 'Choose a delivery driver for this sale.', 'សូមជ្រើសរើសអ្នកដឹកជញ្ជូនសម្រាប់ការលក់នេះ។'))
      return
    }
    const fee = parseDeliveryAmountUsd(feeText, 1)
    if (!fee.ok) {
      setAmendMutationError(t(DELIVERY_AMOUNT_ERROR_KEYS[fee.code]) || DELIVERY_AMOUNT_ERROR_KEYS[fee.code])
      return
    }
    const cost = parseDeliveryAmountUsd(actualCostText, 1)
    if (!cost.ok && cost.code !== 'blank') {
      setAmendMutationError(t(DELIVERY_AMOUNT_ERROR_KEYS[cost.code]) || DELIVERY_AMOUNT_ERROR_KEYS[cost.code])
      return
    }
    const actualCost = cost.ok ? cost.usd : null
    let expectedHeader: SaleMutationHeaderQuote
    try { expectedHeader = headerQuote(Number(sale?.subtotal_usd), { is_delivery: true, delivery_fee_usd: fee.usd }) }
    catch { setAmendMutationError(t('money_precision_unavailable')); return }
    amendRequestIdRef.current = createSettlementRequestId()
    setAmendMutationError('')
    stageAmendReview({
      request: {
        kind: 'delivery_added',
        expected_header_quote: expectedHeader,
        delivery_contact_id: deliveryContact.id,
        delivery_fee_usd: fee.usd,
        delivery_actual_cost_usd: actualCost,
      },
      title: translateOr('add_delivery_title', 'Add delivery to this sale?', 'បន្ថែមការដឹកជញ្ជូនទៅការលក់នេះ?'),
      summary: `${deliveryContact.name || `#${deliveryContact.id}`} · ${translateOr('delivery_fee', 'Delivery fee')}: ${fmtUSD(fee.usd)} · ${translateOr('delivery_actual_cost', 'Actual delivery cost')}: ${actualCost === null ? translateOr('not_recorded', 'Not recorded') : fmtUSD(actualCost)}`,
    })
  }

  const settlementDirty = !!sale && saleReadsNotPaid(sale)
    && (newStatus === 'completed' || newStatus === 'awaiting_delivery')
    && !settlementRowsEqual(settlementRows, settlementBaselineRef.current)
  const [confirmingReturn, setConfirmingReturn] = useState(false)
  const saleWriteBusy = confirmingReturn || statusSaving || addSaving || amendSaving || lineRecoveryBusy || driverSaving
  useVisualViewportInset()
  // Under a product sheet the whole window waits; while a changed line has no answer yet, or the sale was changed elsewhere, everything but the way out of it does.
  const overlayRef = useRef<HTMLDivElement | null>(null)
  useInert(overlayRef, !!addSheetGroup || !!replacePicking)
  // Records, Close and scrolling stay. Print and Return do not: the paper could show a total that is no longer the sale's, and a return would start from its lines.
  const bodyLocked = pendingLineMutation?.actor === lineMutationActor || lineRefreshRequired
  const bodyRef = useRef<HTMLDivElement | null>(null)
  useInert(bodyRef, bodyLocked)
  const typedWork = settlementDirty || addLines.length > 0 || amendLineId !== null || feeEditing || actualCostEditing || deliveryAdding || driverChanging || !!statusNotes.trim()
  const baseCloseGuard = useCloseGuard({ dirty: typedWork }, () => { if (!saleWriteBusy) onClose() })
  const closeGuard = { ...baseCloseGuard, requestClose: () => { if (!saleWriteBusy) baseCloseGuard.requestClose() } }
  const holdsPage = typedWork || saleWriteBusy || covered
  const pageFree = useBesideWindow(true, holdsPage, onClose)
  const [takesFocus] = useState(!pageFree)

  // A committed edit that keeps this detail open moves the sale's version and
  // total. Payment that has not been opened yet starts from the new row, so
  // Record payment does not send the version from before the edit; an opened,
  // saving or pending payment keeps exactly what was reviewed.
  const paymentEntryOpen = !!sale && saleReadsNotPaid(sale) && (newStatus === 'completed' || newStatus === 'awaiting_delivery')
  const settlementVersionRef = useRef(`${detailScope}:${sale?.updated_at || ''}`)
  useEffect(() => {
    const version = `${detailScope}:${sale?.updated_at || ''}`
    if (settlementVersionRef.current === version || paymentEntryOpen || statusSaving || pendingStatus) return
    settlementVersionRef.current = version
    const next = settlementSnapshot(sale)
    setSettlementSession((current) => ({ ...next, configuredMethods: current.configuredMethods, exchangeRate: current.exchangeRate }))
    setSettlementRows(next.rows)
    settlementBaselineRef.current = next.rows
    settlementRequestIdRef.current = createSettlementRequestId()
  }, [detailScope, sale?.updated_at, paymentEntryOpen, statusSaving, pendingStatus])
  useEffect(() => {
    if (!payRest || paymentEntryOpen || saleWriteBusy || pendingStatus || lineRefreshRequired || !sale || !saleReadsNotPaid(sale)) return
    setPayRest(false)
    startRecordPayment()
  }, [payRest, sale?.updated_at, sale?.sale_status, paymentEntryOpen, saleWriteBusy, pendingStatus, lineRefreshRequired])

  useEffect(() => {
    if (!saleId) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (takesFocus) requestAnimationFrame(() => closeButtonRef.current?.focus())
    // The list may have been scrolled meanwhile, or another row pressed: that one keeps the focus.
    return () => {
      const active = document.activeElement
      if (!active || active === document.body || !active.isConnected || modalPanelRef.current?.contains(active)) previousFocus?.focus({ preventScroll: true })
    }
  }, [saleId, takesFocus])

  // The review dialogs drawn above this window; they do not take the keyboard themselves.
  const reviewOpen = addConfirmOpen || !!driverConfirm || !!amendConfirm || !!lineDiscardConfirm || (lineReviewConfirm?.actor === lineMutationActor && lineReviewConfirm.detail === detailScope && isActorReadScopeCurrent(lineReviewConfirm.scope))

  useEffect(() => {
    if (!saleId || covered || addSheetGroup || replacePicking || closeGuard.promptOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (listOwnsEscape() || (pageFree && !reviewOpen && pageDialogOpen())) return
        event.preventDefault()
        event.stopPropagation()
        if (reviewOpen) {
          // What each review's own Cancel does; while a write runs they are all refused.
          if (!saleWriteBusy) { setAddConfirmOpen(false); setAmendConfirm(null); setDriverConfirm(null); setLineReviewConfirm(null); setLineDiscardConfirm(null) }
          return
        }
        closeGuard.requestClose()
        return
      }
      if (event.key !== 'Tab' || pageFree) return
      const panel = modalPanelRef.current
      if (!panel) return
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      )).filter((element) => element.offsetParent !== null && !element.closest('[inert]'))
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [covered, addSheetGroup, replacePicking, closeGuard.promptOpen, closeGuard.requestClose, saleId, reviewOpen, saleWriteBusy, pageFree])

  if (!sale) return null

  const currentStatus = sale.sale_status || 'completed'
  // Payment state is independent of the return status (owner, 6 Oct 2026).
  const saleNotPaid = saleReadsNotPaid(sale)
  // What the sale shows and may be moved from: Awaiting Delivery for a paid
  // order not yet delivered, the return beside the payment state.
  const statusView = saleStatusDisplay(sale)
  // The Return action reuses the Returns section's own guards rather than
  // inventing new ones -- see utils/saleReturnGuard.ts, shared with the
  // receipt view so the two surfaces never disagree. The reason is stated up
  // front (disabled button + InfoHint) instead of letting someone walk into a
  // dead-end form.
  const returnBlockReason = getSaleReturnBlockReason({ sale_status: currentStatus, items })
  const bodyLockedReason = !bodyLocked ? '' : lineRefreshRequired ? t('write_conflict_reload_latest') : t('sale_line_recovery_pending')
  const returnBlockedReason = bodyLockedReason || (returnBlockReason === 'cancelled'
    ? translateOr('return_blocked_cancelled_sale', 'This sale was cancelled, so there is nothing to return.', 'ការលក់នេះត្រូវបានបោះបង់ ដូច្នេះគ្មានអ្វីត្រូវប្រគល់មកវិញទេ។')
    : returnBlockReason === 'fully_returned'
      ? translateOr('return_blocked_fully_returned', 'Every item on this sale has already been returned.', 'ទំនិញទាំងអស់ក្នុងការលក់នេះ ត្រូវបានប្រគល់មកវិញរួចហើយ។')
      : '')
  // ONE derivation of this sale's money column, shared with the printed
  // receipt (utils/receiptTotals.ts): the delivery fee split by who actually
  // paid it, the refund and net total, and a 'still owed' that counts riel.
  // Reading the raw row separately in each surface is how the two drifted
  // apart -- receiptTotals.test.ts asserts the column reconciles to total_usd
  // on fixtures rather than a reader trusting that it does.
  const totals = receiptTotalsFigures(sale)
  const roundingDisplay = totals.calculatedTotalUsd === null ? null : receiptRoundingDisplay(totals.roundingAdjustmentUsd, fmtUSD)
  const totalUsd = totals.totalUsd
  const totalKhr = totals.totalKhr
  const refundUsd = totals.refundUsd
  const refundParts = storedRefundParts(sale.refund_payments)
  // What the tender must cover: the total less the debt the returns lowered, as the Worker's settlement.
  const payableUsd = totals.owedReductionUsd > 0 ? subtractMoney4(totalUsd, totals.owedReductionUsd) : totalUsd
  const changeGivenUsd = keptChangeUsd(sale)
  const refundKhr = totals.refundKhr
  const membershipDiscountUsd = totals.membershipDiscountUsd
  const baseDiscountUsd = totals.discountUsd
  const itemDiscountUsd = totals.itemDiscountUsd
  const totalDiscountUsd = totals.totalDiscountUsd
  const taxUsd = totals.taxUsd
  const subtotalUsd = totals.subtotalUsd
  // subtotal_khr was already returned by GET /api/sales and already stored by
  // the POS, but the old Totals block printed a KHR line for the discounts and
  // the total while leaving the subtotal USD-only -- so the riel column had a
  // hole in it right at the top. It is shown now for the same reason the rest
  // are: the KHR column has to read straight down.
  const subtotalKhr = totals.subtotalKhr
  const amountPaidUsd = totals.paidUsd
  const amountPaidKhr = totals.paidKhr
  const changeUsd = totals.changeUsd
  const changeKhr = totals.changeKhr
  const taxKhr = totals.taxKhr
  // The fee AS STORED -- what the Edit control corrects -- plus the split by
  // who actually paid it. `total_usd` only ever carries a CUSTOMER-paid fee,
  // so printing the stored figure whoever paid it left this column over by
  // exactly the fee on every delivery the shop absorbed.
  const deliveryFeeUsd = totals.delivery.faceUsd
  const deliveryFeeKhr = totals.delivery.faceKhr
  const deliveryPaidByStore = totals.delivery.printsAsFree
  // The Worker drops the key for a reader who may not see the courier's cost; an
  // absent key is "not shown to you", which "Not recorded" would misreport.
  const actualCostVisible = Object.prototype.hasOwnProperty.call(sale, 'delivery_actual_cost_usd')
  const actualCostRaw = sale.delivery_actual_cost_usd
  const actualCostParsed = actualCostRaw === null || actualCostRaw === undefined || String(actualCostRaw).trim() === '' ? null : Number(actualCostRaw)
  const actualCostUsd = actualCostParsed !== null && Number.isFinite(actualCostParsed) && actualCostParsed >= 0 ? actualCostParsed : null
  const isDelivery = !!toNumber(sale.is_delivery) || !!String(sale.delivery_contact_name || '').trim()
  // DISPLAY is forgiving, WRITING is not. `isDelivery` above is deliberately
  // loose so a sale that names a driver but was never flagged still reads as a
  // delivery (S4-25). The Worker is not loose: guardDeliveryFeeAmendment and
  // guardDeliveryActualCostAmendment both test `Number(sale.is_delivery)` and
  // nothing else. Offering an Edit control under the looser test meant that on
  // exactly that class of sale -- driver named, flag never set -- every Apply
  // was guaranteed to come back 400: a control that promises what the route
  // will refuse. The write gate is now the same question the route asks, so the
  // refusal is unreachable rather than merely explained after the fact. Both
  // delivery money fields share it, because they share the route's guard.
  const canAmendDeliveryMoney = canAmendThisSale && !!toNumber(sale.is_delivery)
  // Owner rule (23 Sep 2026): the driver is editable in every status except
  // cancelled -- the same rule the Worker's driver change enforces.
  const canChangeDriver = !!onDriverChange && !!toNumber(sale.is_delivery) && currentStatus !== 'cancelled'
  // One review for the change: the driver before and after, and the delivery expenses that move with it.
  const openDriverReview = async (target: DeliveryContactOption | null): Promise<void> => {
    if (driverSaving) return
    setDriverSaving(true)
    try {
      const preview = onDriverPreview
        ? await onDriverPreview(sale, target ? { id: target.id, name: String(target.name || '') } : null)
        : { expenseCount: 0 }
      if (preview) setDriverConfirm({ target, expenseCount: preview.expenseCount })
    } finally { setDriverSaving(false) }
  }
  const driverExpenseLine = (target: DeliveryContactOption | null, count: number): string => {
    if (count <= 0) return ''
    if (!target) {
      return count === 1
        ? translateOr('driver_expense_unlinks_one', '1 delivery expense is unlinked from the driver', 'ចំណាយដឹកជញ្ជូន ១ ត្រូវដកចេញពីអ្នកដឹកជញ្ជូន')
        : translateOr('driver_expense_unlinks_many', '{count} delivery expenses are unlinked from the driver', 'ចំណាយដឹកជញ្ជូន {count} ត្រូវដកចេញពីអ្នកដឹកជញ្ជូន').replace('{count}', String(count))
    }
    const driver = String(target.name || '')
    return count === 1
      ? translateOr('driver_expense_moves_one', '1 delivery expense moves to {driver}', 'ចំណាយដឹកជញ្ជូន ១ ផ្លាស់ទៅ {driver}').replace('{driver}', driver)
      : translateOr('driver_expense_moves_many', '{count} delivery expenses move to {driver}', 'ចំណាយដឹកជញ្ជូន {count} ផ្លាស់ទៅ {driver}').replace('{count}', String(count)).replace('{driver}', driver)
  }
  const applyDriverChange = async (target: DeliveryContactOption | null): Promise<void> => {
    if (!onDriverChange || driverSaving) return
    setDriverSaving(true)
    try {
      if (await onDriverChange(sale, target ? { id: target.id, name: String(target.name || '') } : null)) {
        setDriverChanging(false)
        setDeliveryContact(null)
      }
    } finally { setDriverSaving(false); setDriverConfirm(null) }
  }
  const driverLabel = (name: unknown, phone: unknown): string => {
    const text = [sanitizeSaleDetailText(name), sanitizeSaleDetailText(phone)].filter(Boolean).join(' · ')
    return text || translateOr('no_driver', 'No driver', 'គ្មានអ្នកដឹកជញ្ជូន')
  }
  // One searchable driver picker for both Add delivery and Change driver.
  const renderDriverPicker = (inputId: string) => (
    <>
      <label className="block text-[11px] font-medium text-gray-600 dark:text-gray-300" htmlFor={inputId}>
        {translateOr('choose_delivery_driver', 'Choose a driver', 'ជ្រើសរើសអ្នកដឹកជញ្ជូន')}
      </label>
      <input
        id={inputId}
        type="search"
        value={deliverySearch}
        onChange={(event) => { setDeliverySearch(event.target.value); setDeliveryContact(null) }}
        placeholder={translateOr('search_delivery_contacts', 'Search delivery contacts', 'ស្វែងរកអ្នកដឹកជញ្ជូន')}
        className="input w-full text-sm"
      />
      {deliveryContactsLoading ? <div className="text-[11px] text-gray-400">{t('loading') || 'Loading…'}</div> : null}
      {deliveryContactsError ? <div role="alert" className="ui-error-field"><Sentences text={deliveryContactsError} /></div> : null}
      {!deliveryContactsLoading && !deliveryContactsError ? (
        <div className="max-h-36 space-y-1 overflow-y-auto">
          {deliveryOptions.map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => { setDeliveryContact(option); setAmendMutationError('') }}
              className={`flex w-full items-start justify-between gap-2 rounded border px-2 py-1.5 text-left text-xs ${deliveryContact?.id === option.id ? 'border-blue-500 bg-blue-100 dark:bg-blue-900/40' : 'border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800'}`}
            >
              <span className="font-medium text-gray-800 dark:text-gray-100">{option.name || `#${option.id}`}</span>
              <span className="text-gray-400">{deliveryOptionHint(option)}</span>
            </button>
          ))}
          {deliveryOptions.length === 0 ? <div className="text-[11px] text-gray-400">{t('no_data')}</div> : null}
        </div>
      ) : null}
    </>
  )
  // Driver info is DRIVER info. User, Sep 4 2026: "delivery only needs phone
  // and driver name...this is driver info, for customer name, phone and
  // address keep it same in customer section... make them compact".
  //
  // This SUPERSEDES S4-25, which hung all three delivery fields off the
  // delivery-fee row's label. That was one place too clever: three wrapped
  // lines of contact detail grew out of the left of a money row and shoved the
  // amount column down with them, and it put the driver's name in the totals
  // block, which is where money lives, not people. The two fields that are
  // genuinely about the driver now sit in the Sale card as ordinary compact
  // rows, on the same label/value rhythm as everything else there.
  const deliveryDriverName = sanitizeSaleDetailText(sale.delivery_contact_name)
  const deliveryDriverPhone = sanitizeSaleDetailText(sale.delivery_contact_phone)
  const customerIsAnonymous = isAnonymousCustomerIdentity(sale)
  // N21 (owner, Sep 6 2026): "i see the customer show delivery address and
  // address. just keep address ... because in sales only show address." The
  // Customer card used to carry BOTH an Address row and a Delivery address
  // row (shown whenever the drop address differed from the customer's own).
  // The second is gone. The drop address is not lost: it is still on the sale
  // row, still exported, and still printed on the receipt under the receipt
  // template's own delivery toggles -- only this card stops repeating it.
  //
  // The address itself renders through the shared kernel, because
  // sales.customer_address was snapshotted RAW out of customers.address,
  // which holds the Contact Options JSON -- that is the "[]" the owner saw.
  const customerAddress = contactDisplayAddress(sale.customer_address)
  const presentAddress = sale.customer_present_address
  const paymentDetails = parsePaymentDetails(sale.payment_details)
  const refundCreditLabel = translateOr('refund_credit', 'Refund credit', 'ប្រាក់សងវិញ')
  const paymentMethodShown = paymentDetails.some((detail) => detail.refund_credit)
    ? Array.from(new Set(paymentDetails.map((detail) => detail.refund_credit ? refundCreditLabel : detail.method))).join(' + ')
    : sale.payment_method
  // Outstanding balance: an on-credit / partially-paid sale (tender below
  // total). Shown so the admin detail no longer hides "still owed".
  //
  // Derived in receiptTotals.ts, which counts amount_paid_KHR as well. This
  // used to be `totalUsd - amountPaidUsd`, so a sale settled entirely in riel
  // -- the ordinary shape at this counter -- read as fully unpaid and showed
  // the whole total as still owed.
  const outstandingUsd = totals.outstandingUsd

  // An awaiting-payment sale is settled here even when it already has a
  // partial tender. The editor carries the full existing tender snapshot and
  // appends the outstanding amount; the server remains the coverage authority.
  const needsPaymentEntry = saleNotPaid
    && (newStatus === 'completed' || newStatus === 'awaiting_delivery')
  const paymentCorrection = needsPaymentEntry && Boolean(Number(sale.payment_correction_allowed || 0))

  // S4-24b. The surface is offered only where the Worker would actually
  // accept the write: a status that takes new lines, and no recorded returns
  // (a returned sale's contents belong to the Returns flow -- adding to it
  // would change what "already came back" means for records already written).
  const hasRecordedReturns = refundUsd > 0 || items.some((item) => toNumber(item.returned_quantity) > 0)
  const canOfferAddItems = !!onAddItems
    && STATUSES_ACCEPTING_ADDED_ITEMS.includes(currentStatus)
    && !hasRecordedReturns
  const retryAddProductSearch = (): void => {
    const text = addQuery.trim()
    if (!canSearchProductText(text)) return
    void loadAddProductSearchPage(text, addSearchFailedPage, addSearchFailedPage > 1)
  }
  const loadMoreAddProducts = (): void => {
    const text = addQuery.trim()
    if (!canSearchProductText(text) || !addSearchCanLoadMore || addSearching || addLoadingMore) return
    void loadAddProductSearchPage(text, addSearchPage.page + 1, true)
  }
  const searchProgressLabel = `${t('showing') || 'Showing'} ${addSearchVisible} ${t('of') || 'of'} ${addSearchTotal} ${t('products') || 'products'}`
  const addedSubtotalUsd = sumMoney4(addLines.map(line => multiplyMoney4(line.unitPriceUsd, line.quantity)))
  const addHeaderQuote = (() => {
    if (addConfirmOpen && addReviewedHeader) return addReviewedHeader
    try { return headerQuote(sumMoney4([Number(sale.subtotal_usd), addedSubtotalUsd])) }
    catch { return null }
  })()
  const projectedTotalUsd = addHeaderQuote?.total_usd ?? null
  // Same definition as outstandingUsd above (the kernel's one definition of
  // paid, on the sale's own money basis and booked rate), so the projection
  // cannot disagree with the figure it is projecting from. Cents, as the
  // Worker's add-items response reports it.
  const owedAtTotalUsd = (total: number): number => {
    try {
      const owed = recordedSaleOutstandingUsd({ ...sale, total_usd: total, exchange_rate: totals.exchangeRate })
      return owed > 0 ? Math.round((owed + changeGivenUsd) * 100 + Number.EPSILON) / 100 : 0
    } catch {
      return Math.max(0, total)
    }
  }
  const projectedOutstandingUsd = projectedTotalUsd == null ? null : owedAtTotalUsd(projectedTotalUsd)
  /** The review of a change that raises a sale with money on it above that money: what is owed then, and "Paid now" or "Owes". */
  const raisedReview = (total: number | null | undefined, submit: (payAfter: boolean) => void) => {
    const owed = total != null && total > totalUsd && (!saleNotPaid || amountPaidUsd > 0 || amountPaidKhr > 0) ? owedAtTotalUsd(total) : 0
    const hidden = total == null ? null : raiseHiddenByChange(sale, total, owed)
    return {
      changeNote: hidden ? <p data-raise-change-note="" className="rounded-lg bg-amber-50 p-3 text-amber-900 dark:bg-amber-900/20 dark:text-amber-100"><Sentences text={translateOr('raise_change_note', 'This sale shows {change} change. If the change was given, collect {amount} more.', 'ការលក់នេះបង្ហាញប្រាក់អាប់ {change}។ បើបានឲ្យប្រាក់អាប់រួចហើយ ត្រូវយក {amount} ទៀត។')
        .replace('{change}', fmtUSD(hidden.changeUsd)).replace('{amount}', fmtUSD(hidden.hiddenUsd))} /></p> : null,
      items: owed > 0 ? [{ label: translateOr('add_items_new_due', 'New amount due', 'ចំនួនត្រូវបង់ថ្មី'), value: fmtUSD(owed) }] : [],
      buttons: owed > 0 && onStatusChange ? {
        otherConfirm: { label: translateOr('paid_now', 'Paid now', 'បង់ឥឡូវ'), onConfirm: () => submit(true) },
        confirmLabel: translateOr('owes', 'Owes', 'ជំពាក់'),
      } : {},
    }
  }
  const addRaised = raisedReview(projectedTotalUsd, (payAfter) => { void submitAddItems(payAfter) })
  const amendRaised = raisedReview(amendConfirm?.request.expected_header_quote?.total_usd, (payAfter) => { void submitAmendment(amendConfirm, payAfter) })
  // Every status accepted by POST /:id/items now holds stock (including
  // awaiting_payment); only the sticky migration flag keeps a sale outside
  // the stock ledger. A branchless stock_skipped sale is therefore valid,
  // while a branchless stock-moving sale remains blocked in the picker.
  const addStockMoves = !Number(sale?.stock_skipped || 0)
  const addHasStockError = addStockMoves && addLines.some((line) => (
    line.stockQuantity <= 0 || line.quantity > line.stockQuantity
  ))

  const stageAddReview = (): void => {
    if (!onAddItems || !addLines.length || addHasStockError) return
    const draft = addDraftRef.current
    if (!lineDraftCurrent(draft)) {
      addDraftRef.current = captureLineDraft()
      setAddMutationError(lineDraftConflict())
      return
    }
    if (!addHeaderQuote) { setAddMutationError(t('money_precision_unavailable')); return }
    addRequestIdRef.current = createSettlementRequestId()
    setAddMutationError('')
    try {
      const body = { items: addLines.map((line) => ({
        product_id: line.productId,
        quantity: line.quantity,
        ...stagedLinePricingIntent(line, draft.exchangeRate),
        // The shelf the sheet resolved. Without it the Worker inherited the
        // sale's own branch, which is not necessarily the branch whose
        // quantity -- and whose lots -- the operator was reading.
        // A sale at a disabled branch keeps its own branch on every line; the shelf is the confirmed one.
        ...(saleBranchDisabled ? { branch_id: Number(sale.branch_id) } : line.branchId != null ? { branch_id: line.branchId } : {}),
        ...(line.batchId != null ? { batch_id: line.batchId } : {}),
        ...(line.batchLabel ? { batch_label: line.batchLabel } : {}),
        ...(line.batchExpiryDate ? { batch_expiry_date: line.batchExpiryDate } : {}),
        ...(line.unlottedStock ? { unlotted_stock: true } : {}),
      })), notes: '',
        money_precision_version: 1,
        expected_header_quote: structuredClone(addHeaderQuote),
        client_request_id: addRequestIdRef.current,
        expected_exchange_rate: draft.exchangeRate,
        expected_updated_at: draft.expectedUpdatedAt,
        ...stockRedirectFields(),
      }
      setAddReview({ draft, body: structuredClone(body), lines: structuredClone(addLines), subtotalUsd: addedSubtotalUsd })
      setAddConfirmOpen(true)
    } catch { setAddMutationError(t('money_precision_unavailable')) }
  }

  const submitAddItems = async (payAfter = false): Promise<void> => {
    if (!onAddItems || !addReview || !lineDraftOwned(addReview.draft)) return
    const requestScope = detailScope
    setPayRest(false)
    setAddSaving(true)
    try {
      moneyCapability.assertReady()
      const result = await executeLineMutation('sale-add-items', addReview.body)
      if (!detailAliveRef.current || detailScopeRef.current !== requestScope) return
      const changedRate = result && typeof result === 'object' ? Number((result as { exchangeRateChanged?: unknown }).exchangeRateChanged) : NaN
      const mutationError = result && typeof result === 'object' ? String((result as { mutationError?: unknown }).mutationError || '') : ''
      // The caller raises its own success/failure notice (it is the one that
      // knows whether stock actually moved), so this only clears the form and
      // steps out of the way on success.
      if (Number.isFinite(changedRate) && changedRate > 0) {
        setAddMutationError(translateOr('sale_mutation_rate_changed', 'The exchange rate changed. Review the updated KHR rate, then confirm again.', 'អត្រាប្តូរប្រាក់បានផ្លាស់ប្តូរ។ សូមពិនិត្យអត្រា KHR ថ្មី ហើយបញ្ជាក់ម្តងទៀត។'))
      } else if (mutationError) {
        setAddMutationError(saleLineRefusalText(result as Exclude<SaleMutationUiResult, boolean>, t))
      } else if (result !== false) {
        setAddLines([])
        setAddConfirmOpen(false)
        if (payAfter) setPayRest(true)
        else onClose()
      }
    } catch (error) {
      if (detailAliveRef.current && detailScopeRef.current === requestScope) setAddMutationError(error instanceof Error && error.message === 'money_precision_unavailable' ? t('money_precision_unavailable') : String((error as Error)?.message || error))
    } finally {
      if (detailAliveRef.current && detailScopeRef.current === requestScope) setAddSaving(false)
    }
  }

  const handleStatusUpdate = async (): Promise<void> => {
    if (pendingLineMutation?.actor === lineMutationActor) return
    if (!authReady || !onStatusChange || newStatus === statusView.status || settlementFrozenRef.current) return
    if (needsPaymentEntry && !paymentConfigReady) return
    const requestScope = detailScope
    let extra: Record<string, unknown> | null = null
    if (needsPaymentEntry) {
      if (!paymentCorrection && settlementSession.recordedIssue === 'malformed') {
        setPayError(translateOr('sale_settlement_record_malformed', 'The recorded payment details are malformed. Review and repair this sale before settling it.', 'ព័ត៌មានការទូទាត់ដែលបានកត់ត្រាមិនត្រឹមត្រូវ។ សូមពិនិត្យ និងកែការលក់នេះ មុនបញ្ចប់ការទូទាត់។'))
        return
      }
      if (!paymentCorrection && settlementSession.recordedIssue === 'mismatch') {
        setPayError(translateOr('sale_settlement_record_mismatch', 'The recorded payment total does not match its payment lines. Review and repair this sale before settling it.', 'ចំនួនការទូទាត់ដែលបានកត់ត្រា មិនត្រូវនឹងបន្ទាត់ការទូទាត់ទេ។ សូមពិនិត្យ និងកែការលក់នេះ មុនបញ្ចប់ការទូទាត់។'))
        return
      }
      if (!paymentCorrection && settlementSession.recordedIssue === 'allocation') {
        setPayError(translateOr('sale_settlement_allocation_missing', 'This sale has a combined payment summary without its original tender allocation. Repair the payment details before settling it.', 'ការលក់នេះមានសង្ខេបការទូទាត់រួម ប៉ុន្តែគ្មានការបែងចែកការទូទាត់ដើម។ សូមកែព័ត៌មានការទូទាត់ មុនបញ្ចប់។'))
        return
      }
      const payload = buildSettlementPayload(settlementRows, settlementSession.configuredMethods, paymentCorrection)
      const rowIssue = settlementRowsIssue(settlementRows, settlementSession.configuredMethods, paymentCorrection, settlementMethodKinds)
      // The row says it inline (SaleSettlementEditor); nothing is sent.
      if (rowIssue === 'riel_cash') return
      if (rowIssue === 'method') {
        setPayError(translateOr('sale_settlement_method_unavailable', 'Choose an active configured payment method for every row.', 'សូមជ្រើសវិធីទូទាត់សកម្មដែលបានកំណត់ សម្រាប់គ្រប់បន្ទាត់។'))
        return
      }
      if (rowIssue === 'amount') {
        setPayError(translateOr('sale_settlement_amount_invalid', 'Every payment row needs a positive USD or whole KHR amount.', 'គ្រប់បន្ទាត់ការទូទាត់ត្រូវការចំនួន USD វិជ្ជមាន ឬចំនួន KHR គត់។'))
        return
      }
      if (!payload) {
        setPayError(translateOr('payment_amount_required', 'Enter the amount received.', 'បញ្ចូលចំនួនទឹកប្រាក់ដែលបានទទួល។'))
        return
      }
      // The one definition of paid, on the basis the Worker's settlement uses:
      // a tender inside the half-cent band completes the sale here and there.
      if (settlementOutstandingUsd(settlementRows, { totalUsd: sumMoney4([payableUsd, changeGivenUsd]), exchangeRate: settlementSession.exchangeRate, moneyPrecisionVersion: usesSavedExchangeRate ? 1 : 0 }) > 0) {
        setPayError(translateOr('sale_settlement_full_required', 'The full sale balance must be covered before completing it.', 'ត្រូវទូទាត់គ្រប់ចំនួនសរុប មុនបញ្ចប់ការលក់។'))
        return
      }
      setPayError('')
      const bankChange = bankChangeQuestion({ rows: settlementRows.map((row) => ({ ...row, recorded: row.refundCredit === true || (!paymentCorrection && row.id.startsWith('recorded-')) })), totalUsd: payableUsd, changeGivenUsd, exchangeRate: settlementSession.exchangeRate, kinds: settlementMethodKinds }, t, fmtUSD)
      if (bankChange && (!(await askToConfirm(bankChange)) || detailScopeRef.current !== requestScope)) return
      extra = {
        ...payload,
        client_request_id: settlementRequestIdRef.current,
        expected_exchange_rate: settlementSession.exchangeRate,
        expected_updated_at: settlementSession.expectedUpdatedAt,
        replace_existing_payment: paymentCorrection,
      }
    }
    settlementFrozenRef.current = true
    setStatusSaving(true)
    try {
      const result = await onStatusChange(sale.id, newStatus, statusNotes, true, extra)
      if (!detailAliveRef.current || detailScopeRef.current !== requestScope) return
      const changedRate = result && typeof result === 'object'
        ? Number((result as { exchangeRateChanged?: unknown }).exchangeRateChanged)
        : NaN
      const settlementError = result && typeof result === 'object'
        ? String((result as { settlementError?: unknown }).settlementError || '')
        : ''
      if (Number.isFinite(changedRate) && changedRate > 0) {
        if (usesSavedExchangeRate) { setPayError(t('money_precision_unavailable')); return }
        setSettlementSession((current) => ({ ...current, exchangeRate: changedRate }))
        setPaymentConfigReload((value) => value + 1)
        settlementRequestIdRef.current = createSettlementRequestId()
        setPayError(translateOr('sale_settlement_rate_changed', 'The exchange rate changed. Review the updated balance, then confirm again.', 'អត្រាប្តូរប្រាក់បានផ្លាស់ប្តូរ។ សូមពិនិត្យសមតុល្យថ្មី ហើយបញ្ជាក់ម្តងទៀត។'))
      } else if (settlementError) {
        setPayError(settlementError)
      } else if (result !== false) {
        // The status route returns the exact committed sale timestamp. Carry
        // it into the next review before this surface closes: if the refreshed
        // row keeps the detail mounted, Record payment must guard against the
        // status write that just succeeded, not the version from before it.
        // Failed settlements never enter this branch, so their typed tender
        // rows and reviewed version remain available for a deliberate retry.
        setSettlementSession((current) => advanceSettlementReviewVersion(current, result))
        onClose()
      }
    } finally {
      if (detailAliveRef.current && detailScopeRef.current === requestScope) {
        settlementFrozenRef.current = false
        setStatusSaving(false)
      }
    }
  }

  const handleMembershipAttach = async (): Promise<void> => {
    const value = String(membershipNumber || '').trim()
    if (!value || !onAttachMembership) return
    setMembershipSaving(true)
    try {
      const ok = await onAttachMembership(sale.id, value)
      if (ok) onClose()
    } finally {
      setMembershipSaving(false)
    }
  }

  return createPortal(
    <div
      className={`modal-viewport-safe window-close-room pointer-events-auto fixed inset-0 z-[1050] flex items-end justify-center overflow-y-auto bg-black/50 sm:items-center sm:p-4 window-beside ${holdsPage ? 'window-beside-held' : ''}`}
      onClick={addSheetGroup || replacePicking ? undefined : closeGuard.requestClose}
      ref={overlayRef}
      aria-hidden={addSheetGroup || replacePicking ? true : undefined}
    >
      <div
        ref={modalPanelRef}
        role="dialog"
        aria-modal={pageFree ? undefined : 'true'}
        aria-label={translateOr('sale_details', 'Sale details', 'ព័ត៌មានលម្អិតការលក់')}
        className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl sm:max-w-3xl sm:rounded-2xl dark:bg-gray-800"
        onClick={(event: MouseEvent<HTMLDivElement>) => event.stopPropagation()}
      >
        {/* Compact record identity: on phones the receipt, time, branch and
            cashier share one wrapping metadata line. Wider screens retain the
            full date/time beneath the receipt and the labelled Sale rows.
            CopyableId can still wrap a long id instead of clipping it or
            replacing the accessible copy control with a hidden gesture. */}
        <div data-sale-detail-header="" className="flex flex-shrink-0 items-start justify-between gap-2 border-b border-gray-200 p-3 dark:border-gray-700 sm:p-4">
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-start gap-2">
              <div data-sale-detail-primary-meta="" className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-gray-400">
                <CopyableId
                  value={sale.receipt_number || ''}
                  copyLabel={translateOr('copy_receipt_number', 'Copy receipt number', 'ចម្លងលេខវិក្កយបត្រ')}
                  copiedLabel={t('copied') || 'Copied'}
                  className="!w-auto max-w-full flex-none sm:min-w-0 sm:flex-1"
                  valueClassName="font-mono text-sm font-bold text-gray-900 dark:text-white sm:text-base"
                />
              </div>
              <StatusBadge sale={sale} t={t} />
            </div>
            <div data-sale-detail-secondary-meta="" className="mt-1 flex min-w-0 items-center gap-2 overflow-x-auto whitespace-nowrap text-xs text-gray-500">
              <span>{fmtTime(sale.created_at)}</span>
              {sale.cashier_name ? <span aria-label={`${t('cashier') || 'Cashier'}: ${sale.cashier_name}`}>{sale.cashier_name}</span> : null}
              {sale.branch_name ? <span aria-label={`${t('branch') || 'Branch'}: ${sale.branch_name}`}>{sale.branch_name}</span> : null}
            </div>
            <SaleMarks sale={sale} t={t} fmtUSD={fmtUSD} />
            {onConfirmReturn && returnWaitsForConfirmation(sale) ? (
              <button type="button" disabled={saleWriteBusy || typedWork || paymentEntryOpen} className="btn-secondary mt-2 px-3 py-1.5 text-sm" onClick={() => { setConfirmingReturn(true); void onConfirmReturn(sale).finally(() => setConfirmingReturn(false)) }}>
                {t('confirm_return') || 'Confirm Return'}
              </button>
            ) : null}
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            disabled={saleWriteBusy}
            onClick={closeGuard.requestClose}
            className="window-close"
            aria-label={t('close') || 'Close'}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* One rhythm for the whole record (user, Sep 3 2026: "a row view is
            better instead of current broken view"). Every field is a
            label/value ROW -- Sale, Customer and Delivery no longer stack the
            label above the value while Totals used rows, which is what made
            the same modal read in two shapes at once. The money summary is
            not a separate box any more either: it lives in the SAME table as
            the line items, so subtotal / discounts / total land in the same
            right-aligned column as the line totals and can be scanned
            straight down. Every KHR figure now sits inside its own row's
            amount cell instead of floating underneath as an unlabelled
            right-aligned line. */}
        {lineUnreadable ? (
          <div role="alert" data-sale-line-unreadable="" className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            <p className="min-w-0 flex-1"><Sentences text={t('sale_line_unreadable')} /></p>
            <button type="button" disabled={lineRecoveryBusy} className="shrink-0 rounded border px-3 py-2 disabled:opacity-50" onClick={() => setLineDiscardConfirm('unreadable')}>{t('discard')}</button>
          </div>
        ) : null}
        {pendingLineMutation?.actor === lineMutationActor ? (
          <div role="alert" data-sale-line-pending="" className="border-b border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            <p><Sentences text={t('sale_line_recovery_pending')} /></p>
            {lineRecoveryError ? <p className="mt-1 font-semibold"><Sentences text={lineRecoveryError} /></p> : null}
            {(() => {
              // Display the durable reviewed request, never a fresh Settings
              // calculation: a reload must not hide the amount Retry sends.
              if (pendingLineMutation?.actor !== lineMutationActor) return null
              const quote = pendingLineMutation.body.expected_header_quote as SaleMutationHeaderQuote | undefined
              if (!quote) return null
              try { compareSaleHeaderQuote(quote, headerQuote(quote.subtotal_usd)) } catch { return null }
              return <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
                <dt>{t('tax')}</dt><dd className="text-right">{fmtUSD(quote.tax_usd)}</dd>
                <dt>{t('money_rounding_adjustment')}</dt><dd className="text-right">{fmtUSD(quote.rounding_adjustment_usd)}</dd>
                <dt>{t('total')}</dt><dd className="text-right">{fmtUSD(quote.total_usd)} / {fmtKHR(quote.total_khr)}</dd>
              </dl>
            })()}
            <button type="button" disabled={lineRecoveryBusy} className="mt-2 rounded border px-3 py-2 disabled:opacity-50" onClick={() => {
              void retryLineMutationAndClose(pendingLineMutation.kind)
            }}>{lineRecoveryBusy ? t('loading') : t('retry')}</button>
            <button type="button" disabled={lineRecoveryBusy} className="ml-2 mt-2 rounded border px-3 py-2 disabled:opacity-50" onClick={() => {
              void retryLineMutationAndClose(pendingLineMutation.kind, undefined, null, 'settled')
            }}>{t('discard')}</button>
            {lineHeaderConflict?.actor === lineMutationActor ? <button type="button" disabled={lineRecoveryBusy} className="ml-2 mt-2 rounded border px-3 py-2 disabled:opacity-50" onClick={() => { void reviewLineHeader() }}>{translateOr('sale_line_review_updated_total', 'Review the updated total', 'ពិនិត្យសរុបដែលបានធ្វើបច្ចុប្បន្នភាព')}</button> : null}
          </div>
        ) : null}
        {lineRefreshRequired ? <div role="alert" className="mx-4 my-2 rounded border p-2 text-sm">
          <span>{t('sale_amended')}</span>
          <button type="button" className="ml-2 underline" onClick={() => { void onRefreshLineReview?.() }}>{t('write_conflict_reload_latest')}</button>
        </div> : null}
        <div className="modal-scroll space-y-4 p-4" {...(bodyLocked ? { tabIndex: 0, role: 'region', 'aria-label': translateOr('sale_details', 'Sale details', 'ព័ត៌មានលម្អិតការលក់') } : {})}>
        <div ref={bodyRef} className="space-y-4">
          <div className="beside-stack grid gap-4 md:grid-cols-2">
            <SectionCard title={t('sale') || 'Sale'}>
              <DetailRowGroup>
                <div className="hidden sm:block"><DetailRow label={t('cashier') || 'Cashier'} value={sale.cashier_name} /></div>
                {/* Z8: an awaiting-payment (credit) sale carries no method yet
                    -- the field becomes a Record-payment affordance right here
                    "near the payment method", per the user. */}
                {saleNotPaid ? (
                  <DetailRow label={t('payment_method') || 'Payment method'}>
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-yellow-100 px-2 py-0.5 text-xs font-medium text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300">
                        {translateOr('credit_awaiting_payment', 'Not Paid', 'ប្រាក់ជំពាក់')}
                      </span>
                      <button
                        type="button"
                        onClick={startRecordPayment}
                        className="rounded-lg bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-900/30 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
                      >
                        {translateOr('record_payment', 'Record payment', 'កត់ត្រាការទូទាត់')}
                      </button>
                    </span>
                  </DetailRow>
                ) : (
                  /* S4-24: the split payment is no longer a row called
                     "Payment breakdown" -- it is the payment row's own detail,
                     which is exactly how the receipt prints it (Receipt.tsx
                     order_info passes the same list as the payment Row's
                     subValue). One fact, one row. */
                  <DetailRow label={t('payment_method') || 'Payment method'}>
                    <span className="block">
                      {sale.payment_method ? (
                        <EntityLink page="settings" anchor="hub:settings:settings" navigate={navigateTo} title={translateOr('open_payment_settings', 'Open payment settings', 'បើកការកំណត់វិធីទូទាត់')}>
                          <span className="badge-blue text-xs">{paymentMethodShown}</span>
                        </EntityLink>
                      ) : <span className="badge-blue text-xs">{t('none') || 'None'}</span>}
                      {paymentDetails.length > 1 ? (
                        <span className="mt-1 block space-y-0.5">
                          {paymentDetails.map((detail, index) => (
                            <span key={`${detail.method}-${index}`} className="flex justify-between gap-3 text-xs font-normal text-gray-500 dark:text-gray-400">
                              <EntityLink page="settings" anchor="hub:settings:settings" navigate={navigateTo} title={translateOr('open_payment_settings', 'Open payment settings', 'បើកការកំណត់វិធីទូទាត់')} className="min-w-0 flex-1 break-words">{detail.refund_credit ? refundCreditLabel : detail.method}</EntityLink>
                              <span className="shrink-0 tabular-nums">{fmtUSD(detail.amount_usd)}{detail.amount_khr > 0 ? ` · ${fmtKHR(detail.amount_khr)}` : ''}</span>
                            </span>
                          ))}
                        </span>
                      ) : null}
                    </span>
                  </DetailRow>
                )}
                <div className="hidden sm:block"><DetailRow label={t('branch') || 'Branch'}>{sale.branch_name ? <EntityLink page="branches" anchor="hub:branches:overview" navigate={navigateTo}>{sale.branch_name}</EntityLink> : null}</DetailRow></div>
                <DetailRow label={t('status') || 'Status'} value={getSaleStatusText(sale, t)} />
                {sale.source_return_id ? (
                  <DetailRow label={translateOr('replacement_for_return', 'Replacement for return', 'ការលក់ជំនួសសម្រាប់ការបង្វិលត្រឡប់')} value={`#${sale.source_return_id}`} mono />
                ) : null}
                {/* Driver, compact, in the section that describes the sale --
                    not in the money block and not in a card of its own. Each
                    row hides itself when empty (DetailRow's own rule), so a
                    walk-in sale is unchanged and a free delivery still names
                    its driver, which the fee row could not do when the fee was
                    zero and the row did not render. */}
                <DetailRow label={translateOr('driver', 'Driver', 'អ្នកដឹកជញ្ជូន')} value={deliveryDriverName} valueLink={deliveryDriverName ? <span className={deliveryPaidByStore ? 'line-through' : undefined}><EntityLink page="contacts" anchor="hub:contacts:delivery" search={deliveryDriverName} navigate={navigateTo}>{deliveryDriverName}</EntityLink></span> : undefined} />
                <DetailRow label={translateOr('driver_phone', 'Driver phone', 'ទូរស័ព្ទអ្នកដឹក')} value={deliveryDriverPhone} valueLink={deliveryDriverPhone ? <EntityLink page="contacts" anchor="hub:contacts:delivery" search={deliveryDriverPhone} navigate={navigateTo}>{deliveryDriverPhone}</EntityLink> : undefined} />
                {canChangeDriver ? (
                  <div className="py-1.5" data-sale-driver-change="">
                    <button
                      type="button"
                      disabled={driverSaving}
                      className="rounded border border-blue-200 px-2.5 py-1 text-xs font-semibold text-blue-700 dark:border-blue-800 dark:text-blue-300"
                      onClick={() => {
                        setDeliveryContact(null)
                        setDeliverySearch('')
                        setDriverChanging((open) => !open)
                      }}
                    >
                      {driverChanging ? (t('cancel') || 'Cancel') : deliveryDriverName ? translateOr('change_driver', 'Change driver', 'ប្ដូរអ្នកដឹកជញ្ជូន') : translateOr('choose_delivery_driver', 'Choose a driver', 'ជ្រើសរើសអ្នកដឹកជញ្ជូន')}
                    </button>
                    {driverChanging ? (
                      <div className="mt-2 space-y-2 rounded-lg border border-blue-100 bg-blue-50/50 p-2.5 dark:border-blue-900 dark:bg-blue-950/20">
                        {renderDriverPicker('sale-change-driver-search')}
                        <div className="flex flex-wrap gap-2">
                          <button type="button" disabled={driverSaving || !deliveryContact || String(deliveryContact.id) === String(sale.delivery_contact_id ?? '')} onClick={() => { void openDriverReview(deliveryContact) }} className="inline-flex items-center gap-1 rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                            {translateOr('amend_apply', 'Apply', 'អនុវត្ត')}
                          </button>
                          {deliveryDriverName || sale.delivery_contact_id ? (
                            <button type="button" disabled={driverSaving} onClick={() => { void openDriverReview(null) }} title={translateOr('remove_driver', 'Remove driver', 'ដកអ្នកដឹកជញ្ជូនចេញ')} aria-label={translateOr('remove_driver', 'Remove driver', 'ដកអ្នកដឹកជញ្ជូនចេញ')} className="rounded border border-red-200 px-2 py-1.5 text-red-700 disabled:opacity-50 dark:border-red-900 dark:text-red-300">
                              <UserX className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {!toNumber(sale.is_delivery) && canAmendThisSale ? (
                  <div className="py-1.5">
                    <button
                      type="button"
                      className="rounded border border-blue-200 px-2.5 py-1 text-xs font-semibold text-blue-700 dark:border-blue-800 dark:text-blue-300"
                      onClick={() => {
                        setAmendMutationError('')
                        setDeliveryAdding((open) => {
                          if (!open) {
                            amendDraftRef.current = captureLineDraft()
                            setFeeText('0')
                            setActualCostText('')
                            setDeliverySearch('')
                          }
                          return !open
                        })
                      }}
                    >
                      {deliveryAdding ? (t('cancel') || 'Cancel') : translateOr('add_delivery', 'Add delivery', 'បន្ថែមការដឹកជញ្ជូន')}
                    </button>
                    {deliveryAdding ? (
                      <div className="mt-2 space-y-2 rounded-lg border border-blue-100 bg-blue-50/50 p-2.5 dark:border-blue-900 dark:bg-blue-950/20">
                        {renderDriverPicker('sale-add-delivery-driver-search')}
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <label className="text-[11px] font-medium text-gray-600 dark:text-gray-300" htmlFor="sale-add-delivery-fee">
                            {translateOr('delivery_fee', 'Delivery fee', 'ថ្លៃដឹក')}
                            <input id="sale-add-delivery-fee" type="number" min="0" step="0.01" inputMode="decimal" value={feeText} onChange={(event) => setFeeText(event.target.value)} className="input mt-1 w-full text-sm tabular-nums" />
                          </label>
                          <label className="text-[11px] font-medium text-gray-600 dark:text-gray-300" htmlFor="sale-add-delivery-cost">
                            {translateOr('delivery_actual_cost', 'Actual delivery cost', 'ថ្លៃដឹកដើម')}
                            <input id="sale-add-delivery-cost" type="number" min="0" step="0.01" inputMode="decimal" value={actualCostText} onChange={(event) => setActualCostText(event.target.value)} placeholder={translateOr('not_recorded', 'Not recorded', 'មិនទាន់កត់ត្រា')} className="input mt-1 w-full text-sm tabular-nums" />
                          </label>
                        </div>
                        <button type="button" disabled={amendSaving} onClick={stageDeliveryAddition} className="rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
                          {translateOr('amend_apply', 'Apply', 'អនុវត្ត')}
                        </button>
                        {amendMutationError && !amendConfirm ? <div role="alert" className="ui-error-field"><Sentences text={amendMutationError} /></div> : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {/* N41 (owner, Sep 6 2026): "i see the delivery fees it should
                    show options to change delivery actual cost and the delivery
                    fees. both." So the courier cost is shown and is editable --
                    HERE, not in the totals footer. Two rulings meet on this one
                    figure and both of them hold:

                      S4-24 (Sep 4) took it out of the money summary. It is what
                      the shop PAID the driver, never part of what the customer
                      owes, and sitting under Change it invited the reader to
                      subtract it from a total it was never inside -- literally
                      the "difference" the owner asked to remove. That summary is
                      shaped like the receipt, and the receipt does not print it.

                      N41 (Sep 6) asks for it to be editable.

                    Both are satisfied by putting it in the staff-only block that
                    already names the driver and their phone: the margin figure
                    sits beside the person it was paid to, the receipt-shaped
                    summary is untouched, and a customer-facing surface still
                    never sees it. */}
                {isDelivery && actualCostVisible ? (
                  <div data-sale-actual-cost="" className="min-w-0 space-y-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <label htmlFor="amend-delivery-actual-cost" className="min-w-0 flex-1 text-xs leading-relaxed text-gray-500">
                        {actualCostEditing ? translateOr('amend_actual_cost_new', 'New actual delivery cost', 'ថ្លៃដឹកដើមថ្មី') : translateOr('delivery_actual_cost', 'Actual delivery cost', 'ថ្លៃដឹកដើម')}
                      </label>
                      {actualCostEditing ? <>
                        <span className="text-xs" aria-hidden="true">$</span>
                        <input id="amend-delivery-actual-cost" type="number" min="0" step="0.01" inputMode="decimal"
                          value={actualCostText}
                          onChange={(event) => { setActualCostText(event.target.value); setAmendMutationError('') }}
                          disabled={amendSaving} placeholder="0.00" className="w-16 shrink-0 rounded border border-gray-300 px-1 py-1 text-sm tabular-nums dark:border-gray-600 dark:bg-gray-800" />
                          <button type="button" disabled={amendSaving} onClick={() => stageActualDeliveryCostAmendment(actualCostUsd)} className="min-h-10 shrink-0 rounded px-1 text-xs font-semibold text-blue-700 dark:text-blue-300">{translateOr('amend_apply', 'Apply', 'អនុវត្ត')}</button>
                          <button type="button" disabled={amendSaving} onClick={() => setActualCostEditing(false)} className="min-h-10 shrink-0 rounded px-1 text-xs">{t('cancel') || 'Cancel'}</button>
                      </> : <>
                        <span className="text-sm tabular-nums">{actualCostUsd === null ? translateOr('not_recorded', 'Not recorded', 'មិនទាន់កត់ត្រា') : fmtUSD(actualCostUsd)}</span>
                        {canAmendDeliveryMoney ? <button type="button" disabled={amendSaving} onClick={() => { amendDraftRef.current = captureLineDraft(); setActualCostText(actualCostUsd === null ? '' : String(actualCostUsd)); setActualCostEditing(true); setAmendMutationError('') }} className="min-h-10 shrink-0 rounded px-1 text-xs font-semibold text-blue-700 dark:text-blue-300">{t('edit') || 'Edit'}</button> : null}
                      </>}
                    </div>
                    {amendMutationError && actualCostEditing && !amendConfirm ? <p role="alert" className="ui-error-field"><Sentences text={amendMutationError} /></p> : null}
                  </div>
                ) : null}
                {/* The note the cashier typed at checkout. It used to be a
                    SectionCard of its own ABOVE the items -- user, Sep 4 2026:
                    "the notes did not show in the notes area for sales, it
                    went to above". A note is a field OF the sale, so it reads
                    as one, on the same rhythm as the rows around it.
                    whitespace-pre-wrap keeps a multi-line note multi-line. */}
                <DetailRow label={t('notes') || 'Notes'} value={sale.notes} valueClassName="whitespace-pre-wrap" />
                {/* S4-24: Timezone, Device and Payment currency are gone from
                    this card. They are device telemetry -- no receipt prints
                    them, and the user asked for the detail to read like one.
                    The data is not lost: it is still on the sale row, still
                    exported, and still on the Sales list's own columns. If a
                    till ever needs to be identified from a receipt, put it
                    back deliberately rather than by re-adding a row nobody
                    asked for. */}
              </DetailRowGroup>
            </SectionCard>

            {/* S4-41: a cancelled sale is read-only. Every other edit on this
                modal already refuses one (items, money, delivery, status);
                the customer was the one surface with no status check at all,
                on the client OR the Worker, so a cancelled sale could still
                be re-pointed at a different buyer -- rewriting that
                customer's purchase history to include a sale that never
                happened. The button's write, POST /api/sales/bulk-update
                (lib/saleBulkUpdate.ts), now refuses it too
                (`cancelled_sale_read_only`); this hides the control that
                would walk into that refusal. */}
            <SectionCard title={t('customer') || 'Customer'} action={currentStatus !== 'cancelled' && (onCustomerAction || (onCustomerDetails && !customerIsAnonymous && sale.customer_id)) ? (
              <span className="flex items-center gap-1.5">
                {onCustomerDetails && !customerIsAnonymous && sale.customer_id ? (
                  <button type="button" className="btn-secondary p-1.5" title={t('customer_details_edit') || 'Edit customer details'} aria-label={t('customer_details_edit') || 'Edit customer details'} onClick={() => onCustomerDetails(sale)}>
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                ) : null}
                {onCustomerAction ? <button type="button" className="btn-secondary text-xs" onClick={() => onCustomerAction(sale)}>{t('sale_customer_edit_entry') || 'Edit customer'}</button> : null}
              </span>
            ) : null}>
              <DetailRowGroup>
                <DetailRow label={t('customer_name') || 'Customer'}>
                  {customerIsAnonymous ? (t('walk_in') || 'General') : sale.customer_name ? <EntityLink page="contacts" anchor="hub:contacts:customers" search={sale.customer_name} navigate={navigateTo}>{sale.customer_name}</EntityLink> : (t('walk_in') || 'General')}
                </DetailRow>
                {sale.customer_phone || sale.customer_present_phone ? <DetailRow label={t('phone') || 'Phone'}><SaleCustomerPhone sale={sale} /></DetailRow> : null}
                <DetailRow label={t('address') || 'Address'} value={customerAddress}>
                  {presentAddress != null && (presentAddress || customerAddress) ? <SaleCustomerAddress onSale={customerAddress} present={presentAddress} /> : null}
                </DetailRow>
                {customerIsAnonymous ? null : onAttachMembership ? (
                  <DetailRow label={t('membership') || 'Membership'}>
                    <span data-sale-membership-row="" className="block min-w-0">
                      <span className="flex min-w-0 gap-2">
                        <label htmlFor="sale-membership-attach" className="sr-only">
                          {translateOr('attach_membership', 'Attach membership to this sale', 'ភ្ជាប់សមាជិកទៅការលក់នេះ')}
                        </label>
                        <input
                          id="sale-membership-attach"
                          className="input min-w-0 flex-1 font-mono text-sm"
                          value={membershipNumber}
                          onChange={(event) => setMembershipNumber(event.target.value)}
                          placeholder={t('membership_number') || 'Membership number'}
                        />
                        <button
                          type="button"
                          className="btn-primary shrink-0 whitespace-nowrap text-xs"
                          disabled={membershipSaving || !String(membershipNumber || '').trim()}
                          onClick={handleMembershipAttach}
                        >
                          {membershipSaving ? (t('loading') || 'Saving') : (t('save') || 'Save')}
                        </button>
                      </span>
                      <span className="mt-1 block text-[11px] font-normal text-gray-500 dark:text-gray-400">
                        {translateOr('sale_membership_attach_hint', 'Use this when a sale was created anonymously and staff need to link it to a member later.', 'ប្រើពេលការលក់ត្រូវបានបង្កើតដោយមិនមានសមាជិក ហើយបុគ្គលិកត្រូវភ្ជាប់ទៅសមាជិកនៅពេលក្រោយ។')}
                      </span>
                    </span>
                  </DetailRow>
                ) : (
                  <DetailRow label={t('membership') || 'Membership'} value={sale.customer_membership_number} mono />
                )}
              </DetailRowGroup>
            </SectionCard>

            {/* S4-25: delivery is no longer a card of its own. The driver,
                their phone and the drop address now ride the delivery-fee row
                inside the items table, which is where the receipt puts the
                fee -- next to the total. A card sitting beside Customer made
                the reader hold two addresses apart before reaching a single
                number they both explain. */}

          </div>

          {/* Items AND the money summary in ONE table: the tfoot amounts sit in
              the same column as the line totals above them, which is the whole
              point of a row view -- the numbers can be read straight down.
              Names use at most two balanced, untruncated rows inside their own
              scroller; the table owns any remaining narrow-screen overflow. */}
          <SectionCard title={`${t('items') || 'Items'} (${items.length})`}>
            <div style={{ containerType: 'inline-size' }}>
            <div className="overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead className="border-b border-gray-200 text-[11px] font-semibold uppercase tracking-wide text-gray-400 dark:border-gray-700">
                  <tr>
                    <th className="px-1.5 py-1.5 text-left sm:px-2"><span className="sr-only">{t('product') || 'Product'}</span></th>
                    <th className="px-1.5 py-1.5 text-right sm:px-2">{t('qty_short') || 'Qty'}</th>
                    <th className="px-1.5 py-1.5 text-right sm:px-2">{t('price') || 'Price'}</th>
                    <th className="px-1.5 py-1.5 text-right sm:px-2">{t('total') || 'Total'}</th>
                    <th className="px-1.5 py-1.5 text-right sm:px-2">{t('edit') || 'Edit'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                  {items.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-2 py-3 text-sm text-gray-400">{t('no_item_details') || 'No item details available.'}</td>
                    </tr>
                  ) : items.map((item, index) => {
                    const qty = toNumber(item.quantity || item.qty || 1) || 1
                    const unknownRecordedUnit = savedMoneyVersion === 0 && item.applied_price_usd === null
                    const unknownRecordedTotal = savedMoneyVersion === 0 && item.total_usd === null
                    const unitUsd = toNumber(item.applied_price_usd ?? item.price_usd ?? item.price)
                    const lineFigures = receiptLineFigures(item, true, totals.exchangeRate, totals.moneyPrecisionVersion, sale)
                    const storedLineUsd = Number(item.total_usd)
                    const lineUsd = totals.moneyPrecisionVersion === 1 ? lineFigures.lineUsd : Number.isFinite(storedLineUsd) ? storedLineUsd : unitUsd * qty
                    const baseUnitUsd = unknownRecordedUnit ? NaN : item.base_price_usd == null ? unitUsd + toNumber(item.manual_discount_usd) : toNumber(item.base_price_usd)
                    const manualDiscountUsd = toNumber(item.manual_discount_usd)
                    const manualDiscountType: 'percent' | 'fixed' | null = item.manual_discount_type === 'percent' || item.manual_discount_type === 'fixed'
                      ? item.manual_discount_type
                      : manualDiscountUsd > 0 ? 'fixed' : null
                    const storedDiscountValue = toNumber(item.manual_discount_value)
                    const manualDiscountValue = manualDiscountType === 'percent'
                      ? storedDiscountValue
                      : (storedDiscountValue > 0 ? storedDiscountValue : manualDiscountUsd)
                    // The sale_items row id, which every amendment addresses.
                    // A legacy row without one gets no controls rather than a
                    // button that would 404 -- the sale is still fully
                    // readable, which is the important part.
                    const lineId = Number(item.id) || 0
                    const allocationCount = Math.max(0, toNumber(item.lot_allocation_count))
                    const allocationLabel = item.batch_label || item.batch_received_at
                      ? batchDisplayLabel({ id: item.batch_id || lineId || index, lot_code: item.batch_label, received_at: item.batch_received_at }, '').trim()
                      : item.batch_id
                        ? `#${item.batch_id}`
                        : ''
                    const editorResult = amendLineId === lineId ? (() => {
                      try { return { refusal: null, editor: saleLineEditPreview(items as unknown as Record<string, unknown>[], sale as unknown as Record<string, unknown>, lineId, {
                        quantity: Number(amendQtyText),
                        ...(Number(amendPriceText) !== baseUnitUsd ? { selling_price_input_usd: sellingPriceCeilCent(amendPriceText) } : {}),
                        ...(amendDiscountType !== manualDiscountType ? { manual_discount_type: amendDiscountType } : {}),
                        ...(Number(amendDiscountText) !== manualDiscountValue ? { manual_discount_value: Number(amendDiscountText) } : {}),
                      }) } } catch (error) { return { refusal: saleSubmitRefusalText(error, t), editor: null } }
                    })() : null
                    const editor = editorResult?.editor ?? null
                    const editorRefusal = editorResult?.refusal ?? null
                    const preview = editor?.ok ? editor : null
                    const displayQty = preview?.quantity ?? qty
                    const displayPrice = preview?.sellingPriceUsd ?? lineFigures.sellingUnitUsd
                    const displayDiscount = preview?.totalDiscountUsd ?? lineFigures.unitSavingsUsd
                    const displayTotal = preview?.lineTotalUsd ?? lineUsd
                    // The promotion named inside the cut's parentheses, capped
                    // to the shared 40 characters (promotionLabelText): this
                    // cell is whitespace-nowrap, so an uncapped rule title
                    // pushed the total column off the screen.
                    const promotionLabel = promotionLabelText(item.product_discount_label)
                    const editingLine = canAmendThisSale && amendLineId === lineId && lineId > 0
                    const productName = String(item.product_name || item.name || '')
                    return (
                      <Fragment key={`${item.product_id || item.id || index}-${index}`}>
                      <tr>
                        <td className="w-full max-w-0 min-w-[8rem] px-1.5 py-1.5 align-top sm:px-2">
                          <div data-sale-line-name="" className="min-w-0">
                            {productName ? (
                              <EntityLink
                                page="products"
                                className="block min-w-0 max-w-full text-[11px] font-medium leading-[1.35] text-gray-900 dark:text-white"
                              >
                                <ProductNameRail name={productName} />
                              </EntityLink>
                            ) : null}
                          </div>
                          {item.barcode || item.branch_name ? <div data-sale-line-barcode-branch="" className="flex min-w-0 flex-wrap items-center gap-x-1 text-[10px] text-gray-400">
                            {item.barcode ? <EntityLink page="products" anchor="hub:products:products" search={item.barcode} navigate={navigateTo}>{item.barcode}</EntityLink> : null}
                            {item.barcode && item.branch_name ? <span aria-hidden="true">|</span> : null}
                            {item.branch_name ? <EntityLink page="branches" anchor="hub:branches:overview" navigate={navigateTo}>{item.branch_name}</EntityLink> : null}
                          </div> : null}
                          {item.supplier || allocationLabel || allocationCount > 0 ? <div data-sale-line-supplier-date="" className="flex min-w-0 flex-wrap items-center gap-x-1 text-[10px] text-gray-500 dark:text-gray-400">
                            {item.supplier ? <EntityLink page="contacts" anchor="hub:contacts:suppliers" search={item.supplier} navigate={navigateTo}>{item.supplier}</EntityLink> : null}
                            {item.supplier && (allocationLabel || allocationCount > 0) ? <span aria-hidden="true">|</span> : null}
                            {allocationLabel || (allocationCount > 0 ? `${allocationCount} ${t('batches') || 'received dates'}` : null)}
                            {item.batch_expiry_date ? <span>· {t('expiry_date') || 'Expiry date'}: {fmtDateOnly(item.batch_expiry_date)}</span> : null}
                          </div> : null}
                          {toNumber(item.returned_quantity) > 0 ? (
                            <div className="mt-0.5 inline-flex rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold text-orange-700 dark:bg-orange-900/40 dark:text-orange-300">↩ {toNumber(item.returned_quantity)} {t('returned_quantity_tag') || 'returned'}</div>
                          ) : null}
                        </td>
                        <td data-sale-line-qty="" className="whitespace-nowrap px-1.5 py-1.5 text-right align-top text-[11px] tabular-nums sm:px-2">
                          {editingLine ? <input id={`amend-qty-${lineId}`} aria-label={t('qty_short') || 'Qty'} type="number" min="0" step="any" inputMode="decimal" disabled={amendSaving} value={amendQtyText} onChange={(event) => setAmendQtyText(event.target.value)} style={{ width: saleEditorInputWidth(amendQtyText) }} className="h-7 min-w-10 rounded border border-gray-300 bg-white px-1 py-0.5 text-right text-[11px] dark:border-gray-600 dark:bg-gray-800" /> : displayQty}
                        </td>
                        <td data-sale-line-price="" className="whitespace-nowrap px-1.5 py-1.5 text-right align-top text-[11px] tabular-nums sm:px-2">
                          {editingLine ? <><div data-sale-line-editor="" className="inline-flex min-w-max flex-nowrap items-center justify-end gap-1">
                            <label className="inline-flex items-center justify-end gap-0.5"><span className="sr-only">{t('price') || 'Price'}</span><span aria-hidden="true">$</span><input id={`amend-price-${lineId}`} aria-label={t('price') || 'Price'} type="number" min="0" step="0.01" inputMode="decimal" disabled={amendSaving} value={amendPriceText} onChange={(event) => setAmendPriceText(event.target.value)} style={{ width: saleEditorInputWidth(amendPriceText) }} className="h-7 min-w-10 rounded border border-gray-300 bg-white px-1 py-0.5 text-right text-[11px] dark:border-gray-600 dark:bg-gray-800" /></label>
                            <div className="inline-flex flex-nowrap items-center justify-end gap-0.5 text-[10px] text-amber-700 dark:text-amber-400">
                              <span>{t('discount') || 'Discount'}</span>
                              {(['percent', 'fixed'] as const).map((type) => <button key={type} type="button" disabled={amendSaving} aria-pressed={amendDiscountType === type} onClick={() => { if (amendDiscountType !== type) setAmendDiscountText('0'); setAmendDiscountType(type) }} className={`rounded px-1 py-0.5 font-semibold ${amendDiscountType === type ? 'bg-amber-100 dark:bg-amber-900/40' : ''}`}>{type === 'percent' ? '%' : '$'}</button>)}
                              <input id={`amend-discount-${lineId}`} aria-label={t('discount') || 'Discount'} type="number" min="0" step="0.01" inputMode="decimal" disabled={amendSaving} value={amendDiscountText} onChange={(event) => { if (!amendDiscountType) setAmendDiscountType('fixed'); setAmendDiscountText(event.target.value) }} style={{ width: saleEditorInputWidth(amendDiscountText) }} className="h-7 min-w-10 rounded border border-amber-300 bg-white px-1 py-0.5 text-right text-[11px] dark:border-amber-700 dark:bg-gray-800" />
                              <button type="button" disabled={amendSaving} aria-label={translateOr('clear_discount', 'Clear discount', 'លុបការបញ្ចុះតម្លៃ')} onClick={() => { setAmendDiscountType(null); setAmendDiscountText('0') }} className="rounded px-1 py-0.5">×</button>
                            </div>
                          </div>{editorRefusal ? <p role="alert" data-sale-line-discount-refusal="" className="ui-error-field ml-auto mt-0.5 max-w-[16rem] whitespace-normal text-right">{editorRefusal}</p> : null}</> : <span className="inline-flex items-baseline gap-1">{unknownRecordedUnit ? '—' : fmtUSD(displayPrice)}{!unknownRecordedUnit && !unknownRecordedTotal && displayDiscount > 0 ? <span className="text-[10px] text-amber-700 dark:text-amber-400" title={String(item.product_discount_label || '')}>(-{fmtUSD(displayDiscount)}{promotionLabel ? ` ${promotionLabel}` : ''})</span> : null}</span>}
                        </td>
                        <td data-sale-line-total="" className="whitespace-nowrap px-1.5 py-1.5 text-right align-top text-[11px] font-semibold tabular-nums sm:px-2">{unknownRecordedTotal && !preview ? '—' : fmtUSD(displayTotal)}</td>
                        <td data-sale-line-edit="" className="whitespace-nowrap px-1.5 py-1.5 text-right align-top sm:px-2">
                          {canAmendThisSale && lineId > 0 && !editingLine ? (
                            <button type="button" disabled={amendSaving} onClick={() => startAmendLine(lineId, qty, baseUnitUsd, manualDiscountType, manualDiscountValue)} className="min-h-7 shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:text-blue-300 dark:hover:bg-blue-950/30">
                              {t('edit') || 'Edit'}
                            </button>
                          ) : null}
                        </td>
                      </tr>
                      {editingLine ? (
                        <tr className="bg-gray-50 dark:bg-gray-900/40">
                          <td colSpan={5} className="px-1.5 py-2 sm:px-2">
                            <div className="sticky left-1.5 w-[calc(100cqw-1rem)] max-w-full sm:left-2">
                            {savedMoneyVersion === 0 ? <p className="mb-1 text-xs text-gray-600 dark:text-gray-300">{translateOr('sale_recorded_pricing', 'Recorded pricing', 'តម្លៃដែលបានកត់ត្រា')}{preview?.recordedTotalDerived ? ` · ${translateOr('sale_recorded_unit_fallback', 'Line total derived from the recorded unit price and quantity.', 'សរុបបន្ទាត់គណនាពីតម្លៃឯកតា និងបរិមាណដែលបានកត់ត្រា។')}` : ''}</p> : null}
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                disabled={amendSaving}
                                onClick={() => stageLineUpdate(lineId, qty, baseUnitUsd, manualDiscountType, manualDiscountValue, manualDiscountUsd, String(item.product_name || item.name || ''))}
                                className="rounded bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                              >
                                {translateOr('amend_apply', 'Apply', 'អនុវត្ត')}
                              </button>
                              <button type="button" disabled={amendSaving} onClick={() => { setAmendLineId(null); setReplaceLineId(null); setAmendDiscountText('') }} className="min-h-10 rounded px-2 text-xs">{t('cancel') || 'Cancel'}</button>
                              <button
                                type="button"
                                disabled={amendSaving}
                                onClick={() => stageRemoval(lineId, qty, String(item.product_name || item.name || ''))}
                                className="inline-flex items-center gap-1 rounded border border-red-200 px-2.5 py-1 text-[11px] font-semibold text-red-600 disabled:opacity-50 dark:border-red-800 dark:text-red-400"
                              >
                                <Trash2 className="h-3 w-3" />
                                {translateOr('amend_remove', 'Remove', 'ដកចេញ')}
                              </button>
                              <button
                                type="button"
                                disabled={amendSaving}
                                onClick={() => {
                                  if (replaceLineId === lineId) { setReplaceLineId(null); return }
                                  void confirmStockRedirect().then((ready) => { if (ready) { setReplaceLineId(lineId); setAddQuery(''); setAddCandidates([]) } })
                                }}
                                className="rounded border border-gray-300 px-2.5 py-1 text-[11px] font-semibold text-gray-700 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200"
                              >
                                {translateOr('amend_replace', 'Replace', 'ជំនួស')}
                              </button>
                            </div>
                            {/* Replace reuses the SAME product search the
                                add-items surface uses, rather than growing a
                                second picker with its own bugs. */}
                            {replaceLineId === lineId ? (
                              <div className="mt-2">
                                <div className="flex items-center gap-1.5">
                                  <input
                                    ref={replaceSearchInputRef}
                                    type="search"
                                    value={addQuery}
                                    onChange={(event) => changeAddQuery(event.target.value)}
                                    placeholder={translateOr('add_items_search_placeholder', 'Search by name or barcode', 'ស្វែងរកតាមឈ្មោះ ឬបាកូដ')}
                                    className="min-w-0 flex-1 rounded border border-gray-300 px-2 py-1 text-sm dark:border-gray-600 dark:bg-gray-800 dark:text-white"
                                  />
                                  <ScanSearchButton onDetected={changeAddQuery} t={(key) => t(key) || key} />
                                </div>
                                {addSearching && addCandidates.length === 0 ? (
                                  <div className="mt-1 text-[11px] text-gray-400">{t('loading') || 'Loading'}</div>
                                ) : null}
                                {addSearchError ? (
                                  <div role="alert" className="ui-error mt-1.5 flex items-start justify-between gap-2">
                                    <span className="min-w-0 flex-1 break-words"><Sentences text={addSearchError} /></span>
                                    <button type="button" disabled={addSearching || addLoadingMore} onClick={retryAddProductSearch} className="min-h-7 shrink-0 rounded px-1.5 font-semibold underline underline-offset-2">{t('retry') || 'Retry'}</button>
                                  </div>
                                ) : null}
                                {addCandidates.length ? (
                                  <div className="pos-product-grid mt-1 max-h-64 overflow-y-auto pr-0.5">
                                    {addCandidateGroups.map((candidate) => (
                                      <ProductCard
                                        key={String(candidate.__groupKey || candidate.id)}
                                        {...productCardProps(candidate)}
                                        onOpen={() => setReplacePicking(candidate)}
                                      />
                                    ))}
                                  </div>
                                ) : !addSearching && !addSearchError && canSearchProductText(addQuery) ? (
                                  <div className="mt-1 text-[11px] text-gray-400">{translateOr('add_items_no_matches', 'No products matched.', 'រកមិនឃើញផលិតផលទេ។')}</div>
                                ) : null}
                                {addCandidates.length ? <div data-sale-product-search-progress="" className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-gray-500 dark:text-gray-400">
                                  <span>{searchProgressLabel}</span>
                                  {addSearchCanLoadMore ? <button type="button" disabled={addSearching || addLoadingMore} onClick={loadMoreAddProducts} className="min-h-8 rounded border border-gray-300 px-2 font-semibold text-blue-700 disabled:opacity-50 dark:border-gray-600 dark:text-blue-300">{addLoadingMore ? (t('loading') || 'Loading') : (t('load_more') || 'Load more')}</button> : null}
                                </div> : null}
                                {replacePicking ? (
                                  <ProductOptionSheet
                                    product={replacePicking as never}
                                    choices={(replacePicking.__groupChoices || []) as never[]}
                                    t={t}
                                    fmtUSD={fmtUSD}
                                    // A replacement is sold, so the warehouse
                                    // shows its count and refuses the pick,
                                    // exactly as it does in the POS.
                                    intent="sell"
                                    activeBranchId={stockBranchId}
                                    // POST /sales/:id/amendments plans a
                                    // replacement with batchId null and draws
                                    // it by FIFO, so a received date picked
                                    // here would be silently discarded -- a
                                    // batch-identity guarantee the write does
                                    // not make. The step is not offered.
                                    hideReceivedDates
                                    pickLabel={translateOr('amend_replace', 'Replace', 'ជំនួស')}
                                    onClose={() => setReplacePicking(null)}
                                    onPick={(picked, selection) => {
                                      setReplacePicking(null)
                                      // The branch the sheet resolved travels
                                      // with the swap: sales.ts reads
                                      // replacement.branch_id, and without it
                                      // the line fell back to the sale's own
                                      // branch -- a different one from the
                                      // quantity the operator was reading.
                                      stageReplacement(picked as unknown as AddProductCandidate, selection.branchId)
                                    }}
                                  />
                                ) : null}
                              </div>
                            ) : null}
                            {amendMutationError && !amendConfirm && amendMutationError !== editorRefusal ? <p role="alert" data-sale-line-edit-error="" className="ui-error-field mt-1"><Sentences text={amendMutationError} /></p> : null}
                            </div>
                          </td>
                        </tr>
                      ) : null}
                      </Fragment>
                    )
                  })}
                </tbody>
                <tfoot className="border-t border-gray-200 dark:border-gray-700">
                  <MoneyRow
                    label={t('subtotal') || 'Subtotal'}
                    amount={fmtUSD(subtotalUsd)}
                    sub={subtotalKhr > 0 ? fmtKHR(subtotalKhr) : null}
                  />
                  {baseDiscountUsd > 0 ? (
                    <MoneyRow
                      label={t('discount') || 'Store discount'}
                      tone="discount"
                      amount={`-${fmtUSD(baseDiscountUsd)}`}
                    />
                  ) : null}
                  {itemDiscountUsd > 0 ? (
                    <MoneyRow
                      label={translateOr('item_discount', 'Item discount', 'បញ្ចុះតម្លៃទំនិញ')}
                      tone="discount"
                      amount={`-${fmtUSD(itemDiscountUsd)}`}
                    />
                  ) : null}
                  {membershipDiscountUsd > 0 ? (
                    <MoneyRow
                      label={t('membership_discount') || 'Membership discount'}
                      tone="credit"
                      amount={`-${fmtUSD(membershipDiscountUsd)}`}
                    />
                  ) : null}
                  {[itemDiscountUsd, baseDiscountUsd, membershipDiscountUsd].filter((value) => value > 0).length > 1 ? (
                    <MoneyRow
                      label={translateOr('total_discount', 'Total discount', 'បញ្ចុះតម្លៃសរុប')}
                      tone="discount"
                      amount={`-${fmtUSD(totalDiscountUsd)}`}
                    />
                  ) : null}
                  {/* S4-24: "Points redeemed" is gone. It is not money -- it
                      sat in a money column stating the mechanism behind the
                      membership discount printed directly above it, which is
                      the kind of second explanation of one number the user
                      meant by "no need so much break downs". */}
                  {taxUsd > 0 ? (
                    <MoneyRow label={t('tax') || 'Tax'} amount={fmtUSD(taxUsd)} sub={taxKhr > 0 ? fmtKHR(taxKhr) : null} />
                  ) : null}
                  {/* S4-25: the row renders when the sale IS a delivery even
                      if the fee is zero -- a free delivery still has a driver,
                      and dropping the row on a zero fee would have hidden the
                      contact the old card used to show. */}
                  {isDelivery || deliveryFeeUsd > 0 || deliveryFeeKhr > 0 ? (
                    <MoneyRow
                      label={translateOr('delivery_fee', 'Delivery fee', 'ថ្លៃដឹក')}
                      {...(deliveryPaidByStore ? { tone: 'credit' as const } : {})}
                      /* A fee the shop absorbed reads "Free" with the figure
                         struck through -- the same wording the receipt prints.
                         Free is what total_usd already assumed; the struck
                         figure still says what the delivery was worth. */
                      amount={feeEditing ? <span className="inline-flex items-center gap-1"><label className="inline-flex items-center gap-1"><span aria-hidden="true">$</span><input id="amend-delivery-fee" aria-label={t('delivery_fee') || 'Delivery fee'} type="number" min="0" step="0.01" inputMode="decimal" disabled={amendSaving} value={feeText} onChange={(event) => { setFeeText(event.target.value); setAmendMutationError('') }} className="w-20 rounded border border-gray-200 bg-transparent px-1 py-1 text-sm tabular-nums dark:border-gray-600" /></label>{deliveryPaidByStore ? <span className="shrink-0 text-xs font-medium text-gray-500 dark:text-gray-400">{translateOr('delivery_free', 'Free', 'ឥតគិតថ្លៃ')}</span> : null}</span> : deliveryPaidByStore ? (
                        <>
                          {translateOr('delivery_free', 'Free', 'ឥតគិតថ្លៃ')}{' '}
                          <span className="font-normal text-gray-400 line-through">{fmtUSD(deliveryFeeUsd)}</span>
                          {canAmendDeliveryMoney ? <button type="button" disabled={amendSaving} onClick={() => { amendDraftRef.current = captureLineDraft(); setFeeText(String(deliveryFeeUsd)); setFeePayer(deliveryPaidByStore ? 'store' : 'customer'); setFeeEditing(true); setAmendMutationError('') }} className="ml-1 rounded px-1 py-0.5 text-[11px] font-semibold text-blue-700 dark:text-blue-300">{t('edit') || 'Edit'}</button> : null}
                        </>
                      ) : <span className="inline-flex items-center gap-1">{fmtUSD(deliveryFeeUsd)}{canAmendDeliveryMoney ? <button type="button" disabled={amendSaving} onClick={() => { amendDraftRef.current = captureLineDraft(); setFeeText(String(deliveryFeeUsd)); setFeePayer(deliveryPaidByStore ? 'store' : 'customer'); setFeeEditing(true); setAmendMutationError('') }} className="rounded px-1 py-0.5 text-[11px] font-semibold text-blue-700 dark:text-blue-300">{t('edit') || 'Edit'}</button> : null}</span>}
                      sub={deliveryFeeKhr > 0
                        ? (deliveryPaidByStore ? <span className="line-through">{fmtKHR(deliveryFeeKhr)}</span> : fmtKHR(deliveryFeeKhr))
                        : null}
                    />
                  ) : null}
                  {/* The owner's own example: "before 1.5 dollar delivery,
                      then we add another 0.5 dollar". The row above always
                      shows the NET fee -- what the receipt prints -- and the
                      history card below shows both halves. Typing the new
                      TOTAL rather than a delta is deliberate: it is the number
                      on the paper the customer is looking at. */}
                  {/* The editor is a ROW of the table, spanning it, exactly
                      like the per-line quantity editor above. It used to be a
                      bare <div> parked between two <tr>s inside <tfoot>; a
                      table section may only contain rows, so the browser
                      hoisted that div out of the table box and dropped it
                      wherever it landed -- the "placed all over the place" the
                      user was looking at. Opening it is now the Edit button in
                      the Edit column, so products and delivery are amended the
                      same way from the same place. */}
                  {canAmendDeliveryMoney && feeEditing ? (
                    <tr className="bg-gray-50 dark:bg-gray-900/40">
                      <td colSpan={5} className="px-1.5 py-2 sm:px-2">
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          {/* P10-23. Two buttons rather than a select: there are
                              exactly two payers, and the current one has to be
                              readable at a glance while the fee is being typed. */}
                          <span className="mr-auto inline-flex items-center gap-1 text-[11px] text-gray-600 dark:text-gray-300">
                            <span>{translateOr('fee_paid_by', 'Fee Paid By', 'ថ្លៃបង់ដោយ')}</span>
                            {(['customer', 'store'] as const).map((value) => (
                              <button
                                key={value}
                                type="button"
                                disabled={amendSaving}
                                aria-pressed={feePayer === value}
                                onClick={() => { setFeePayer(value); setAmendMutationError('') }}
                                className={`rounded border px-2 py-1 text-[11px] font-semibold disabled:opacity-50 ${feePayer === value
                                  ? 'border-blue-600 bg-blue-600 text-white'
                                  : 'border-gray-300 text-gray-600 dark:border-gray-600 dark:text-gray-300'}`}
                              >
                                {payerLabel(value)}
                              </button>
                            ))}
                          </span>
                          <button
                            type="button"
                            disabled={amendSaving}
                            onClick={() => stageDeliveryFeeAmendment(deliveryFeeUsd)}
                            className="rounded bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                          >
                            {translateOr('amend_apply', 'Apply', 'អនុវត្ត')}
                          </button>
                          <button
                            type="button"
                            onClick={() => setFeeEditing(false)}
                            className="rounded border border-gray-300 px-2.5 py-1 text-[11px] font-medium text-gray-600 dark:border-gray-600 dark:text-gray-300"
                          >
                            {t('cancel') || 'Cancel'}
                          </button>
                        </div>
                        {/* The refusal is shown HERE, beside the field that was
                            refused. The ConfirmDialog also lists it, but a
                            staging refusal never opens that dialog -- which is
                            precisely how "Apply does nothing" used to happen.
                            The editor stays open and the typed value stays put:
                            a failed action keeps the form. */}
                        {amendMutationError && !amendConfirm ? (
                          <p role="alert" className="ui-error-field mt-1 text-right"><Sentences text={amendMutationError} /></p>
                        ) : null}
                      </td>
                    </tr>
                  ) : null}
                  {refundUsd > 0 ? (
                    <MoneyRow
                      label={t('returns_refunded') || 'Refunded by returns'}
                      tone="refund"
                      amount={`-${fmtUSD(refundUsd)}`}
                      sub={refundKhr > 0 ? `-${fmtKHR(refundKhr)}` : null}
                    />
                  ) : null}
                  {refundUsd > 0 ? refundParts?.map((part, index) => (
                    <MoneyRow key={`refund-${index}`} tone="refund" label={`${t('refund_paid_with') || 'Paid back with'} ${part.method}`} amount={refundPartAmount(part, fmtUSD, fmtKHR)} />
                  )) : null}
                  {roundingDisplay ? <MoneyRow
                    label={t(roundingDisplay.labelKey)}
                    amount={roundingDisplay.amount}
                    sub={`${t('money_calculated_total')}: USD ${totals.calculatedTotalUsd!.toFixed(4)} · ${t('money_rounding_adjustment')}: USD ${totals.roundingAdjustmentUsd > 0 ? '+' : ''}${totals.roundingAdjustmentUsd.toFixed(4)}`}
                  /> : null}
                  <MoneyRow
                    label={t('total') || 'Total'}
                    strong
                    amount={fmtUSD(totalUsd)}
                    sub={totalKhr > 0 ? fmtKHR(totalKhr) : null}
                  />
                  {/* What the customer is left with once returns are booked.
                      total_usd is what the sale RANG UP and does not net a
                      refund, so the minus row above it describes a subtraction
                      the Total line never makes; this row states the result so
                      the reader is not left to do it. It carries no bold
                      weight: the sale total keeps the heavier type (one grand
                      total per column, pinned by recordDetailRowRhythm.test.ts),
                      which is also why the refund row keeps its pinned position
                      above the Total here while the printed receipt puts it
                      below. */}
                  {refundUsd > 0 ? (
                    <MoneyRow
                      label={translateOr('net_total_after_returns', 'Net total', 'សរុបសុទ្ធ')}
                      amount={fmtUSD(totals.netTotalUsd)}
                      sub={totals.netTotalKhr > 0 ? fmtKHR(totals.netTotalKhr) : null}
                    />
                  ) : null}
                  {/* Riel-only tender is a payment. Gating this row on the USD
                      figure alone hid the whole payment on a sale settled in
                      riel and left the reader with an unexplained balance. */}
                  {amountPaidUsd > 0 || amountPaidKhr > 0 ? (
                    <MoneyRow
                      label={t('amount_paid') || 'Amount paid'}
                      tone="muted"
                      amount={fmtUSD(amountPaidUsd + amountPaidKhr / totals.exchangeRate)}
                    />
                  ) : null}
                  {outstandingUsd > 0 && currentStatus !== 'cancelled' ? (
                    <MoneyRow
                      label={translateOr('outstanding_balance', 'Outstanding (on credit)', 'នៅជំពាក់')}
                      note={sale.credit_due_date ? `· ${translateOr('due', 'due', 'កំណត់')} ${String(sale.credit_due_date).slice(0, 10)}` : null}
                      tone="due"
                      amount={fmtUSD(outstandingUsd)}
                    />
                  ) : null}
                  {changeUsd > 0 ? (
                    <MoneyRow
                      label={t('change') || 'Change'}
                      tone="change"
                      amount={fmtUSD(changeUsd)}
                      sub={changeKhr > 0 ? fmtKHR(changeKhr) : null}
                    />
                  ) : null}
                  {/* S4-24: "Actual delivery cost" is gone from this summary.
                      It is what the shop PAID the driver, not part of what the
                      customer owes, and printing it under Change invited the
                      reader to subtract it from a total it was never in --
                      literally the "difference" the user asked to remove.
                      N41 (Sep 6 2026) then made that figure EDITABLE, which is
                      not a reason to bring it back here: it is shown, and
                      corrected, in the staff-only driver block above, and the
                      correction rides its own append-only amendment so a margin
                      stays explainable without touching the receipt. This
                      footer is shaped like the receipt; the receipt does not
                      print it. */}
                </tfoot>
              </table>
            </div>
            </div>
          </SectionCard>

          {/* S4-24b: add more products to a sale that already exists. It sits
              directly under the item list it extends, so the record still
              reads top-to-bottom and still ends in its footer actions.
              The write moves real stock, so it follows the house rule for a
              material stock mutation: one review (the ConfirmDialog below)
              before the request, and a visible outcome after it. */}
          {canOfferAddItems ? (
            <section className="rounded-xl border border-gray-200 p-3 dark:border-gray-700">
              <div className="mb-3 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {translateOr('add_items_to_sale', 'Add items to this sale', 'បន្ថែមទំនិញទៅការលក់នេះ')}
              </div>
              <label htmlFor="sale-add-item-search" className="mb-1 block text-xs text-gray-400">
                {t('product') || 'Product'}
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  id="sale-add-item-search"
                  ref={addSearchInputRef}
                  className="input h-10 min-w-0 flex-1 text-sm"
                  value={addQuery}
                  onFocus={(event) => {
                    if (!saleBranchDisabled || stockRedirect !== null) return
                    const input = event.currentTarget
                    input.blur()
                    void confirmStockRedirect().then((ready) => { if (ready) input.focus() })
                  }}
                  onChange={(event) => { if (!saleBranchDisabled || stockRedirect !== null) changeAddQuery(event.target.value) }}
                  placeholder={translateOr('add_items_search_placeholder', 'Search by name or barcode', 'ស្វែងរកតាមឈ្មោះ ឬបាកូដ')}
                  autoComplete="off"
                />
                <ScanSearchButton onDetected={fillAddSearch} t={(key) => t(key) || key} />
              </div>
              {saleBranchDisabled && stockRedirect !== null ? (
                <p data-sale-stock-redirect="" className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                  {translateOr('branch_redirect_to', 'Redirect to')}: <span className="font-semibold text-gray-700 dark:text-gray-200">{branchRows?.find((row) => Number(row.id) === stockRedirect)?.name || `#${stockRedirect}`}</span>
                </p>
              ) : null}
              {addSearching && addCandidates.length === 0 ? (
                <p className="mt-2 text-xs text-gray-400">{t('loading') || 'Loading'}</p>
              ) : null}
              {addSearchError ? (
                <div role="alert" className="ui-error mt-2 flex items-start justify-between gap-2">
                  <span className="min-w-0 flex-1 break-words"><Sentences text={addSearchError} /></span>
                  <button type="button" disabled={addSearching || addLoadingMore} onClick={retryAddProductSearch} className="min-h-8 shrink-0 rounded px-2 font-semibold underline underline-offset-2">{t('retry') || 'Retry'}</button>
                </div>
              ) : null}
              {!addSearching && !addSearchError && canSearchProductText(addQuery) && addCandidates.length === 0 ? (
                <p className="mt-2 text-xs text-gray-400">
                  {translateOr('add_items_no_matches', 'No products matched.', 'រកមិនឃើញផលិតផលទេ។')}
                </p>
              ) : null}
              {/* A typed or scanned barcode NARROWS this list. It never
                  auto-adds and never auto-opens a sheet, on this surface or
                  any other (owner rule): the person picks the card. */}
              {addCandidates.length > 0 ? (
                <div className="pos-product-grid mt-2 max-h-80 overflow-y-auto pr-0.5">
                  {addCandidateGroups.map((candidate) => (
                    <ProductCard
                      key={String(candidate.__groupKey || candidate.id)}
                      {...productCardProps(candidate)}
                      onOpen={() => setAddSheetGroup(candidate)}
                    />
                  ))}
                </div>
              ) : null}
              {addCandidates.length > 0 ? (
                <div data-sale-product-search-progress="" className="mt-2 flex items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
                  <span>{searchProgressLabel}</span>
                  {addSearchCanLoadMore ? (
                    <button type="button" disabled={addSearching || addLoadingMore} onClick={loadMoreAddProducts} className="min-h-9 rounded-lg border border-gray-300 px-2.5 font-semibold text-blue-700 disabled:opacity-50 dark:border-gray-600 dark:text-blue-300">
                      {addLoadingMore ? (t('loading') || 'Loading') : (t('load_more') || 'Load more')}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {addSheetGroup ? (
                <ProductOptionSheet
                  product={addSheetGroup as never}
                  choices={(addSheetGroup.__groupChoices || []) as never[]}
                  t={t}
                  fmtUSD={fmtUSD}
                  fmtKHR={fmtKHR}
                  // An added line is sold, so the warehouse shows its count
                  // and refuses the pick, exactly as it does in the POS.
                  intent="sell"
                  activeBranchId={stockBranchId}
                  // The lot question belongs to THIS sheet, which reads the picked
                  // product's own lots; there is no tracked-products list here.
                  pickLabel={t('add') || 'Add'}
                  onClose={closeAddPicker}
                  onPick={(picked, selection) => {
                    setAddSheetGroup(null)
                    stageAddLineFromPick(picked as unknown as AddProductCandidate, selection as SaleAddSheetSelection)
                  }}
                />
              ) : null}

              {addLines.length === 0 ? (
                <p className="mt-3 text-xs text-gray-400">
                  {translateOr('add_items_none_staged', 'Pick a product above to add it to this sale.', 'ជ្រើសរើសផលិតផលខាងលើ ដើម្បីបន្ថែមទៅការលក់នេះ។')}
                </p>
              ) : (
                <>
                  <ul className="mt-3 space-y-2">
                    {addLines.map((line) => (
                      <li key={stagedLineKey(line)} className="rounded-lg border border-gray-200 p-2 dark:border-gray-700">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="min-w-0 flex-1 break-words text-sm font-medium text-gray-900 dark:text-white">
                            {line.name}
                            {line.barcode ? <span className="mt-0.5 block font-mono text-[11px] font-normal text-gray-400">{line.barcode}</span> : null}
                            {line.batchLabel ? <span className="mt-0.5 block text-[11px] font-normal text-blue-700 dark:text-blue-300">{stagedLineBatchCaption(line, t)}</span> : line.unlottedStock ? <span className="mt-0.5 block text-[11px] font-normal text-amber-700 dark:text-amber-300">{translateOr('received_date_not_recorded', 'Received date not recorded', 'មិនបានកត់ត្រាថ្ងៃចូល')}</span> : null}
                          </span>
                          <span className="flex items-center gap-1">
                            <label htmlFor={`sale-add-qty-${stagedLineKey(line)}`} className="text-[11px] text-gray-400">{t('qty_short') || 'Qty'}</label>
                            <input
                              id={`sale-add-qty-${stagedLineKey(line)}`}
                              className="input h-9 w-16 text-right text-sm"
                              inputMode="numeric"
                              value={String(line.quantity)}
                              onChange={(event) => {
                                // Whole units only, never below one: a zero or
                                // negative line would ask the server to move
                                // stock the wrong way through an add.
                                const next = Math.max(1, Math.floor(Number(event.target.value) || 1))
                                setAddLines((current) => current.map((row) => (
                                  stagedLineKey(row) === stagedLineKey(line) ? { ...row, quantity: next } : row
                                )))
                              }}
                            />
                          </span>
                          <span className="flex items-center gap-1">
                            <label htmlFor={`sale-add-price-${stagedLineKey(line)}`} className="text-[11px] text-gray-400">{t('unit_price') || 'Unit price'}</label>
                            <input
                              id={`sale-add-price-${stagedLineKey(line)}`}
                              className="input h-9 w-24 text-right text-sm"
                              inputMode="decimal"
                              value={line.priceText}
                              onChange={(event) => {
                                const text = event.target.value
                                setAddLines((current) => current.map((row) => (
                                  stagedLineKey(row) === stagedLineKey(line)
                                    ? { ...row, priceText: text, sellingPriceInputUsd: text, unitPriceUsd: text.trim() !== '' && Number.isFinite(Number(text)) && Number(text) >= 0 ? sellingPriceCeilCent(text) : row.unitPriceUsd }
                                    : row
                                )))
                              }}
                            />
                          </span>
                          <span className="w-20 text-right text-sm font-semibold tabular-nums text-gray-900 dark:text-white">
                            {fmtUSD(line.unitPriceUsd * line.quantity)}
                          </span>
                          <button
                            type="button"
                            aria-label={t('remove') || 'Remove'}
                            className="rounded p-1 text-gray-400 hover:text-red-600 dark:hover:text-red-400"
                            onClick={() => setAddLines((current) => current.filter((row) => stagedLineKey(row) !== stagedLineKey(line)))}
                          >
                            <Trash2 size={16} />
                          </button>
                        </div>
                        {addStockMoves && (line.stockQuantity <= 0 || line.quantity > line.stockQuantity) ? (
                          <p role="alert" className="ui-error-field mt-1">
                            <Sentences text={`${t('error') || 'Error'}: ${line.stockQuantity <= 0 ? t('no_stock_in_branch') : t('not_enough_stock')}`} />
                          </p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  <div className="mt-3">
                    <DetailRowGroup>
                      <DetailRow
                        label={translateOr('add_items_added_subtotal', 'Added subtotal', 'សរុបរងបន្ថែម')}
                        value={fmtUSD(addedSubtotalUsd)}
                      />
                      <DetailRow
                        label={t('total') || 'Total'}
                        value={projectedTotalUsd == null ? '—' : fmtUSD(projectedTotalUsd)}
                      />
                      {outstandingUsd > 0 || (projectedOutstandingUsd ?? 0) > 0 ? (
                        <DetailRow
                          label={translateOr('add_items_new_due', 'New amount due', 'ចំនួនត្រូវបង់ថ្មី')}
                          value={projectedOutstandingUsd == null ? '—' : fmtUSD(projectedOutstandingUsd)}
                        />
                      ) : null}
                    </DetailRowGroup>
                  </div>
                  {/* Says out loud whether this write touches stock. The
                      answer is the sale's status (see decision 2 in the
                      Worker's lib/saleLineAddition.ts), and a cashier should
                      not have to know the rule to predict the effect. */}
                  <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                    {addStockMoves
                      ? translateOr('add_items_moves_stock', 'These units leave stock now, exactly as they would at checkout.', 'ចំនួននេះនឹងចេញពីស្តុកភ្លាមៗ ដូចពេលទូទាត់ដែរ។')
                      : translateOr('add_items_holds_stock', 'This sale has not taken stock yet, so nothing leaves stock until it is completed.', 'ការលក់នេះមិនទាន់យកស្តុកទេ ដូច្នេះគ្មានអ្វីចេញពីស្តុក រហូតដល់វាបញ្ចប់។')}
                  </p>
                  <button
                    type="button"
                    className="btn-primary mt-3 w-full text-xs"
                    disabled={addSaving || addLines.length === 0 || addHasStockError}
                    onClick={stageAddReview}
                  >
                    {addSaving ? (t('loading') || 'Saving') : (translateOr('add_items_submit', 'Add to sale', 'បន្ថែមទៅការលក់'))}
                  </button>
                  {addMutationError && !addConfirmOpen ? <p role="alert" className="ui-error-field mt-1"><Sentences text={addMutationError} /></p> : null}
                </>
              )}
            </section>
          ) : null}

          {/* THE AUDIT TRAIL (S4-30). This is the half of the feature the
              receipt deliberately does not have: the receipt prints the net
              result as one finalized sale, and this prints how it got there --
              the original value, every add-on-top, by how much, who did it and
              when. A removed line lives ONLY here, because it is gone from the
              item list above and from the receipt by design.

              It renders whenever the sale has any history, regardless of
              whether the viewer may amend: reading what happened is a
              different capability from doing it, and hiding the trail from
              whoever is reconciling the till would defeat the point. */}
          {amendmentsLoading ? (
            <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
              {t('loading') || 'Loading'}
            </div>
          ) : null}
          {amendmentsFailed || amendmentGroups.length > 0 ? (
            <SectionCard title={translateOr('amendment_history', 'Changes after the sale', 'ការកែប្រែក្រោយការលក់')}>
              {amendmentsFailed ? (
                /* "Could not load" and "never amended" are different answers,
                   and printing the second when the first is true would be a
                   lie about the record. */
                <div className="text-xs text-amber-600 dark:text-amber-400">
                  <Sentences text={translateOr('amendment_history_failed', 'The change history could not be loaded. It has not been lost — reopen this sale to try again.', 'មិនអាចផ្ទុកប្រវត្តិការកែប្រែបានទេ។ វាមិនបាត់ទេ — សូមបើកការលក់នេះឡើងវិញដើម្បីព្យាយាមម្តងទៀត។')} />
                </div>
              ) : (
                <ol className="space-y-2">
                  {amendmentGroups.map((entry) => {
                    const key = entry.type === 'replacement' ? `r-${entry.removed.id}-${entry.added.id}` : `s-${entry.row.id}`
                    const head = entry.type === 'replacement' ? entry.removed : entry.row
                    return (
                      <li key={key} className="rounded-lg border border-gray-200 px-2.5 py-2 text-xs dark:border-gray-700">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                          <div className="font-medium text-gray-900 dark:text-white">
                            {entry.type === 'replacement'
                              ? `${entry.removed.subject} → ${entry.added.subject}`
                              : entry.row.subject}
                          </div>
                          {/* who, and when -- the two questions a shop asks
                              of a changed receipt before any other.

                              Formatted HERE, not in utils/saleAmendments.ts,
                              which deliberately keeps `at` as the raw server
                              value. D1's CURRENT_TIMESTAMP is "YYYY-MM-DD
                              HH:MM:SS" in UTC with no zone marker, and
                              fmtDateTime24 is what converts it to business
                              time (Asia/Phnom_Penh, +7) instead of printing an
                              ISO-ish string seven hours off. Keeping the raw
                              value in the shaped row is the point: a display
                              string is not a timestamp, and anything that ever
                              sorts or compares these entries must read the
                              real one. S4-33 hit exactly that bug in posCore,
                              where a lot sort key built by splitting a
                              rendered date moved lots into the wrong year the
                              moment the display went day-first. */}
                          <div className="tabular-nums text-[11px] text-gray-500 dark:text-gray-400">
                            {[head.actor, head.at ? fmtDateTime24(head.at) : null].filter(Boolean).join(' · ')}
                          </div>
                        </div>
                        {entry.type === 'replacement' ? (
                          <div className="mt-1 text-gray-600 dark:text-gray-300">
                            {translateOr('amendment_replaced', 'Replaced', 'បានជំនួស')}
                            {` — ${entry.removed.subject} ${entry.removed.deltaText}, ${entry.added.subject} ${entry.added.deltaText}`}
                          </div>
                        ) : entry.row.valuesHidden ? null : (
                          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 text-gray-600 dark:text-gray-300">
                            {/* "1 -> 2 (+1)": the before is kept on the screen,
                                which is the whole of the owner's "in details it
                                shows both". */}
                            <span className="tabular-nums">{entry.row.beforeText}</span>
                            <span aria-hidden="true">→</span>
                            <span className="tabular-nums font-semibold text-gray-900 dark:text-white">{entry.row.afterText}</span>
                            <span className={`tabular-nums font-semibold ${entry.row.isRemoval ? 'text-red-600 dark:text-red-400' : entry.row.isIncrease ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                              ({entry.row.deltaText})
                            </span>
                          </div>
                        )}
                        {entry.type === 'single' && entry.row.priceBeforeText ? (
                          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 text-[11px] text-gray-500 dark:text-gray-400">
                            <span>{translateOr('selling_price', 'Selling price', 'តម្លៃលក់')}:</span>
                            <span className="tabular-nums">{entry.row.priceBeforeText}</span>
                            <span aria-hidden="true">→</span>
                            <span className="tabular-nums font-semibold text-gray-800 dark:text-gray-200">{entry.row.priceAfterText}</span>
                            <span className="tabular-nums">({entry.row.priceDeltaText})</span>
                          </div>
                        ) : null}
                        {head.via !== 'amend' ? (
                          <div className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                            {head.via === 'undo'
                              ? translateOr('amendment_via_undo', 'Recorded by an undo', 'កត់ត្រាដោយការត្រឡប់ក្រោយ')
                              : translateOr('amendment_via_redo', 'Recorded by a redo', 'កត់ត្រាដោយការធ្វើឡើងវិញ')}
                          </div>
                        ) : null}
                        {/* A change that moved no stock says WHY. Without this
                            it reads as a bug to whoever counts the shelf. */}
                        {head.stockNote === 'stock_skipped' ? (
                          <div className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                            {translateOr('amendment_stock_skipped', 'Stock was not touched: this sale is marked as not affecting stock.', 'ស្តុកមិនត្រូវបានប៉ះពាល់ទេ៖ ការលក់នេះត្រូវបានសម្គាល់ថាមិនប៉ះពាល់ស្តុក។')}
                          </div>
                        ) : head.stockNote === 'not_deducted' ? (
                          <div className="mt-1 text-[11px] text-gray-500 dark:text-gray-400">
                            {translateOr('amendment_stock_not_deducted', 'Stock was not touched: this sale had not taken stock yet.', 'ស្តុកមិនត្រូវបានប៉ះពាល់ទេ៖ ការលក់នេះមិនទាន់យកស្តុក។')}
                          </div>
                        ) : null}
                        {head.note ? (
                          <div className="mt-1 break-words text-[11px] text-gray-500 dark:text-gray-400">{head.note}</div>
                        ) : null}
                      </li>
                    )
                  })}
                </ol>
              )}
            </SectionCard>
          ) : null}

          {currentStatus === 'cancelled' ? (
            <section className="rounded-xl border border-red-200 bg-red-50/50 p-3 dark:border-red-800/60 dark:bg-red-900/15">
              <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-red-600 dark:text-red-300">
                {t('cancelled_sale') || 'Cancelled sale'}
              </div>
              {/* Same label/value rows as every other block -- the reason used
                  to be inline prose ("Reason: Mistake -- note"), the only
                  field in the modal whose label sat on the same line as its
                  value with a colon. */}
              <DetailRowGroup>
                <DetailRow
                  label={t('cancel_reason_label') || 'Reason'}
                  value={sale.cancel_reason
                    ? `${sale.cancel_reason === 'mistake'
                      ? (t('cancel_reason_mistake') || 'Mistake')
                      : sale.cancel_reason === 'buyer_refused'
                        ? (t('cancel_reason_buyer_refused') || "Buyer didn't buy")
                        : (t('cancel_reason_other') || 'Other')}${sale.cancel_note ? ` — ${sale.cancel_note}` : ''}`
                    : null}
                />
                <DetailRow
                  label={t('cancelled_by') || 'Cancelled by'}
                  value={[sale.cancelled_by_name, sale.cancelled_at ? fmtTime(sale.cancelled_at) : ''].filter(Boolean).join(' · ') || null}
                />
              </DetailRowGroup>
              {toNumber(sale.cancel_fee_id) > 0 ? (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                  {t('cancel_lost_fee_recorded') || 'A lost fee was recorded on the Expenses page for this cancellation.'}
                </p>
              ) : null}
              {onStatusChange ? (
                <button
                  type="button"
                  className="btn-secondary mt-3 w-full text-xs"
                  disabled={statusSaving}
                  onClick={async () => {
                    // Un-cancel: the backend only accepts the status the
                    // sale was in when cancelled (it re-deducts the
                    // un-returned stock and removes the linked fee row).
                    const target = String(sale.status_before_cancel || 'completed')
                    setStatusSaving(true)
                    try {
                      // false: the person said no, or it was not saved.
                      if (await onStatusChange(sale.id, target, statusNotes) !== false) onClose()
                    } finally {
                      setStatusSaving(false)
                    }
                  }}
                >
                  {statusSaving
                    ? (t('loading') || 'Saving')
                    : `${t('uncancel_sale') || 'Un-cancel'} (${getStatusLabel(String(sale.status_before_cancel || 'completed'), t)})`}
                </button>
              ) : null}
            </section>
          ) : null}

          {pendingStatus || (onStatusChange && saleStatusDestinations(statusView).length > 0) ? (
            <section ref={statusSectionRef} className="rounded-xl border border-gray-200 p-3 dark:border-gray-700">
              <div className="mb-3 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t('update_status') || 'Update status'}
              </div>
              <SaleStatusWorkflow
                currentStatus={statusView.status}
                returnTag={statusView.returnTag}
                selectedStatus={newStatus}
                notes={statusNotes}
                saving={statusSaving}
                t={t}
                onSelect={(status) => {
                  setNewStatus(status)
                  settlementRequestIdRef.current = createSettlementRequestId()
                }}
                onNotesChange={(notes) => {
                  setStatusNotes(notes)
                  settlementRequestIdRef.current = createSettlementRequestId()
                }}
                onConfirm={handleStatusUpdate}
                reviewRequestId={pendingStatus ? Math.max(1, statusReviewRequestId) : statusReviewRequestId}
                confirmBlocked={cashShiftBlocked}
                confirmDisabled={pendingStatus || (needsPaymentEntry && (!paymentConfigReady || settlementRows.length > MAX_SETTLEMENT_ROWS))}
                showNotes={!needsPaymentEntry}
              >
              {pendingStatus ? (
                <div role="status" data-sale-status-recovery="" className="grid min-w-0 grid-cols-1 gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-900/20 dark:text-amber-100">
                  <p className="break-words leading-relaxed"><Sentences text={translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.')} /></p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={statusSaving || !onRetryStatus} onClick={async () => { setStatusSaving(true); try { await onRetryStatus?.() } finally { setStatusSaving(false) } }} className="btn-secondary min-w-0 flex-1 text-xs">{translateOr('retry_original_request', 'Retry original request')}</button>
                    <button type="button" disabled={statusSaving} onClick={onDiscardStatus} className="btn-secondary min-w-0 flex-1 text-xs">{translateOr('discard_retry', 'Discard retry')}</button>
                  </div>
                </div>
              ) : needsPaymentEntry ? (
                <>
                {!paymentConfigReady ? <div role="status" className="mb-2 text-sm text-amber-700 dark:text-amber-300">
                  <span>{paymentConfig.status === 'failed' ? translateOr('payment_methods_load_error', 'Could not load payment methods.') : (t('loading') || 'Loading')}</span>
                  {paymentConfig.status === 'failed' ? <button type="button" className="btn-secondary ml-2 text-xs" onClick={() => setPaymentConfigReload((value) => value + 1)}>{t('retry') || 'Retry'}</button> : null}
                </div> : null}
                {paymentConfigReady || (paymentConfig.scope === detailScope && paymentConfig.value && settlementSession.configuredMethods.length > 0) ? (
                <SaleSettlementEditor
                  rows={settlementRows}
                  configuredMethods={settlementSession.configuredMethods}
                  exchangeRate={settlementSession.exchangeRate}
                  totalUsd={payableUsd}
                  changeGivenUsd={changeGivenUsd}
                  moneyPrecisionVersion={usesSavedExchangeRate ? 1 : 0}
                  saving={statusSaving || !paymentConfigReady}
                  error={payError}
                  recordedIssue={settlementSession.recordedIssue}
                  allowRecordedEdits={paymentCorrection}
                  methodKinds={settlementMethodKinds}
                  cashShift={{ branchId: sale.branch_id == null ? null : Number(sale.branch_id), branchName: sale.branch_name ?? null }}
                  onCashShiftBlockedChange={setCashShiftBlocked}
                  translate={translateOr}
                  fmtUSD={fmtUSD}
                  fmtKHR={fmtKHR}
                  onChange={(rows) => {
                    setSettlementRows(rows)
                    settlementRequestIdRef.current = createSettlementRequestId()
                    setPayError('')
                  }}
                />
                ) : null}
                </>
              ) : null}
              </SaleStatusWorkflow>
            </section>
          ) : null}

        </div>

          {/* Records is the last body section. It remains a read action even
              when none of the write callbacks are available, or while a change
              waits for its answer. */}
          {onOpenRecords ? (
            <button
              type="button"
              data-sale-records-action=""
              onClick={() => onOpenRecords(sale)}
              className="flex w-full items-center justify-between rounded-xl border border-gray-200 px-3 py-2 text-left text-sm font-medium text-gray-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 dark:border-gray-700 dark:text-gray-200 dark:hover:border-blue-700 dark:hover:bg-blue-950/30 dark:hover:text-blue-300"
              title={t('records_open') || 'Show who changed this sale'}
            >
              <span className="inline-flex items-center gap-2">
                <History className="h-4 w-4" />
                <span>{t('sale_records') || 'Records'}</span>
              </span>
              <span className="tabular-nums text-xs text-gray-500 dark:text-gray-400">{saleRecordsCount(sale) ?? '—'}</span>
            </button>
          ) : null}

          {/* The record actions finish the modal in one mobile row. Return and
              Print keep their existing permission/guard callbacks; Close is
              repeated here as visible text while the compact icon remains in
              the header for quick dismissal. */}
          <div data-sale-detail-footer-actions="" className="flex items-stretch gap-2 border-t border-gray-200 pt-4 sm:justify-end dark:border-gray-700">
              {onReturn ? (
                <span className="flex min-w-0 flex-1 items-center gap-1 sm:flex-none">
                  <button
                    type="button"
                    onClick={() => onReturn(sale)}
                    disabled={returnBlockedReason !== ''}
                    className="min-h-10 min-w-0 flex-1 rounded-lg bg-orange-50 px-2 py-2 text-sm font-medium text-orange-700 hover:bg-orange-100 disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none sm:px-4 dark:bg-orange-900/30 dark:text-orange-300 dark:hover:bg-orange-900/50"
                  >
                    {t('return') || 'Return'}
                  </button>
                  {/* Why the action is unavailable stays behind the hint, not
                      as inline prose next to the button. */}
                  {returnBlockedReason ? (
                    <InfoHint text={returnBlockedReason} label={t('return') || 'Return'} />
                  ) : null}
                </span>
              ) : null}
              {onPrint ? (
                <button
                  type="button"
                  disabled={bodyLocked}
                  title={bodyLockedReason || undefined}
                  onClick={() => {
                    onClose()
                    onPrint(sale)
                  }}
                  className="min-w-0 flex-1 rounded-lg bg-blue-50 px-2 py-2 text-sm font-medium text-blue-600 hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none sm:px-4 dark:bg-blue-900/30 dark:text-blue-400 dark:hover:bg-blue-900/50"
                >
                  {t('print') || 'Print'}
                </button>
              ) : null}
              <button
                type="button"
                onClick={closeGuard.requestClose}
                className="btn-secondary inline-flex min-w-0 flex-1 items-center justify-center gap-1 px-2 py-2 text-sm sm:flex-none sm:px-4"
              >
                <X className="h-4 w-4" aria-hidden="true" />
                {t('close') || 'Close'}
              </button>
          </div>

          {/* The review step. A stock write never leaves this app on a single
              click: the person sees each line, the money it adds, and whether
              stock moves, and confirms that summary. */}
          {addConfirmOpen ? (
            <ConfirmDialog
              t={t}
              title={translateOr('add_items_to_sale', 'Add items to this sale', 'បន្ថែមទំនិញទៅការលក់នេះ')}
              message={sale.receipt_number ? `#${sale.receipt_number}` : undefined}
              items={[
                ...(addReview?.lines || []).map((line): ConfirmReviewItem => ({
                  label: line.name,
                  value: `${line.quantity} × ${priceText(fmtUSD, line.unitPriceUsd)} = ${fmtUSD(multiplyMoney4(line.unitPriceUsd, line.quantity))}`,
                })),
                {
                  label: translateOr('add_items_added_subtotal', 'Added subtotal', 'សរុបរងបន្ថែម'),
                  value: fmtUSD(addReview?.subtotalUsd || 0),
                },
                {
                  label: t('total') || 'Total',
                  value: projectedTotalUsd == null ? '—' : fmtUSD(projectedTotalUsd),
                },
                ...addRaised.items,
                {
                  label: t('stock') || 'Stock',
                  value: addStockMoves
                    ? translateOr('add_items_confirm_deducts', 'Deducted now', 'កាត់ភ្លាមៗ')
                    : translateOr('add_items_confirm_no_deduct', 'Not deducted yet', 'មិនទាន់កាត់'),
                },
                {
                  label: t('exchange_rate') || 'Exchange rate',
                  value: `1 USD = ${Number(addReview?.body.expected_exchange_rate).toLocaleString(undefined, { maximumFractionDigits: 4 })} KHR`,
                },
                ...(addMutationError ? [{ label: t('error') || 'Error', value: addMutationError }] : []),
              ]}
              note={translateOr('add_items_undo_note', 'You can undo this from the history bar right after.', 'អ្នកអាចត្រឡប់វិញភ្លាមៗបន្ទាប់ពីនេះ ពីរបារប្រវត្តិ។')}
              confirmLabel={translateOr('add_items_submit', 'Add to sale', 'បន្ថែមទៅការលក់')}
              {...addRaised.buttons}
              working={addSaving}
              onConfirm={() => { void submitAddItems() }}
              onClose={() => { if (!addSaving) setAddConfirmOpen(false) }}
            >{addRaised.changeNote}</ConfirmDialog>
          ) : null}

          {/* Every amendment gets the same single review the addition does --
              they change a receipt the customer already holds, and half of
              them move stock. One dialog for all five kinds, so no amendment
              can ever be the one that slipped through on a single click. */}
          {lineReviewConfirm?.actor === lineMutationActor && lineReviewConfirm.detail === detailScope && isActorReadScopeCurrent(lineReviewConfirm.scope) ? <ConfirmDialog t={t} title={translateOr('sale_line_review_updated_total', 'Review the updated total', 'ពិនិត្យសរុបដែលបានធ្វើបច្ចុប្បន្នភាព')}
            items={[
              { label: t('tax') || 'Tax', value: fmtUSD(lineReviewConfirm.quote.tax_usd) },
              { label: t('money_rounding_adjustment'), value: fmtUSD(lineReviewConfirm.quote.rounding_adjustment_usd) },
              { label: t('total') || 'Total', value: fmtUSD(lineReviewConfirm.quote.total_usd) },
            ]} working={lineRecoveryBusy} onClose={() => { if (!lineRecoveryBusy) setLineReviewConfirm(null) }}
            onConfirm={() => { void retryLineMutationAndClose(lineReviewConfirm.kind, lineReviewConfirm.body, lineReviewConfirm) }} /> : null}
          {confirmDialog}
          {lineDiscardConfirm ? <ConfirmDialog t={t} danger title={t('discard_retry')} message={t('expense_discard_retry_warning')} confirmLabel={t('discard')}
            onClose={() => setLineDiscardConfirm(null)} onConfirm={() => { void discardSavedLine() }} /> : null}
          {driverConfirm ? (
            <ConfirmDialog
              t={t}
              title={driverConfirm.target
                ? translateOr('driver_change_title', 'Change the driver?', 'ប្ដូរអ្នកដឹកជញ្ជូន?')
                : translateOr('driver_remove_title', 'Remove the driver?', 'ដកអ្នកដឹកជញ្ជូនចេញ?')}
              message={sale.receipt_number ? `#${sale.receipt_number}` : undefined}
              items={[
                { label: translateOr('driver_before', 'Before', 'មុន'), value: driverLabel(sale.delivery_contact_name, sale.delivery_contact_phone) },
                { label: translateOr('driver_after', 'After', 'ក្រោយ'), value: driverConfirm.target ? driverLabel(driverConfirm.target.name, driverConfirm.target.phone) : translateOr('no_driver', 'No driver', 'គ្មានអ្នកដឹកជញ្ជូន') },
                ...(driverConfirm.expenseCount > 0 ? [{ label: translateOr('expense', 'Expense', 'ចំណាយ'), value: driverExpenseLine(driverConfirm.target, driverConfirm.expenseCount) }] : []),
              ]}
              note={translateOr('driver_change_note', 'Money and stock do not change. The delivery fee and courier cost now count for the new driver. The change is recorded and can be undone.', 'លុយ និងស្តុកមិនប្ដូរ។ ថ្លៃដឹក និងថ្លៃដឹកដើម នឹងរាប់ជូនអ្នកដឹកជញ្ជូនថ្មី។ ការកែត្រូវបានកត់ត្រា ហើយអាចត្រឡប់វិញបាន។')}
              confirmLabel={translateOr('amend_confirm', 'Apply change', 'អនុវត្តការកែប្រែ')}
              working={driverSaving}
              onConfirm={() => applyDriverChange(driverConfirm.target)}
              onClose={() => { if (!driverSaving) setDriverConfirm(null) }}
            />
          ) : null}
          {amendConfirm ? (
            <ConfirmDialog
              t={t}
              title={amendConfirm.title}
              message={sale.receipt_number ? `#${sale.receipt_number}` : undefined}
              items={[
                { label: translateOr('amend_change', 'Change', 'ការកែប្រែ'), value: amendConfirm.summary },
                ...(amendConfirm.request.expected_header_quote ? [
                  { label: t('tax') || 'Tax', value: fmtUSD(amendConfirm.request.expected_header_quote.tax_usd) },
                  { label: t('money_rounding_adjustment'), value: fmtUSD(amendConfirm.request.expected_header_quote.rounding_adjustment_usd) },
                  { label: t('total') || 'Total', value: fmtUSD(amendConfirm.request.expected_header_quote.total_usd) },
                ] : []),
                ...amendRaised.items,
                {
                  label: t('stock') || 'Stock',
                  value: amendStockMoves
                    ? translateOr('amend_confirm_moves_stock', 'Stock moves now', 'ស្តុកនឹងផ្លាស់ប្តូរភ្លាមៗ')
                    : translateOr('amend_confirm_no_stock', 'Stock is not touched', 'ស្តុកមិនត្រូវបានប៉ះពាល់'),
                },
                {
                  label: t('exchange_rate') || 'Exchange rate',
                  value: `1 USD = ${Number(amendConfirm.request.expected_exchange_rate).toLocaleString(undefined, { maximumFractionDigits: 4 })} KHR`,
                },
                ...(amendMutationError ? [{ label: t('error') || 'Error', value: amendMutationError }] : []),
              ]}
              note={translateOr('amend_confirm_note', 'The receipt keeps its number and prints the new total. This change stays in the sale history.', 'វិក្កយបត្ររក្សាលេខដដែល ហើយបោះពុម្ពសរុបថ្មី។ ការកែប្រែនេះនៅក្នុងប្រវត្តិការលក់។')}
              confirmLabel={translateOr('amend_confirm', 'Apply change', 'អនុវត្តការកែប្រែ')}
              {...amendRaised.buttons}
              working={amendSaving}
              onConfirm={() => submitAmendment(amendConfirm)}
              onClose={() => { if (!amendSaving) setAmendConfirm(null) }}
            >{amendRaised.changeNote}</ConfirmDialog>
          ) : null}
        </div>
      </div>
      <BesideDivider />
      <UnsavedChangesPrompt guard={closeGuard} />
    </div>,
    document.body,
  )
}
